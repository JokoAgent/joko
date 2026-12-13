import { useRef, useState, type JSX } from "react";
import { Search } from "lucide-react";
import {
  APP_SHORTCUT_DEFINITION_LIST, SWITCH_SESSION_SHORTCUT_IDS, currentAppShortcutPlatform, effectiveAppShortcutCombos,
  isAppShortcutAvailableOnPlatform, matchesAppShortcutSearch, type AppShortcutOverrides
} from "../app-shortcuts.js";
import { useAppShortcut } from "../use-app-shortcut.js";
import { useAwayGuardShortcut } from "../use-away-guard-shortcut.js";
import { ShortcutComboKeycaps, shortcutAvailableInWindow } from "./AppShortcutsSettings.js";
import type { Translator } from "./types.js";
import { Button, Modal, modalOwnsKeyboardEvent } from "./ui.js";

const scopes = ["app", "composer", "workdir-doc", "browser"] as const;
const editor = "input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=textbox], [role=combobox], .cm-editor, .ProseMirror, .xterm, iframe, webview, [inert]";

export function canOpenShortcutDialog(event: KeyboardEvent): boolean {
  return !document.body.classList.contains("modal-open") && !document.querySelector('[aria-modal="true"]')
    && !document.activeElement?.closest(editor)
    && !event.composedPath().some(node => node instanceof Element && node.matches(editor));
}

/** Read-only, live projection of the shortcuts owned by this workbench window. */
export function ShortcutHelpDialog({ overrides, t, onCustomize }: {
  readonly overrides: AppShortcutOverrides;
  readonly t: Translator;
  readonly onCustomize: () => void;
}): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const platform = currentAppShortcutPlatform();
  const awayGuardCombos = useAwayGuardShortcut(overrides, platform);
  useAppShortcut("shortcut-cheatsheet", overrides, event => {
    if (open) {
      const dialog = input.current?.closest<HTMLElement>('[aria-modal="true"]');
      if (!dialog || !modalOwnsKeyboardEvent(event, dialog)) return false;
      setOpen(false);
      return true;
    }
    if (!canOpenShortcutDialog(event)) return false;
    setQuery("");
    setOpen(true);
    return true;
  }, { stopImmediate: true, platform });
  if (!open) return null;

  const searching = query.trim() !== "";
  const quickSwitch = !searching && SWITCH_SESSION_SHORTCUT_IDS.every(id =>
    overrides[id] === undefined && effectiveAppShortcutCombos(id, overrides, platform).length === 1);
  const rows = APP_SHORTCUT_DEFINITION_LIST.flatMap(definition => {
    const { id, scope } = definition;
    if (!isAppShortcutAvailableOnPlatform(id, platform) || !shortcutAvailableInWindow(id)
      || id === "close-tab-or-window" && !window.jokoDesktop) return [];
    if (quickSwitch && id.startsWith("switch-session-") && id !== "switch-session-1") return [];
    const range = quickSwitch && id === "switch-session-1";
    const label = t(range ? "settings.shortcuts.quickSwitchRange.label" : definition.labelKey);
    const combos = range
      ? [effectiveAppShortcutCombos("switch-session-1", overrides, platform)[0]!,
         effectiveAppShortcutCombos("switch-session-9", overrides, platform)[0]!]
      : id === "away-guard" ? awayGuardCombos : effectiveAppShortcutCombos(id, overrides, platform);
    if (searching ? !matchesAppShortcutSearch({ label, description: t(definition.descriptionKey) + " " + id, combos, platform, query })
      : combos.length === 0) return [];
    return [{ id, scope, label, combos, range }];
  });

  return <Modal open title={t("settings.shortcuts.title")} className="shortcut-help" showClose closeLabel={t("common.close")}
    onClose={() => setOpen(false)} initialFocus={() => input.current} ownerDocument={document} dismissOnBackdrop={false}>
    <div className="shortcut-settings__toolbar">
      <label className="shortcut-settings__search">
        <Search aria-hidden="true" />
        <input ref={input} type="search" value={query} placeholder={t("settings.shortcuts.searchPlaceholder")}
          aria-label={t("settings.shortcuts.searchPlaceholder")} onChange={event => setQuery(event.target.value)}
          onKeyDown={event => { if (event.key === "Enter") event.stopPropagation(); }} />
      </label>
      <Button onClick={() => { setOpen(false); onCustomize(); }}>{t("settings.shortcuts.customize")}</Button>
    </div>
    {rows.length === 0 && <p className="shortcut-settings__empty" role="status">{t("settings.shortcuts.emptyFilter")}</p>}
    {scopes.map(scope => {
      const matches = rows.filter(row => row.scope === scope);
      if (!matches.length) return null;
      return <section key={scope}>
        <h3>{t(`settings.shortcuts.group.${scope}`)}</h3>
        {matches.map(row => <div key={row.id} className="shortcut-help__row" data-shortcut-help={row.id}>
          <span>{row.label}</span>
          {row.combos.length === 0 ? <kbd className="shortcut-keycap is-empty">{t("settings.shortcuts.none")}</kbd>
            : <ShortcutComboKeycaps combos={row.combos} platform={platform} separator={row.range ? "–" : "/"} />}
        </div>)}
      </section>;
    })}
  </Modal>;
}
