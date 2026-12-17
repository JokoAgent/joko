import { readVimMode } from "./vim-preferences.js";

const alphabet = "sadfjklewcmpgh";
const controls = [
  "a[href]", "button", "summary", "input:not([type=hidden])", "textarea", "select", "[contenteditable=true]",
  ...["button", "link", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "checkbox", "radio", "switch", "treeitem", "combobox"]
    .map(role => `[role=${role}]`)
].join(",");
const dialogSelector = "[role=dialog], [role=alertdialog], dialog[open]";
const editing = "input, textarea, select, [role=textbox], [role=combobox], [contenteditable=true], [contenteditable=plaintext-only]";
const keyboardOwned = ".xterm, .cm-editor, [data-vim-ignore], [role=slider], [role=spinbutton]";

export interface VimHint {
  readonly element: HTMLElement;
  readonly label: string;
  readonly x: number;
  readonly y: number;
}

export function vimHintLabels(count: number): readonly string[] {
  if (count < 1) return [];
  const pool = Array.from(alphabet);
  while (pool.length < count) {
    const length = pool[0]!.length;
    const index = pool.findLastIndex(label => label.length === length);
    const [prefix] = pool.splice(index, 1);
    pool.push(...Array.from(alphabet, letter => prefix + letter));
  }
  return pool.slice(0, count);
}

export function vimNavigationAction(event: KeyboardEvent): "hints" | "help" | "up" | "down" | "half-up" | "half-down" | "sidebar-up" | "sidebar-down" | undefined {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.metaKey
    || typeof document === "undefined" || document.body.dataset.appShortcutRecording === "1") return undefined;
  const target = event.target instanceof Element ? event.target : document.activeElement;
  const focus = document.activeElement;
  if (target?.closest(keyboardOwned) || focus?.closest(keyboardOwned)) return undefined;
  const composer = target?.closest('[data-vim-mode="normal"]');
  if (!composer && (target?.closest(editing) || focus?.closest(editing))) return undefined;
  const key = event.key.toLowerCase();
  if (event.altKey && !event.ctrlKey && !event.shiftKey && (event.code === "KeyJ" || event.code === "KeyK" || key === "j" || key === "k")) {
    return event.code === "KeyJ" || key === "j" ? "sidebar-down" : "sidebar-up";
  }
  if (event.ctrlKey && !event.altKey && !event.shiftKey && (event.key === "d" || event.key === "u")) {
    return event.key === "d" ? "half-down" : "half-up";
  }
  if (event.altKey || event.ctrlKey) return undefined;
  if (!event.repeat && event.key === "?") return "help";
  if (!event.repeat && !event.shiftKey && event.key === "f") return "hints";
  if (!composer && !event.shiftKey && (event.key === "j" || event.key === "k")) return event.key === "j" ? "down" : "up";
  return undefined;
}

export function vimOwnsShortcut(event: KeyboardEvent): boolean {
  if (!readVimMode() || typeof document === "undefined" || document.body.dataset.vimPageActive !== "1") return false;
  const normalEditor = event.target instanceof Element && event.target.closest('[data-vim-mode="normal"]');
  if (normalEditor && event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && event.key === "r"
    && !event.isComposing && event.keyCode !== 229) return true;
  const hintInput = document.body.dataset.vimHintsActive === "1" && !event.ctrlKey && !event.metaKey && !event.altKey
    && (event.key === "Escape" || event.key === "Backspace" || /^[a-z]$/iu.test(event.key));
  return hintInput || vimNavigationAction(event) !== undefined;
}

function visibleRect(element: HTMLElement): DOMRect | undefined {
  if (element.closest('[inert], [hidden], [aria-hidden=true]')) return undefined;
  const rect = element.getBoundingClientRect();
  const view = element.ownerDocument.defaultView;
  if (!view || rect.width < 2 || rect.height < 2 || rect.bottom <= 0 || rect.top >= view.innerHeight
    || rect.right <= 0 || rect.left >= view.innerWidth) return undefined;
  const style = view.getComputedStyle(element);
  return style.visibility === "hidden" || style.visibility === "collapse" || style.display === "none"
    || style.pointerEvents === "none" || Number.parseFloat(style.opacity) <= 0.01 ? undefined : rect;
}

function foregroundDialog(document: Document): HTMLElement | undefined {
  return Array.from(document.querySelectorAll<HTMLElement>(dialogSelector)).findLast(dialog => {
    const rect = visibleRect(dialog);
    return rect && directlyReachable(dialog, rect);
  });
}

function directlyReachable(element: HTMLElement, rect: DOMRect): boolean {
  if (element.matches(":disabled, [aria-disabled=true]") || element.closest(keyboardOwned)) return false;
  const { ownerDocument } = element;
  const view = ownerDocument.defaultView!;
  const x = (Math.max(0, rect.left) + Math.min(view.innerWidth, rect.right)) / 2;
  const y = (Math.max(0, rect.top) + Math.min(view.innerHeight, rect.bottom)) / 2;
  const hit = ownerDocument.elementFromPoint?.(x, y);
  return hit === undefined || hit !== null && element.contains(hit);
}

export function collectVimHints(document: Document): readonly VimHint[] {
  const root = foregroundDialog(document) ?? document;
  const targets = Array.from(root.querySelectorAll<HTMLElement>(controls)).flatMap(element => {
    const rect = visibleRect(element);
    return rect && directlyReachable(element, rect) ? [{ element, x: Math.max(0, rect.left), y: Math.max(0, rect.top) }] : [];
  });
  const labels = vimHintLabels(targets.length);
  return targets.map((target, index) => ({ ...target, label: labels[index]! }));
}

export function activateVimHint(element: HTMLElement): void {
  const dialog = foregroundDialog(element.ownerDocument);
  if (!element.isConnected || dialog && !dialog.contains(element)) return;
  const rect = visibleRect(element);
  if (!rect || !directlyReachable(element, rect)) return;
  if (element.matches(editing) && !element.matches("input[type=button], input[type=submit], input[type=checkbox], input[type=radio]")) {
    element.focus();
    return;
  }
  element.click();
}

export function scrollVimPage(action: "up" | "down" | "half-up" | "half-down" | "sidebar-up" | "sidebar-down", target: EventTarget | null): boolean {
  const sidebar = action.startsWith("sidebar");
  const pane = sidebar ? document.querySelector<HTMLElement>(".sidebar__sessions") : foregroundDialog(document)
    ?? (target instanceof Element ? target.closest<HTMLElement>(".timeline, .workspace-files-route__document, #main-content") : undefined)
    ?? document.querySelector<HTMLElement>("#main-content, main");
  if (!pane) return false;
  const scrollable = (element: HTMLElement) => visibleRect(element) && element.scrollHeight > element.clientHeight + 1
    && /(auto|scroll|overlay)/u.test(getComputedStyle(element).overflowY);
  const scroller = scrollable(pane) ? pane : Array.from(pane.querySelectorAll<HTMLElement>(
    ".timeline, .workspace-files-route__document, .modal__body, .settings-page, div, section"
  )).find(scrollable);
  if (!scroller) return false;
  const pixels = action.startsWith("half") ? scroller.clientHeight / 2 : 72;
  scroller.scrollBy({ top: action.endsWith("up") ? -pixels : pixels, behavior: "auto" });
  return true;
}
