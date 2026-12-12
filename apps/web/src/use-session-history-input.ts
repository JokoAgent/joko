import { useLayoutEffect, useRef } from "react";
import { isStartupUpdateInteractionBlocked } from "./startup-update-interaction.js";

type Direction = -1 | 1;
type Source = "mouse" | "key" | "native";
const SIDE_BUTTON_DEDUP_MS = 120;

function ownsInput(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(
    "iframe, .browser-canvas, .remote-browser__viewport, .xterm, .cm-editor, input, textarea, select, [contenteditable='true']"
  ) !== null;
}

/** Some mice deliver the same press as an Electron command, DOM button and browser key. */
export function useSessionHistoryInput(owner: string | undefined, navigate: (direction: Direction) => boolean): void {
  const visit = useRef(navigate);
  useLayoutEffect(() => { visit.current = navigate; });
  const desktop = window.jokoDesktop;
  const bridge = (desktop?.platform === "win32" || desktop?.platform === "linux")
    && desktop.capabilities?.includes("navigation.sessionHistory") ? desktop.sessionHistory : undefined;
  useLayoutEffect(() => {
    if (owner === undefined || bridge === undefined) return;
    let active = true;
    let pressed: Direction | undefined;
    let recent: { direction: Direction; at: number; sources: Set<Source> }[] = [];
    const blocked = () => !active || !document.hasFocus() || document.hidden || isStartupUpdateInteractionBlocked()
      || document.body.classList.contains("modal-open") || document.body.dataset.appShortcutRecording === "1"
      || ownsInput(document.activeElement);
    const cancel = () => { pressed = undefined; };
    const trigger = (direction: Direction, source: Source) => {
      if (pressed === direction) cancel();
      if (blocked()) return;
      const at = performance.now();
      // Pair each representation once per press, including late native echoes of two fast clicks.
      recent = recent.filter(item => item.direction === direction && at - item.at < SIDE_BUTTON_DEDUP_MS);
      const echo = recent.find(item => !item.sources.has(source));
      if (echo) { echo.sources.add(source); return; }
      recent.push({ direction, at, sources: new Set([source]) });
      visit.current(direction);
    };
    const mouse = (event: MouseEvent) => {
      const direction = event.button === 3 ? -1 : event.button === 4 ? 1 : undefined;
      if (direction === undefined) return;
      const matched = pressed === direction;
      if (event.type !== "auxclick") cancel();
      if (event.defaultPrevented || ownsInput(event.target) || ownsInput(document.activeElement)) return;
      event.preventDefault();
      if (event.type === "mousedown" && !blocked()) pressed = direction;
      if (event.type === "mouseup" && matched) trigger(direction, "mouse");
    };
    const key = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) { cancel(); return; }
      const direction = event.key === "BrowserBack" ? -1 : event.key === "BrowserForward" ? 1 : undefined;
      if (direction === undefined || event.defaultPrevented || event.isComposing || ownsInput(event.target)
        || ownsInput(document.activeElement)) return;
      event.preventDefault();
      if (!event.repeat) trigger(direction, "key");
    };
    const unsubscribe = bridge.onNavigate(direction => trigger(direction, "native"));
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", key, true);
    window.addEventListener("mousedown", mouse, true);
    window.addEventListener("mouseup", mouse, true);
    window.addEventListener("auxclick", mouse, true);
    return () => {
      active = false;
      unsubscribe();
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("mousedown", mouse, true);
      window.removeEventListener("mouseup", mouse, true);
      window.removeEventListener("auxclick", mouse, true);
    };
  }, [bridge, owner]);
}
