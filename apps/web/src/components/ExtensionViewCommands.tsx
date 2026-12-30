import { useEffect, useRef, useState } from "react";
import { parseExtensionHostUiShortcut } from "@joko/contracts";
import {
  APP_SHORTCUT_IDS, appShortcutCombosEqual, currentAppShortcutPlatform, effectiveAppShortcutCombos, isPartnerShortcutId,
  matchesAppShortcutEvent, type AppShortcutCombo, type AppShortcutOverrides
} from "../app-shortcuts.js";
import { authenticatedConnectionKey } from "../connection-owner.js";
import type { AppController } from "../controller.js";
import type { ExtensionCatalogEntryView, ExtensionHostUiCommandView, SessionView } from "../model.js";
import { createAppShortcutKeydownListener } from "../use-app-shortcut.js";
import { captureTaskCommandFocus, focusedCommandTask, type TaskCommandFocus } from "./command-palette-tasks.js";
import { ExtensionMainViewPage } from "./ExtensionMainViewPage.js";
import { canOpenShortcutDialog } from "./ShortcutHelpDialog.js";
import type { Translator } from "./types.js";
import { Modal } from "./ui.js";

export interface ExtensionPaletteCommand {
  readonly id: string;
  readonly title: string;
  readonly extensionName: string;
  readonly combo?: AppShortcutCombo;
  readonly run: () => void;
}

interface Selection {
  readonly owner: string;
  readonly entry: ExtensionCatalogEntryView;
  readonly command: ExtensionHostUiCommandView;
  readonly task?: SessionView;
}

