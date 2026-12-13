import { useId, useLayoutEffect, useRef, useState, type JSX } from "react";
import { Search } from "lucide-react";
import {
  currentAppShortcutPlatform, effectiveAppShortcutCombos, getAppShortcutDefinition, isAppShortcutAvailableOnPlatform,
  matchesAppShortcutSearch, type AppShortcutCombo, type AppShortcutId, type AppShortcutOverrides
} from "../app-shortcuts.js";
import { isStartupUpdateInteractionBlocked } from "../startup-update-interaction.js";
import { useAppShortcut } from "../use-app-shortcut.js";
import { ShortcutComboKeycaps, shortcutAvailableInWindow } from "./AppShortcutsSettings.js";
import { canOpenShortcutDialog } from "./ShortcutHelpDialog.js";
import { captureTaskCommandFocus, type PaletteTask, type TaskCommandFocus } from "./command-palette-tasks.js";
import type { Translator } from "./types.js";
import { Modal, modalOwnsKeyboardEvent } from "./ui.js";

// Never synthesize keystrokes or infer executable actions from translated labels.
const commandIds = [
  "new-maker", "open-settings", "toggle-sidebar", "toggle-right-sidebar", "session-history-back", "session-history-forward",
  "rename-task", "copy-session-link", "open-task-new-window", "focus-composer", "zoom-in", "zoom-out", "zoom-reset"
] as const satisfies readonly AppShortcutId[];
type CommandId = (typeof commandIds)[number];
type CommandAction = (() => void) | string;
export type WindowCommands = Readonly<Record<CommandId, CommandAction | {
  readonly forTask: (focus: TaskCommandFocus | undefined) => CommandAction;
}>>;

interface PaletteRow {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly combos: readonly AppShortcutCombo[];
  readonly action: string | (() => void) | PaletteTask;
}

