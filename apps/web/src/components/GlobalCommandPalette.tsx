import { useId, useLayoutEffect, useRef, useState, type JSX } from "react";
import { Search } from "lucide-react";
import {
  currentAppShortcutPlatform, effectiveAppShortcutCombos, getAppShortcutDefinition, isAppShortcutAvailableOnPlatform,
  matchesAppShortcutSearch, type AppShortcutId, type AppShortcutOverrides
} from "../app-shortcuts.js";
import { isStartupUpdateInteractionBlocked } from "../startup-update-interaction.js";
import { useAppShortcut } from "../use-app-shortcut.js";
import { ShortcutComboKeycaps, shortcutAvailableInWindow } from "./AppShortcutsSettings.js";
import { canOpenShortcutDialog } from "./ShortcutHelpDialog.js";
import type { Translator } from "./types.js";
import { Modal, modalOwnsKeyboardEvent } from "./ui.js";

// Never synthesize keystrokes or infer executable actions from translated labels.
const commandIds = [
  "new-maker", "open-settings", "toggle-sidebar", "session-history-back", "session-history-forward",
  "zoom-in", "zoom-out", "zoom-reset"
] as const satisfies readonly AppShortcutId[];
type CommandId = (typeof commandIds)[number];
export type WindowCommands = Readonly<Record<CommandId, (() => void) | string>>;

export function GlobalCommandPalette({ actions, overrides, t }: {
  readonly actions: WindowCommands;
  readonly overrides: AppShortcutOverrides;
  readonly t: Translator;
}): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<CommandId>();
  const input = useRef<HTMLInputElement>(null);
  const committed = useRef(false);
  const listId = useId();
  const platform = currentAppShortcutPlatform();
  useAppShortcut("command-palette-commands", overrides, event => {
    if (open) {
      const dialog = input.current?.closest<HTMLElement>('[aria-modal="true"]');
      if (!dialog || !modalOwnsKeyboardEvent(event, dialog)) return false;
      setOpen(false);
      return true;
    }
    if (!canOpenShortcutDialog(event)) return false;
    committed.current = false;
    setQuery("");
    setSelected(undefined);
    setOpen(true);
    return true;
  }, { stopImmediate: true, platform });

  const results = !open ? [] : commandIds.flatMap(id => {
    if (!isAppShortcutAvailableOnPlatform(id, platform) || !shortcutAvailableInWindow(id)) return [];
    const definition = getAppShortcutDefinition(id);
    const label = t(definition.labelKey), description = t(definition.descriptionKey);
    const combos = effectiveAppShortcutCombos(id, overrides, platform);
    if (!matchesAppShortcutSearch({ label, description: description + " " + id, combos, platform, query })) return [];
    return [{ id, label, description, combos, action: actions[id] }];
  });
  const active = results.find(row => row.id === selected) ?? results[0];
  const activeId = active ? listId + "-" + active.id : undefined;
  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);
  if (!open) return null;
  const run = (id: CommandId) => {
    const action = actions[id];
    if (committed.current || typeof action !== "function" || isStartupUpdateInteractionBlocked() || !input.current?.isConnected) return;
    committed.current = true;
    setOpen(false);
    action();
  };
  return <Modal open title={t("commandPalette.title")} showClose closeLabel={t("common.close")} className="shortcut-help command-palette"
    onClose={() => setOpen(false)} initialFocus={() => input.current} ownerDocument={document}>
    <div className="shortcut-settings__toolbar">
      <label className="shortcut-settings__search">
        <Search aria-hidden="true" />
        <input ref={input} role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls={listId}
          aria-activedescendant={activeId} autoComplete="off" value={query} placeholder={t("settings.shortcuts.searchPlaceholder")}
          aria-label={t("settings.shortcuts.searchPlaceholder")} onChange={event => { setQuery(event.target.value); setSelected(undefined); }}
          onKeyDown={event => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
              || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown" && event.key !== "Enter") return;
            event.stopPropagation();
            event.preventDefault();
            if (!active) return;
            if (event.key === "Enter") { if (!event.repeat) run(active.id); return; }
            const delta = event.key === "ArrowDown" ? 1 : -1;
            setSelected(results[(results.indexOf(active) + delta + results.length) % results.length]?.id);
          }} />
      </label>
    </div>
    <div id={listId} role="listbox" aria-label={t("commandPalette.title")}>
      {results.map(row => {
        const disabled = typeof row.action === "string";
        return <button key={row.id} type="button" role="option" tabIndex={-1} id={listId + "-" + row.id}
          data-command-id={row.id} aria-selected={active?.id === row.id} aria-disabled={disabled} disabled={disabled}
          className="command-palette__option" onMouseDown={event => event.preventDefault()} onClick={() => run(row.id)}>
          <span><strong>{row.label}</strong><small>{typeof row.action === "string" ? row.action : row.description}</small></span>
          {row.combos.length > 0 && <ShortcutComboKeycaps combos={row.combos} platform={platform} />}
        </button>;
      })}
    </div>
    {!results.length && <p className="shortcut-settings__empty" role="status">{t("commandPalette.empty")}</p>}
  </Modal>;
}