export function useExtensionViewCommands(controller: AppController, connectionOwner: string | undefined, overrides: AppShortcutOverrides, t: Translator) {
  const [focus, setFocus] = useState<TaskCommandFocus>();
  const [verified, setVerified] = useState<{ key: string; entries: readonly ExtensionCatalogEntryView[] }>();
  const [selected, setSelected] = useState<Selection>();
  const [failed, setFailed] = useState<Selection>();
  const running = useRef<AbortController | undefined>(undefined);
  const current = useRef(controller);
  current.current = controller;
  const { state } = controller;
  const owner = connectionOwner && JSON.stringify([connectionOwner, state.navigationRevision, state.snapshot.extensionCatalogRevision.toString()]);
  const global = owner ? state.snapshot.extensions.filter(hasCommands) : [];
  const enabled = global.length > 0;
  const focused = enabled ? commandTask(controller, focus) : undefined;
  const taskKey = owner && focused && JSON.stringify([owner, focused.id, focused.generation.toString()]);
  useEffect(() => () => { running.current?.abort(); running.current = undefined; }, [owner, taskKey]);
  const capture = (task: TaskCommandFocus | undefined) => {
    if (task) setFocus(previous => previous?.sessionId === task.sessionId && previous.generation === task.generation ? previous : task);
  };
  useEffect(() => {
    if (!enabled) return;
    const update = () => capture(captureTaskCommandFocus(document));
    update();
    document.addEventListener("focusin", update);
    return () => document.removeEventListener("focusin", update);
  }, [enabled, owner]);
  useEffect(() => {
    if (!enabled || !taskKey || !focused) return;
    const abort = new AbortController();
    void current.current.listExtensions({
      sessionId: focused.id, expectedSessionGeneration: focused.generation, installed: true, signal: abort.signal
    }).then(value => {
      if (!abort.signal.aborted) setVerified({ key: taskKey, entries: value.extensions.filter(hasCommands) });
    }).catch(() => undefined);
    return () => abort.abort();
  }, [enabled, focused?.id, focused?.generation, taskKey]);
  useEffect(() => {
    setSelected(previous => previous?.owner === owner ? previous : undefined);
  }, [owner]);

  const platform = currentAppShortcutPlatform();
  const nativeShortcuts = enabled ? [...APP_SHORTCUT_IDS, ...Object.keys(overrides).filter(isPartnerShortcutId)]
    .flatMap(id => effectiveAppShortcutCombos(id, overrides, platform)) : [];
  const available = (requested: TaskCommandFocus | undefined): readonly ExtensionPaletteCommand[] => {
    if (!owner || !enabled) return [];
    const task = commandTask(controller, requested);
    if (requested && !task) return [];
    const key = task && JSON.stringify([owner, task.id, task.generation.toString()]);
    const entries = task ? verified?.key === key ? verified?.entries ?? [] : [] : global;
    const candidates = entries.flatMap(entry => (entry.hostUi?.commands ?? []).filter(command => (task || !command.taskScoped)
      && (!command.invokesTool || !!controller.runExtensionHostUi))
      .map(command => {
        const shortcut = parseExtensionHostUiShortcut(command.shortcut);
        const modifiers = shortcut?.modifiers;
        const combo: AppShortcutCombo | undefined = shortcut && modifiers ? {
          code: shortcut.code, shift: modifiers.includes("shift"), alt: modifiers.includes("alt"),
          meta: modifiers.includes("meta") || modifiers.includes("mod") && platform === "darwin",
          ctrl: modifiers.includes("ctrl") || modifiers.includes("mod") && platform !== "darwin"
        } : undefined;
        return { entry, command, combo };
      }));
    return candidates.map(candidate => {
      const { entry, command, combo } = candidate;
      const usable = combo && !nativeShortcuts.some(native => appShortcutCombosEqual(combo, native))
        && !candidates.some(other => other !== candidate && other.combo && appShortcutCombosEqual(combo, other.combo));
      const run = () => {
        const now = current.current, active = selectionCurrent({ owner, entry, command, task }, now);
        if (document.visibilityState === "hidden" || authenticatedConnectionKey(now.state) !== connectionOwner
          || now.state.navigationRevision !== state.navigationRevision || !active
          || task && commandTask(now, captureTaskCommandFocus(document))?.id !== task.id) return;
        if (command.invokesTool) {
          if (!task || !now.runExtensionHostUi || running.current) return;
          const abort = new AbortController();
          running.current = abort; setFailed(undefined);
          void now.runExtensionHostUi({ extensionId: entry.id, revision: entry.revision, sessionId: task.id, generation: task.generation,
            kind: "command", id: command.commandId }, abort.signal)
            .catch(() => { if (!abort.signal.aborted) setFailed({ owner, entry, command, task }); })
            .finally(() => { if (running.current === abort) running.current = undefined; });
        } else setSelected({ owner, entry, command, task });
      };
      return { id: `plugin-${entry.id}-${command.commandId}`, title: command.title, extensionName: entry.name, ...(usable ? { combo } : {}), run };
    });
  };
  const dispatch = useRef<((event: KeyboardEvent) => boolean)>(() => false);
  dispatch.current = event => {
    if (event.key === "Process" || event.keyCode === 229 || !canOpenShortcutDialog(event)
      || document.activeElement?.closest('[role="menu"], [role="listbox"]')) return false;
    const match = available(captureTaskCommandFocus(document)).find(item => item.combo && matchesAppShortcutEvent(event, item.combo));
    if (!match) return false;
    match.run();
    return true;
  };
  const keys = useRef<readonly AppShortcutCombo[]>([]);
  keys.current = [...available(undefined), ...available(focus)].flatMap(command => command.combo ? [command.combo] : []);
  useEffect(() => {
    if (!enabled) return;
    const handler = createAppShortcutKeydownListener({
      getCombos: () => keys.current, getHandler: () => dispatch.current,
      isRecording: () => document.body.dataset.appShortcutRecording === "1"
    });
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [enabled]);

  const picked = selected && selected.owner === owner && selectionCurrent(selected, controller) ? selected : undefined;
  const close = () => setSelected(undefined);
  const modal = failed && failed.owner === owner && selectionCurrent(failed, controller)
    ? <Modal open showClose title={failed.command.title} closeLabel={t("common.close")} onClose={() => setFailed(undefined)}
      ownerDocument={document} size="small"><p role="alert">{t("extensions.hostUi.actionFailed")}</p></Modal>
    : picked && <Modal open showClose title={picked.command.title} closeLabel={t("common.close")} onClose={close}
    ownerDocument={document} size="large">
    <ExtensionMainViewPage key={`${picked.entry.id}:${picked.command.commandId}`} controller={controller} t={t}
      extensionId={picked.entry.id} hostRevision={picked.entry.revision} hostUi={{ kind: "command", id: picked.command.commandId }}
      taskSessionId={picked.task?.id} hostUiSessionGeneration={picked.task?.generation}
      embedded navigationOpen onOpenNavigation={close} onOpenIndependent={close} onDismissHostUi={close} />
  </Modal>;
  return { available, capture, modal };
}

function commandTask(controller: AppController, focus: TaskCommandFocus | undefined): SessionView | undefined {
  const task = focusedCommandTask(controller.state, focus);
  return task && !task.remoteWorkspace && !task.pairedWorkerOrigin && !task.derivationOrigin?.sideChat ? task : undefined;
}

function hasCommands(entry: ExtensionCatalogEntryView): boolean {
  return entry.owner.kind === "resource" && entry.installed && entry.enabled && entry.setup.state === "ready"
    && Boolean(entry.hostUi?.commands?.length);
}

function selectionCurrent(selection: Selection, controller: AppController): boolean {
  const { entry, command, task } = selection;
  const current = controller.state.snapshot.extensions.find(item => item.id === entry.id && item.revision === entry.revision && hasCommands(item));
  if (!current?.hostUi?.commands?.some(item => item.commandId === command.commandId)) return false;
  if (!task) return true;
  const source = commandTask(controller, { sessionId: task.id, generation: task.generation.toString() });
  return source?.targetId === task.targetId && source.backendId === task.backendId;
}
