import { useId, useLayoutEffect, useRef, useState, type JSX } from "react";
import { ArrowLeft, Search } from "lucide-react";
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
import type { ExtensionPaletteCommand } from "./ExtensionViewCommands.js";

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

export function GlobalCommandPalette({ actions, overrides, t, tasks, projects, extensionCommands, onFocusCapture }: {
  readonly tasks?: {
    readonly list: () => readonly PaletteTask[];
    readonly contains: (key: string) => boolean;
    readonly open: (task: PaletteTask, stillVisible: () => boolean) => boolean;
  };
  readonly projects?: {
    readonly inbox?: boolean;
    readonly searchOnly?: (project: PaletteProject) => boolean;
    readonly list: () => readonly PaletteProject[];
    readonly contains: (key: string) => boolean;
    readonly open: (project: PaletteProject, stillVisible: () => boolean) => boolean;
  };
  readonly actions: WindowCommands;
  readonly extensionCommands?: (focus: TaskCommandFocus | undefined) => readonly ExtensionPaletteCommand[];
  readonly onFocusCapture?: (focus: TaskCommandFocus | undefined) => void;
  readonly overrides: AppShortcutOverrides;
  readonly t: Translator;
}): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const [taskFocus, setTaskFocus] = useState<TaskCommandFocus>();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<{ key: string; query: string }>();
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
    const captured = needsTask || extensionCommands ? captureTaskCommandFocus(document) : undefined;
    setTaskFocus(captured);
    onFocusCapture?.(captured);
    setScope(undefined);
    setQuery("");
    setSelected(undefined);
    setOpen(true);
    return true;
  }, { stopImmediate: true, platform });

  const trimmedStart = query.trimStart();
  const commandsOnly = !scope && (!tasks || trimmedStart.startsWith(">"));
  const projectsOnly = !scope && Boolean(tasks && projects) && !commandsOnly && trimmedStart.startsWith("@");
  const search = tasks && (commandsOnly || projectsOnly) ? trimmedStart.slice(1).trimStart() : query;
  const terms = search.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const results: PaletteRow[] = [];
  const projectList = open && !commandsOnly && (scope || projectsOnly || terms.length) ? projects?.list() ?? [] : [];
  const scopedProject = scope && projectList.find(project => project.key === scope.key);
  if (!scope) {
    const matches = projectList.flatMap(project => {
      const name = project.label.toLocaleLowerCase();
      const text = [name, project.description, project.workspacePath].join(" ").toLocaleLowerCase();
      if (!terms.every(term => text.includes(term))) return [];
      const rank = !terms.every(term => name.includes(term)) ? 2 : name.startsWith(terms[0] ?? "") ? 0 : 1;
      return [{ project, rank }];
    });
    for (const { project } of matches.sort((a, b) => a.rank - b.rank).slice(0, projectsOnly ? 50 : 3)) {
      results.push({ id: project.key, label: project.label, description: project.description, combos: [], action: { kind: "project", project } });
    }
  }
  if (open && tasks && !commandsOnly && !projectsOnly && (!scope || scopedProject)) {
    const limit = results.length + (scope ? 50 : terms.length ? 12 : 6);
    for (const task of tasks.list()) {
      if (scope && task.projectKey !== scope.key) continue;
      const text = [task.label, scope ? "" : task.description, task.tags, task.workspacePath].join(" ").toLocaleLowerCase();
      if (!terms.every(term => text.includes(term))) continue;
      results.push({ id: task.key, label: task.label, description: task.description, combos: [], action: { kind: "task", task } });
      if (results.length === limit) break;
    }
  }
  const commandLimit = results.length + (commandsOnly || terms.length ? 30 : 8);
  if (open && !scope && !projectsOnly) for (const id of commandIds) {
    // Settings is a cross-platform route. Only its native accelerator belongs to macOS.
    if (!shortcutAvailableInWindow(id) || (id !== "open-settings" && !isAppShortcutAvailableOnPlatform(id, platform))) continue;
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
    if (results.length === commandLimit) break;
  }
  if (open && !scope && !projectsOnly) for (const command of extensionCommands?.(taskFocus) ?? []) {
    if (results.length >= commandLimit) break;
    const combos = command.combo ? [command.combo] : [];
    if (!matchesAppShortcutSearch({ label: command.title, description: command.extensionName, combos, platform, query: search })) continue;
    results.push({ id: command.id, label: command.title, description: command.extensionName, combos,
      action: { kind: "command", run: command.run, afterClose: true } });
  }
  // Pin even the implicit first task. A live reorder must not retarget Enter.
  const active = selected === undefined ? results[0] : results.find(row => row.id === selected);
  const optionId = (row: PaletteRow) => listId + "-" + (row.action.kind === "command" ? row.id : `${row.action.kind}-${results.indexOf(row)}`);
  const activeId = active && optionId(active);
  useLayoutEffect(() => {
    if (!tasks || !open) return;
    if (selected === undefined && active) setSelected(active.id);
    else if (selected != null && !active) setSelected(null);
  }, [tasks, open, selected, active?.id]);
  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);
  if (!open) return null;
  const title = t(tasks ? "commandPalette.mixedTitle" : "commandPalette.title");
  const placeholder = scope ? t("commandPalette.projectTasks", { project: scopedProject?.label ?? t("common.unavailable") })
    : t(tasks ? (projects ? "commandPalette.mixedSearchWithProjects" : "commandPalette.mixedSearch") : "settings.shortcuts.searchPlaceholder");
  const enterProject = (project: PaletteProject) => {
    if (!containsProject.current?.(project.key) || isStartupUpdateInteractionBlocked()) return;
    setScope({ key: project.key, query });
    setQuery("");
    setSelected(undefined);
    input.current?.focus();
  };
  const exitProject = () => {
    if (!scope) return;
    setScope(undefined);
    setQuery(scope.query);
    setSelected(scope.key);
    input.current?.focus();
  };
  const run = (id: string) => {
    const action = results.find(row => row.id === id)?.action;
    if (!action || committed.current || isStartupUpdateInteractionBlocked() || !input.current?.isConnected) return;
    if (action.kind === "command" && typeof action.run === "string") return;
    if (action.kind === "project" && (projects?.inbox || projects?.searchOnly?.(action.project))) {
      enterProject(action.project);
      return;
    }
    committed.current = true;
    if (action.kind === "task") {
      const stillVisible = () => containsTask.current?.(id) === true && (!scope || containsProject.current?.(scope.key) === true);
      if (!stillVisible() || !tasks?.open(action.task, stillVisible)) {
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
      {scope && <button type="button" className="icon-button" aria-label={t("commandPalette.exitProject")} onClick={exitProject}>
        <ArrowLeft aria-hidden="true" size={16} />
      </button>}
      <label className="shortcut-settings__search">
        <Search aria-hidden="true" />
        <input ref={input} role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls={listId}
          aria-activedescendant={activeId} autoComplete="off" value={query} placeholder={placeholder}
          aria-label={placeholder} onChange={event => { setQuery(event.target.value); setSelected(undefined); }}
          onKeyDown={event => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
              || event.ctrlKey || event.altKey || event.metaKey) return;
            if (scope && (event.shiftKey && event.key === "Tab"
              || !event.shiftKey && !query && (event.key === "Backspace" || event.key === "ArrowLeft"))) {
              event.preventDefault(); event.stopPropagation(); exitProject(); return;
            }
            if (event.shiftKey) return;
            if (active?.action.kind === "project" && (event.key === "Tab"
              || event.key === "ArrowRight" && event.currentTarget.selectionStart === query.length && event.currentTarget.selectionEnd === query.length)) {
              event.preventDefault(); event.stopPropagation(); enterProject(active.action.project); return;
            }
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
          className="command-palette__option" onMouseEnter={() => setSelected(row.id)}
          onMouseDown={event => event.preventDefault()} onClick={() => run(row.id)}>
          <span><strong>{row.label}</strong><small>{disabledReason ?? row.description}</small></span>
          {row.combos.length > 0 && <ShortcutComboKeycaps combos={row.combos} platform={platform} />}
          {row.action.kind === "project" && <small>{t("commandPalette.enterProject")}</small>}
        </button>;
      })}
    </div>
    {!results.length && <p className="shortcut-settings__empty" role="status">{t(scope ? "commandPalette.noProjectTasks" : projectsOnly ? "commandPalette.projectsEmpty" : tasks && !commandsOnly ? "commandPalette.mixedEmpty" : "commandPalette.empty")}</p>}
  </Modal>;
}
