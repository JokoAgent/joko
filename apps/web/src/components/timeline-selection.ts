import type { ClipboardEvent } from "react";
import { RENDERED_SHARE_EXCLUDE_ATTRIBUTE } from "./rendered-share-dom.js";
import { copyFormulaLayout, covered, selectedBar, selectedFigure, selectedFormula, selectedImage } from "./timeline-selection-media.js";

const editing = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const excluded = [
  "[" + RENDERED_SHARE_EXCLUDE_ATTRIBUTE + "]", "[data-timeline-search-only]", ".sr-only", ".timeline-code-block__toolbar",
  ".rich-answer__video-site > button", ".timeline-link-feedback", ".streaming-cursor", ".katex-mathml", "[hidden]", "script", "style", "iframe", "video", "audio",
  "textarea", "select", "[contenteditable]:not([contenteditable=false])"
].join(",");
const semantic = new Set("p strong b em i u s del sub sup mark code pre kbd h1 h2 h3 h4 h5 h6 blockquote ol ul li table thead tbody tfoot tr th td hr br".split(" "));

function elementOf(node: Node): Element | null {
  return node.nodeType === 1 ? node as Element : node.parentElement;
}

function externalLink(element: Element): string | undefined {
  const href = element.getAttribute("href");
  if (!href || element.matches(".timeline-reference-chip") || !URL.canParse(href)) return;
  const url = new URL(href);
  if (!url.username && !url.password && (url.protocol === "https:" || url.protocol === "http:")) return url.href;
}

function listOrdinal(list: Element, first: Element): number {
  const items = Array.from(list.children).filter(item => item.matches("li"));
  const direction = list.hasAttribute("reversed") ? -1 : 1;
  let index = list.hasAttribute("start") ? (list as HTMLOListElement).start : direction < 0 ? items.length : 1;
  for (const item of items) {
    if (item.hasAttribute("value")) index = (item as HTMLLIElement).value;
    if (item === first) break;
    index += direction;
  }
  return index;
}

// Build a new, inert document. Keep selected formatting, never the application's
// handlers, internal routes, resource attributes or the surrounding color theme.
function portableElement(doc: Document, source: Element, style: CSSStyleDeclaration, block: boolean): HTMLElement {
  const name = source.localName;
  const href = name === "a" ? externalLink(source) : undefined;
  const result = doc.createElement(href ? "a" : semantic.has(name) ? name : block ? "div" : "span");
  if (href) result.setAttribute("href", href);
  if (name === "li" && source.hasAttribute("value")) (result as HTMLLIElement).value = (source as HTMLLIElement).value;
  if (name === "ol" && source.hasAttribute("reversed")) (result as HTMLOListElement).reversed = true;
  if (name === "th" || name === "td") {
    const cell = source as HTMLTableCellElement;
    if (cell.colSpan > 1) (result as HTMLTableCellElement).colSpan = cell.colSpan;
    if (cell.rowSpan !== 1) (result as HTMLTableCellElement).rowSpan = cell.rowSpan;
  }
  if (/^(pre|pre-wrap|pre-line|break-spaces)$/u.test(style.whiteSpace)) result.style.whiteSpace = style.whiteSpace;
  if (style.textDecorationLine === "line-through" || style.textDecorationLine === "underline") {
    result.style.textDecorationLine = style.textDecorationLine;
  }
  return result;
}

/** One walk keeps native cross-message quotes and both clipboard formats on
 * the same visible range without changing the original selection or focus. */