export function GlobalCommandPalette({ actions, overrides, t, tasks }: {
  readonly tasks?: {
    readonly list: () => readonly PaletteTask[];
    readonly contains: (key: string) => boolean;
    readonly open: (task: PaletteTask, stillVisible: () => boolean) => boolean;
  };
  readonly actions: WindowCommands;
  readonly overrides: AppShortcutOverrides;
  readonly t: Translator;
}): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const [taskFocus, setTaskFocus] = useState<TaskCommandFocus>();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>();
  const containsTask = useRef(tasks?.contains);
  useLayoutEffect(() => {
    containsTask.current = tasks?.contains;
    return () => { containsTask.current = undefined; };
  }, [tasks?.contains]);
  const input = useRef<HTMLInputElement>(null);
  const committed = useRef(false);
  const trigger = useRef<Element | null>(null);
  const focusAfterClose = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (open) return;
    // Let Modal release its lock and restore the trigger before resolving the composer owner.
    const focus = focusAfterClose.current;
    focusAfterClose.current = null;
    if (focus && document.activeElement === trigger.current && !isStartupUpdateInteractionBlocked()) focus();
    trigger.current = null;
  }, [open]);
  const listId = useId();
  const platform = currentAppShortcutPlatform();
  useAppShortcut(tasks ? "command-palette" : "command-palette-commands", overrides, event => {
    if (tasks && (event.key === "Process" || event.keyCode === 229 || document.visibilityState === "hidden")) return false;
    if (open) {
      const dialog = input.current?.closest<HTMLElement>('[aria-modal="true"]');
      if (!dialog || !modalOwnsKeyboardEvent(event, dialog)) return false;
      setOpen(false);
      return true;
    }
    if (!canOpenShortcutDialog(event)) return false;
    if (tasks && (document.activeElement?.closest('[role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"]')
      || document.querySelector('[data-conversation-search-popover="true"]'))) return false;
    committed.current = false;
    trigger.current = document.activeElement;
    const needsTask = commandIds.some(id => typeof actions[id] === "object" && shortcutAvailableInWindow(id));
    setTaskFocus(needsTask ? captureTaskCommandFocus(document) : undefined);
    setQuery("");
    setSelected(undefined);
    setOpen(true);
    return true;
  }, { stopImmediate: true, platform });

  const commandsOnly = !tasks || query.trimStart().startsWith(">");
  const search = tasks && commandsOnly ? query.trimStart().slice(1).trimStart() : query;
  const results: PaletteRow[] = [];
  if (open && tasks && !commandsOnly) {
    const terms = search.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
    for (const task of tasks.list()) {
      const text = [task.label, task.description, task.tags].join(" ").toLocaleLowerCase();
      if (!terms.every(term => text.includes(term))) continue;
      results.push({ id: task.key, label: task.label, description: task.description, combos: [], action: task });
      if (results.length === (terms.length ? 12 : 6)) break;
    }
  }
  if (open) for (const id of commandIds) {
    if (!isAppShortcutAvailableOnPlatform(id, platform) || !shortcutAvailableInWindow(id)) continue;
    const definition = getAppShortcutDefinition(id);
    const label = t(definition.labelKey), description = t(definition.descriptionKey);
    const combos = effectiveAppShortcutCombos(id, overrides, platform);
    if (!matchesAppShortcutSearch({ label, description: description + " " + id, combos, platform, query: search })) continue;
    const command = actions[id];
    results.push({ id, label, description, combos, action: typeof command === "object" ? command.forTask(taskFocus) : command });
  }
  // Pin even the implicit first task. A live reorder must not retarget Enter.
  const active = selected === undefined ? results[0] : results.find(row => row.id === selected);
  const optionId = (row: PaletteRow) => listId + "-" + (typeof row.action === "object" ? "task-" + results.indexOf(row) : row.id);
  const activeId = active && optionId(active);
  useLayoutEffect(() => {
    if (!tasks || !open) return;
    if (selected === undefined) setSelected(active?.id ?? null);
    else if (!active && selected !== null) setSelected(null);
  }, [tasks, open, selected, active?.id]);
  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);
  if (!open) return null;
  const title = t(tasks ? "commandPalette.mixedTitle" : "commandPalette.title");
  const placeholder = t(tasks ? "commandPalette.mixedSearch" : "settings.shortcuts.searchPlaceholder");
  const run = (id: string) => {
    const action = results.find(row => row.id === id)?.action;
    if (!action || typeof action === "string" || committed.current || isStartupUpdateInteractionBlocked() || !input.current?.isConnected) return;
    committed.current = true;
    if (typeof action === "object" && !tasks?.open(action, () => containsTask.current?.(id) === true)) {
      committed.current = false;
      setSelected(null);
      return;
    }
    if (id === "focus-composer" && typeof action === "function") focusAfterClose.current = action;
    setOpen(false);
    if (typeof action === "function" && id !== "focus-composer") action();
  };
  return <Modal open title={title} showClose closeLabel={t("common.close")} className="shortcut-help command-palette"
    onClose={() => setOpen(false)} initialFocus={() => input.current} ownerDocument={document}>
    <div className="shortcut-settings__toolbar">
      <label className="shortcut-settings__search">
        <Search aria-hidden="true" />
        <input ref={input} role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls={listId}
          aria-activedescendant={activeId} autoComplete="off" value={query} placeholder={placeholder}
          aria-label={placeholder} onChange={event => { setQuery(event.target.value); setSelected(undefined); }}
          onKeyDown={event => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
              || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown" && event.key !== "Enter") return;
            event.stopPropagation();
            event.preventDefault();
            if (event.key === "Enter") { if (active && !event.repeat) run(active.id); return; }
            if (!results.length) return;
            const delta = event.key === "ArrowDown" ? 1 : -1;
            const from = active ? results.indexOf(active) : delta === 1 ? -1 : 0;
            setSelected(results[(from + delta + results.length) % results.length]?.id);
          }} />
      </label>
    </div>
    <div id={listId} role="listbox" aria-label={title}>
      {results.map(row => {
        const disabled = typeof row.action === "string";
        return <button key={row.id} type="button" role="option" tabIndex={-1} id={optionId(row)}
          data-command-id={typeof row.action === "object" ? undefined : row.id} data-task-option={typeof row.action === "object" || undefined}
          aria-selected={active?.id === row.id} aria-disabled={disabled} disabled={disabled}
          className="command-palette__option" onMouseDown={event => event.preventDefault()} onClick={() => run(row.id)}>
          <span><strong>{row.label}</strong><small>{typeof row.action === "string" ? row.action : row.description}</small></span>
          {row.combos.length > 0 && <ShortcutComboKeycaps combos={row.combos} platform={platform} />}
        </button>;
      })}
    </div>
    {!results.length && <p className="shortcut-settings__empty" role="status">{t(tasks && !commandsOnly ? "commandPalette.mixedEmpty" : "commandPalette.empty")}</p>}
  </Modal>;
}
