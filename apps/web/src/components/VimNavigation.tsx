import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useVimMode } from "../vim-preferences.js";
import { activateVimHint, collectVimHints, scrollVimPage, vimNavigationAction, type VimHint } from "../vim-navigation.js";
import { isStartupUpdateInteractionBlocked } from "../startup-update-interaction.js";
import { Modal } from "./ui.js";
import type { Translator } from "./types.js";

const bindings = [
  ["f", "vim.help.hints"],
  ["j / k · Ctrl+D / Ctrl+U · Alt+J / Alt+K", "vim.help.scroll"],
  ["Esc · i / a / I / A / o / O", "vim.help.mode"],
  ["h / j / k / l · w / b / e · 0 / ^ / $ · gg / G", "vim.help.move"],
  ["d / y / c · x / s · p / P · u / Ctrl+R", "vim.help.edit"]
] as const;

export function VimNavigation({ active, routeKey, t }: { readonly active: boolean; readonly routeKey: string; readonly t: Translator }) {
  const enabled = useVimMode();
  const [hints, setHints] = useState<readonly VimHint[]>([]);
  const [prefix, setPrefix] = useState("");
  const [helpOpen, setHelpOpen] = useState(false);
  const selection = useRef<{ readonly hints: readonly VimHint[]; prefix: string } | undefined>(undefined);
  const closeHints = useCallback(() => {
    if (!selection.current) return;
    selection.current = undefined;
    delete document.body.dataset.vimHintsActive;
    setHints([]);
    setPrefix("");
  }, []);

  useEffect(() => {
    if (!active || !enabled) { closeHints(); setHelpOpen(false); return; }
    document.body.dataset.vimPageActive = "1";
    const claim = (event: KeyboardEvent) => { event.preventDefault(); event.stopImmediatePropagation(); };
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || isStartupUpdateInteractionBlocked()
        || document.body.dataset.appShortcutRecording === "1") { closeHints(); return; }
      const current = selection.current;
      if (current) {
        if (event.key === "Escape") { claim(event); closeHints(); return; }
        if (event.ctrlKey || event.metaKey || event.altKey || event.key === "Tab") { closeHints(); return; }
        if (event.key === "Backspace") {
          claim(event);
          current.prefix = current.prefix.slice(0, -1);
          setPrefix(current.prefix);
          return;
        }
        if (!/^[a-z]$/iu.test(event.key)) return;
        claim(event);
        const next = current.prefix + event.key.toLowerCase();
        const matches = current.hints.filter(hint => hint.label.startsWith(next));
        if (!matches.length) { closeHints(); return; }
        if (matches.length === 1 && matches[0]!.label === next) {
          closeHints();
          activateVimHint(matches[0]!.element);
        } else {
          current.prefix = next;
          setPrefix(next);
        }
        return;
      }

      const action = vimNavigationAction(event);
      if (action === undefined) return;
      if (action === "help") {
        claim(event);
        document.activeElement?.dispatchEvent(new Event("joko:vim-page-command", { bubbles: true }));
        setHelpOpen(open => !open);
      } else if (action === "hints") {
        const targets = collectVimHints(document);
        if (!targets.length) return;
        claim(event);
        document.activeElement?.dispatchEvent(new Event("joko:vim-page-command", { bubbles: true }));
        selection.current = { hints: targets, prefix: "" };
        document.body.dataset.vimHintsActive = "1";
        setHints(targets);
      } else {
        claim(event);
        scrollVimPage(action, event.target);
      }
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", closeHints, true);
    window.addEventListener("focusin", closeHints, true);
    window.addEventListener("scroll", closeHints, true);
    window.addEventListener("resize", closeHints);
    window.addEventListener("blur", closeHints);
    return () => {
      delete document.body.dataset.vimPageActive;
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", closeHints, true);
      window.removeEventListener("focusin", closeHints, true);
      window.removeEventListener("scroll", closeHints, true);
      window.removeEventListener("resize", closeHints);
      window.removeEventListener("blur", closeHints);
      closeHints();
    };
  }, [active, enabled, closeHints, routeKey]);

  if (!active || !enabled) return null;
  return <>
    {hints.length > 0 && createPortal(<div className="vim-hint-overlay" data-vim-hints-overlay aria-hidden="true">
      {hints.filter(hint => hint.label.startsWith(prefix)).map(hint => (
        <kbd key={hint.label} style={{ left: hint.x, top: hint.y }}>{hint.label}</kbd>
      ))}
    </div>, document.body)}
    <Modal open={helpOpen} title={t("vim.help.title")} closeLabel={t("common.close")} onClose={() => setHelpOpen(false)}>
      <dl className="vim-help">{bindings.map(([keys, label]) => <div key={label}>
        <dt><kbd>{keys}</kbd></dt><dd>{t(label)}</dd>
      </div>)}</dl>
    </Modal>
  </>;
}