export function selectedMessageText(body: Element, range: Range, output?: HTMLElement): string {
  const view = body.ownerDocument.defaultView;
  if (!view) return "";
  let result = "";
  let breaks = 0;
  let gap = false;
  const append = (value: string, parent?: HTMLElement): void => {
    if (!value) return;
    if (result && breaks) {
      const have = (result.endsWith("\n\n") ? 2 : result.endsWith("\n") ? 1 : 0)
        + (value.startsWith("\n\n") ? 2 : value.startsWith("\n") ? 1 : 0);
      result += "\n".repeat(Math.max(0, breaks - have));
    } else if (gap && result && !/\s$/u.test(result) && !/^\s/u.test(value)) {
      result += " ";
      parent?.append(" ");
    }
    gap = false;
    breaks = 0;
    result += value;
    parent?.append(value);
  };
  const walk = (element: Element, selectable: boolean, parent?: HTMLElement, inRow = false): void => {
    if (element.matches(excluded)) return;
    const style = view.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse"
      || style.contentVisibility === "hidden" || style.opacity === "0") return;
    const doc = parent?.ownerDocument;
    if (element.matches("li.task-list-item > input[type=checkbox]:disabled")) {
      append((element as HTMLInputElement).checked ? "☑" : "☐", parent);
      return;
    }
    if (element.matches("input")) return;
    if (element.matches(".rich-answer-chart .rich-answer-track")) {
      if (parent && covered(range, element)) selectedBar(element as HTMLElement, parent);
      return;
    }
    if (element.matches("img")) {
      if (parent) selectedImage(element as HTMLImageElement, parent);
      return;
    }
    if (element.matches("svg")) {
      append(selectedFigure(element as SVGSVGElement, range, parent));
      return;
    }
    if (element.matches(".katex") && parent) {
      const formula = selectedFormula(element, range, parent);
      if (formula !== undefined) { append(formula); return; }
    }
    // The label of a workspace reference is text, even when the chip is a
    // click target. Do not copy its icon, actions or its internal destination.
    const reference = element.matches(".timeline-reference-chip, .timeline-workspace-image");
    if (element.matches("button") && !reference && !element.querySelector("img")) return;
    const canSelect = reference || style.userSelect === "text" || style.userSelect === "all" || (selectable && style.userSelect !== "none");
    const grid = style.display === "grid" || style.display === "inline-grid";
    const row = grid || ((style.display === "flex" || style.display === "inline-flex") && !style.flexDirection.startsWith("column"));
    const spaced = grid || (row && (Number.parseFloat(style.columnGap || style.gap.split(" ").at(-1) || "0") > 0
      || style.justifyContent.startsWith("space-")));
    const block = element.tagName === "P" ? 2 : !inRow && /^(block|grid|flex|table|table-row|list-item)$/u.test(style.display) ? 1 : 0;
    const target = doc && portableElement(doc, element, style, block > 0);
    if (target && element.closest(".katex-html")) copyFormulaLayout(element, target, style);
    if (element.tagName === "BR") {
      if (canSelect) { append("\n"); if (target) parent?.append(target); }
      return;
    }
    breaks = Math.max(breaks, block);
    const summary = element.matches("details:not([open])") ? element.querySelector(":scope > summary") : undefined;
    let hasCell = false;
    const before = result.length;
    for (const child of element.childNodes) {
      if ((summary !== undefined && child !== summary) || !range.intersectsNode(child)) continue;
      if (spaced && result.length > before) gap = true;
      if (child.nodeType === 3 && canSelect) {
        const text = child.textContent ?? "";
        if (/^(table|table-row|table-row-group|table-header-group|table-footer-group)$/u.test(style.display) && !text.trim()) continue;
        append(text.slice(child === range.startContainer ? range.startOffset : 0,
          child === range.endContainer ? range.endOffset : text.length), target);
      } else if (child instanceof view.Element) {
        if (style.display === "table-row" && child.matches("td, th")) {
          if (hasCell) append("\t");
          hasCell = true;
        }
        if (element.tagName === "OL" && child.tagName === "LI" && target && !target.hasAttribute("start")) {
          (target as HTMLOListElement).start = listOrdinal(element, child);
        }
        walk(child, canSelect, target, row);
      }
    }
    if (spaced && result.length > before) gap = false;
    breaks = Math.max(breaks, block);
    if (target && (target.hasChildNodes() || (canSelect && element.matches("li, th, td, hr")))) parent?.append(target);
  };
  walk(body, true, output);
  return result;
}

export function copyTimelineSelection(event: ClipboardEvent<HTMLElement>): void {
  if (event.defaultPrevented || !event.clipboardData) return;
  const root = event.currentTarget;
  const selection = root.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  const target = event.target as Node;
  if (![target, range.startContainer, range.endContainer].every(node => root.contains(node) && !elementOf(node)?.closest(editing))) return;
  if (!selection.toString().trim()) return;
  const output = root.ownerDocument.implementation.createHTMLDocument("").body;
  const text = selectedMessageText(root, range, output);
  event.clipboardData.setData("text/plain", text);
  event.clipboardData.setData("text/html", output.innerHTML);
  event.preventDefault();
}
