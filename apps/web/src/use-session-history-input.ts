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

function inputBlocked(): boolean {
  return !document.hasFocus() || document.hidden || isStartupUpdateInteractionBlocked()
    || document.body.classList.contains("modal-open") || document.body.dataset.appShortcutRecording === "1"
    || ownsInput(document.activeElement);
}

function ownsHorizontalScroll(event: WheelEvent): boolean {
  for (const node of event.composedPath()) {
    if (!(node instanceof Element)) continue;
    if (ownsInput(node) || node.matches(
      "[data-joko-trackpad], [data-joko-extension-surface], [data-swipe-nav-ignore], [role=slider], [role=dialog], [role=alertdialog], [aria-modal=true]"
    )) return true;
    if (node.scrollWidth > node.clientWidth + 1 && (node === document.documentElement || node === document.body
      || ["auto", "scroll", "overlay"].includes(getComputedStyle(node).overflowX))) return true;
  }
  return false;
}

/** Only explicit main-window AppKit phases can arm and finish a gesture. Wheel events stay passive. */
function bindSessionSwipe(bridge: NonNullable<JokoDesktopApi["sessionSwipe"]>, visit: (direction: Direction) => boolean): () => void {
  let active = true;
  let swipe: { url: string; start: number; samples: number; dx: number; dy: number; direction?: Direction } | undefined;
  const cancel = () => { swipe = undefined; };
  const wheel = (event: WheelEvent) => {
    if (!swipe) return;
    if (event.defaultPrevented || event.deltaMode !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey
      || event.buttons !== 0 || !Number.isFinite(event.deltaX) || !Number.isFinite(event.deltaY)
      || inputBlocked() || ownsHorizontalScroll(event)) return cancel();
    if (event.deltaX === 0 && event.deltaY === 0) return;
    if (!swipe.samples) swipe.start = performance.now();
    swipe.samples++;
    swipe.dx += event.deltaX;
    swipe.dy += Math.abs(event.deltaY);
    if (Math.max(Math.abs(swipe.dx), swipe.dy) < 8) return;
    if (Math.abs(swipe.dx) < swipe.dy * 1.4) return cancel();
    const direction = swipe.dx < 0 ? -1 : 1;
    if (swipe.direction !== undefined && swipe.direction !== direction) return cancel();
    swipe.direction = direction;
  };
  const unsubscribe = bridge.onPhase(phase => {
    if (!active) return;
    const prior = swipe;
    cancel();
    if (phase === "cancel" || inputBlocked()) return;
    if (phase === "begin") {
      swipe = { url: window.location.href, start: 0, samples: 0, dx: 0, dy: 0 };
    } else if (phase === "end" && prior?.direction !== undefined && prior.url === window.location.href
      && prior.samples >= 4 && Math.abs(prior.dx) >= 96 && performance.now() - prior.start >= 48) {
      visit(prior.direction);
    }
  });
  const interrupts = ["blur", "mousedown", "keydown", "copy", "cut", "paste", "compositionstart", "hashchange", "resize"] as const;
  for (const event of interrupts) window.addEventListener(event, cancel, true);
  document.addEventListener("visibilitychange", cancel);
  window.addEventListener("wheel", wheel, { passive: true });
  return () => {
    active = false;
    cancel();
    unsubscribe();
    for (const event of interrupts) window.removeEventListener(event, cancel, true);
    document.removeEventListener("visibilitychange", cancel);
    window.removeEventListener("wheel", wheel);
  };
}

/** Some mice deliver the same press as an Electron command, DOM button and browser key. */
export function useSessionHistoryInput(owner: string | undefined, navigate: (direction: Direction) => boolean): void {
  const visit = useRef(navigate);
  useLayoutEffect(() => { visit.current = navigate; });
  const desktop = window.jokoDesktop;
  const swipe = desktop?.platform === "darwin" && desktop.capabilities?.includes("navigation.sessionSwipe")
    ? desktop.sessionSwipe : undefined;
  useLayoutEffect(() => {
    if (owner === undefined || swipe === undefined) return;
    return bindSessionSwipe(swipe, direction => visit.current(direction));
  }, [owner, swipe]);
  const bridge = (desktop?.platform === "win32" || desktop?.platform === "linux")
    && desktop.capabilities?.includes("navigation.sessionHistory") ? desktop.sessionHistory : undefined;
  useLayoutEffect(() => {
    if (owner === undefined || bridge === undefined) return;
    let active = true;
    let pressed: Direction | undefined;
    let recent: { direction: Direction; at: number; sources: Set<Source> }[] = [];
    const blocked = () => !active || inputBlocked();
    const cancel = () => { pressed = undefined; };
    const trigger = (direction: Direction, source: Source) => {
      if (blocked()) { cancel(); return; }
      const at = performance.now();
      // An echo of an earlier click can arrive during the next press, even
      // after a change of direction. It must not consume that new release.
      recent = recent.filter(item => at - item.at < SIDE_BUTTON_DEDUP_MS);
      const echo = recent.find(item => item.direction === direction && !item.sources.has(source));
      if (echo) { echo.sources.add(source); return; }
      const sources = new Set([source]);
      if (pressed === direction) {
        // The native command already performed this held button's visit.
        sources.add("mouse");
        cancel();
      }
      recent.push({ direction, at, sources });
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
    document.addEventListener("visibilitychange", cancel);
    window.addEventListener("keydown", key, true);
    window.addEventListener("mousedown", mouse, true);
    window.addEventListener("mouseup", mouse, true);
    window.addEventListener("auxclick", mouse, true);
    return () => {
      active = false;
      unsubscribe();
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", cancel);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("mousedown", mouse, true);
      window.removeEventListener("mouseup", mouse, true);
      window.removeEventListener("auxclick", mouse, true);
    };
  }, [bridge, owner]);
}
