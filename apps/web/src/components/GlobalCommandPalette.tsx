import { useId, useLayoutEffect, useRef, useState, type JSX } from "react";
import { Search } from "lucide-react";
import {
  currentAppShortcutPlatform, effectiveAppShortcutCombos, getAppShortcutDefinition, isAppShortcutAvailableOnPlatform,
  matchesAppShortcutSearch, type AppShortcutCombo, type AppShortcutOverrides, type BuiltInAppShortcutId
} from "../app-shortcuts.js";
import { isStartupUpdateInteractionBlocked } from "../startup-update-interaction.js";
import { useAppShortcut } from "../use-app-shortcut.js";
import { ShortcutComboKeycaps, shortcutAvailableInWindow } from "./AppShortcutsSettings.js";
import { canOpenShortcutDialog } from "./ShortcutHelpDialog.js";
import { captureTaskCommandFocus, type PaletteProject, type PaletteTask, type TaskCommandFocus } from "./command-palette-tasks.js";
import type { Translator } from "./types.js";
import { Modal, modalOwnsKeyboardEvent } from "./ui.js";

// Never synthesize keystrokes or infer executable actions from translated labels.
const commandIds = [
  "new-maker", "open-settings", "toggle-sidebar", "toggle-right-sidebar", "toggle-inbox", "search-tasks",
  "session-next-attention", "session-history-back", "session-history-forward",
  "open-terminal", "toggle-review-tab", "open-file-browser", "open-browser-tab", "switch-split-pane",
  "archive-or-complete-task", "snooze-task", "edit-task-tags", "delete-task", "toggle-task-pin",
  "rename-task", "toggle-task-mute", "copy-session-link", "fork-task", "copy-conversation-markdown",
  "open-task-new-window", "focus-composer", "open-model-picker", "toggle-plan-mode", "toggle-fast-mode",
  "increase-reasoning-effort", "decrease-reasoning-effort", "zoom-in", "zoom-out", "zoom-reset"
] as const satisfies readonly BuiltInAppShortcutId[];
type CommandId = (typeof commandIds)[number];
type CommandAction = (() => void) | string | null;
export type WindowCommands = Readonly<Record<CommandId, CommandAction | {
  readonly forTask: (focus: TaskCommandFocus | undefined) => CommandAction;
}>>;

type PaletteRowAction =
  | { readonly kind: "command"; readonly run: (() => void) | string; readonly afterClose: boolean }
  | { readonly kind: "task"; readonly task: PaletteTask }
  | { readonly kind: "project"; readonly project: PaletteProject };

interface PaletteRow {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly combos: readonly AppShortcutCombo[];
  readonly action: PaletteRowAction;
}

export function GlobalCommandPalette({ actions, overrides, t, tasks, projects }: {
  readonly tasks?: {
    readonly list: () => readonly PaletteTask[];
    readonly contains: (key: string) => boolean;
    readonly open: (task: PaletteTask, stillVisible: () => boolean) => boolean;
  };
  readonly projects?: {
    readonly list: () => readonly PaletteProject[];
    readonly contains: (key: string) => boolean;
    readonly open: (project: PaletteProject, stillVisible: () => boolean) => boolean;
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
  const containsProject = useRef(projects?.contains);
  useLayoutEffect(() => {
    containsTask.current = tasks?.contains;
    containsProject.current = projects?.contains;
    return () => {
      containsTask.current = undefined;
      containsProject.current = undefined;
    };
  }, [tasks?.contains, projects?.contains]);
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
    const needsTask = commandIds.some(id => {
      const entry = actions[id];
      return entry !== null && typeof entry === "object" && shortcutAvailableInWindow(id);
    });
    setTaskFocus(needsTask ? captureTaskCommandFocus(document) : undefined);
    setQuery("");
    setSelected(undefined);
    setOpen(true);
    return true;
  }, { stopImmediate: true, platform });

  const trimmedStart = query.trimStart();
  const commandsOnly = !tasks || trimmedStart.startsWith(">");
  const projectsOnly = Boolean(tasks && projects) && !commandsOnly && trimmedStart.startsWith("@");
  const search = tasks && (commandsOnly || projectsOnly) ? trimmedStart.slice(1).trimStart() : query;
  const results: PaletteRow[] = [];
  if (open && tasks && !commandsOnly && !projectsOnly) {
    const terms = search.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
    for (const task of tasks.list()) {
      const text = [task.label, task.description, task.tags].join(" ").toLocaleLowerCase();
      if (!terms.every(term => text.includes(term))) continue;
      results.push({ id: task.key, label: task.label, description: task.description, combos: [], action: { kind: "task", task } });
      if (results.length === (terms.length ? 12 : 6)) break;
    }
  }
  if (open && projects && !commandsOnly && (projectsOnly || search.trim().length > 0)) {
    const terms = search.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
    let addedProjects = 0;
    for (const project of projects.list()) {
      const text = [project.label, project.description, project.workspacePath].join(" ").toLocaleLowerCase();
      if (!terms.every(term => text.includes(term))) continue;
      results.push({ id: project.key, label: project.label, description: project.description, combos: [], action: { kind: "project", project } });
      addedProjects += 1;
      if (addedProjects === (projectsOnly ? 20 : 6)) break;
    }
  }
  if (open && !projectsOnly) for (const id of commandIds) {
    if (!isAppShortcutAvailableOnPlatform(id, platform) || !shortcutAvailableInWindow(id)) continue;
    const command = actions[id];
    const resolved = command !== null && typeof command === "object" ? command.forTask(taskFocus) : command;
    if (resolved === null) continue;
    const definition = getAppShortcutDefinition(id);
    const label = t(definition.labelKey), description = t(definition.descriptionKey);
    const combos = effectiveAppShortcutCombos(id, overrides, platform);
    if (!matchesAppShortcutSearch({ label, description: description + " " + id, combos, platform, query: search })) continue;
    // The active pane refuses owned commands while any modal holds the keyboard.
    results.push({ id, label, description, combos, action: { kind: "command", run: resolved,
      afterClose: typeof command === "object" || id === "search-tasks" } });
  }
  // Pin even the implicit first task. A live reorder must not retarget Enter.
  const active = selected === undefined ? results[0] : results.find(row => row.id === selected);
  const optionId = (row: PaletteRow) => listId + "-" + (row.action.kind === "command" ? row.id : `${row.action.kind}-${results.indexOf(row)}`);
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
  const placeholder = t(tasks ? (projects ? "commandPalette.mixedSearchWithProjects" : "commandPalette.mixedSearch") : "settings.shortcuts.searchPlaceholder");
  const run = (id: string) => {
    const action = results.find(row => row.id === id)?.action;
    if (!action || committed.current || isStartupUpdateInteractionBlocked() || !input.current?.isConnected) return;
    if (action.kind === "command" && typeof action.run === "string") return;
    committed.current = true;
    if (action.kind === "task") {
      if (!tasks?.open(action.task, () => containsTask.current?.(id) === true)) {
        committed.current = false;
        setSelected(null);
        return;
      }
      setOpen(false);
      return;
    }
    if (action.kind === "project") {
      if (!projects?.open(action.project, () => containsProject.current?.(id) === true)) {
        committed.current = false;
        setSelected(null);
        return;
      }
      setOpen(false);
      return;
    }
    const fn = action.run;
    if (action.afterClose && typeof fn === "function") focusAfterClose.current = fn;
    setOpen(false);
    if (typeof fn === "function" && !action.afterClose) fn();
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
        const disabled = row.action.kind === "command" && typeof row.action.run === "string";
        const disabledReason = row.action.kind === "command" && typeof row.action.run === "string" ? row.action.run : undefined;
        return <button key={row.id} type="button" role="option" tabIndex={-1} id={optionId(row)}
          data-command-id={row.action.kind === "command" ? row.id : undefined}
          data-task-option={row.action.kind === "task" || undefined}
          data-project-option={row.action.kind === "project" || undefined}
          aria-selected={active?.id === row.id} aria-disabled={disabled} disabled={disabled}
          className="command-palette__option" onMouseDown={event => event.preventDefault()} onClick={() => run(row.id)}>
          <span><strong>{row.label}</strong><small>{disabledReason ?? row.description}</small></span>
          {row.combos.length > 0 && <ShortcutComboKeycaps combos={row.combos} platform={platform} />}
        </button>;
      })}
    </div>
    {!results.length && <p className="shortcut-settings__empty" role="status">{t(projectsOnly ? "commandPalette.projectsEmpty" : tasks && !commandsOnly ? "commandPalette.mixedEmpty" : "commandPalette.empty")}</p>}
  </Modal>;
}
