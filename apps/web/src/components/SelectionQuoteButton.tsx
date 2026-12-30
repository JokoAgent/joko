import { MessageSquarePlus } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type JSX, type ReactNode, type RefObject } from "react";
import { EXTENSION_SELECTED_TEXT_LIMIT, isExtensionSelectedText } from "@joko/contracts";
import { createPortal } from "react-dom";
import type { ComposerMessageSelectionQuoteDraft, ComposerSelectionQuoteDraft } from "../model.js";
import {
  boundedSelectionQuoteText,
  normalizeSelectionQuoteDrafts,
  selectionQuotePrefix,
  SELECTION_QUOTE_MAX_CHARS
} from "../selection-quote.js";
import { randomUuid } from "../web-crypto.js";
import "./selection-quote.css";

export const TIMELINE_SELECTION_QUOTE_MAX_CHARS = SELECTION_QUOTE_MAX_CHARS;

export type TimelineSelectionQuote = ComposerMessageSelectionQuoteDraft;

export interface SelectionQuoteFileMetadata {
  readonly startLine?: number;
  readonly endLine?: number;
}

export interface SelectionQuoteReadOptions {
  /** Canonical workspace-relative path. Its presence enables file mode. */
  readonly sourcePath?: string;
  /** File/editor hosts can return the exact source slice instead of DOM text. */
  readonly getQuoteText?: () => string | null;
  /** File/editor hosts can attach the closed 1-based source line range. */
  readonly getQuoteMetadata?: () => SelectionQuoteFileMetadata | null;
}

export interface SelectionAnchor {
  readonly quote: ComposerSelectionQuoteDraft;
  readonly pluginText?: string;
  readonly x: number;
  readonly y: number;
  readonly placement: "above" | "below";
}

export interface SelectedReply {
  readonly text: string;
  readonly document: Document;
  readonly dismiss: () => void;
}

interface RectBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

const BUTTON_GAP_PX = 8;
const BUTTON_HEIGHT_ESTIMATE_PX = 28;
const BUTTON_MIN_TOP_PX = 44;
const BUTTON_MIN_X_PX = 100;
const BUTTON_RIGHT_MARGIN_PX = 100;

export const boundedTimelineSelectionText = boundedSelectionQuoteText;

/**
 * Read the current selection from this component's own document and container.
 * Floating quotes can come from an assistant message or one rendered tool
 * output. The trusted Desktop context menu also admits user messages. File
 * mode uses the workspace host's own text and line information.
 */
export function readSelectionInStream(
  sessionId: string,
  container: HTMLElement | null,
  force = false,
  options: SelectionQuoteReadOptions = {}
): SelectionAnchor | undefined {
  if (container === null) return undefined;
  const ownerDocument = container.ownerDocument;
  const ownerWindow = ownerDocument.defaultView;
  if (ownerWindow === null) return undefined;
  const selection = ownerWindow.getSelection() ?? ownerDocument.getSelection();
  if (selection === null || selection.isCollapsed || selection.rangeCount === 0) return undefined;
  const range = selection.getRangeAt(0);
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) return undefined;

  const renderedFileText = options.sourcePath !== undefined
    && (isRenderedFileQuoteNode(range.startContainer) || isRenderedFileQuoteNode(range.endContainer));
  let rawText: string | null | undefined;
  if (renderedFileText) {
    rawText = selection.rangeCount === 1 ? selection.toString() : range.toString();
  } else {
    rawText = options.getQuoteText === undefined ? selection.toString() : safeQuoteText(options.getQuoteText);
  }
  if (typeof rawText !== "string") return undefined;
  const text = boundedTimelineSelectionText(rawText);
  if (text === undefined) return undefined;
  const floatingAnchor = getFloatingAnchor(selection, range, ownerWindow.innerHeight);
  if (floatingAnchor === undefined) return undefined;

  let quote: ComposerSelectionQuoteDraft | undefined;
  if (options.sourcePath !== undefined) {
    const metadata = renderedFileText ? undefined : safeQuoteMetadata(options.getQuoteMetadata);
    quote = normalizeSelectionQuoteDrafts([{
      id: randomUuid(),
      kind: "file",
      text,
      sessionId,
      sourcePath: options.sourcePath,
      ...(metadata ?? {})
    }])[0];
  } else {
    const toolStart = selectionNodeElement(range.startContainer)?.closest<HTMLElement>("[data-selection-quote-tool-output]");
    const toolEnd = selectionNodeElement(range.endContainer)?.closest<HTMLElement>("[data-selection-quote-tool-output]");
    if (toolStart || toolEnd) {
      if (selection.rangeCount !== 1 || toolStart !== toolEnd || !container.contains(toolStart ?? null)) return undefined;
      const toolOutputId = toolStart?.dataset.selectionQuoteToolOutput;
      quote = normalizeSelectionQuoteDrafts([{ id: randomUuid(), kind: "tool", text, sessionId, toolOutputId }])[0];
      return quote === undefined ? undefined : { quote, ...floatingAnchor };
    }
    const start = selectionSourceElement(range.startContainer);
    const end = selectionSourceElement(range.endContainer);
    if (start === null || end !== start) return undefined;
    const role = start.dataset.selectionQuoteRole;
    if (role !== "assistant" && (force !== true || role !== "user")) return undefined;
    const messageId = start.dataset.selectionQuoteMessageId;
    if (messageId === undefined || messageId === "") return undefined;
    quote = normalizeSelectionQuoteDrafts([{
      id: randomUuid(),
      kind: "message",
      text,
      sessionId,
      messageId,
      role,
      ...(start.dataset.selectionQuoteSourceEventId === undefined
        ? {}
        : { sourceEventId: start.dataset.selectionQuoteSourceEventId })
    }])[0];
    if (quote && !force && role === "assistant" && selection.rangeCount === 1 && !options.getQuoteText) {
      const body = selectionNodeElement(range.startContainer)?.closest("[data-extension-selection]");
      if (body && body === selectionNodeElement(range.endContainer)?.closest("[data-extension-selection]") && start.contains(body)) {
        let left = 0, right = rawText.length;
        while (left < right && (rawText[left] === "\n" || rawText[left] === "\r")) left++;
        while (left < right && (rawText[right - 1] === "\n" || rawText[right - 1] === "\r")) right--;
        const snippet = selectionQuotePrefix(rawText.slice(left, right), EXTENSION_SELECTED_TEXT_LIMIT);
        if (isExtensionSelectedText(snippet)) return { quote, ...floatingAnchor, pluginText: snippet };
      }
    }
  }
  return quote === undefined ? undefined : { quote, ...floatingAnchor };
}

export function SelectionQuoteButton({
  sessionId,
  containerRef,
  dismissOnCopy = false,
  sourcePath,
  getQuoteText,
  getQuoteMetadata,
  label,
  onCommit,
  onCommitMessageRange,
  renderSelectionActions,
  onAskSideChat,
  sideChatLabel
}: {
  readonly sessionId: string;
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly dismissOnCopy?: boolean;
  readonly sourcePath?: string;
  readonly getQuoteText?: () => string | null;
  readonly getQuoteMetadata?: () => SelectionQuoteFileMetadata | null;
  readonly label: string;
  readonly onCommit: (quote: ComposerSelectionQuoteDraft) => void;
  readonly onCommitMessageRange?: (quotes: readonly ComposerSelectionQuoteDraft[]) => void;
  readonly renderSelectionActions?: (acquire: () => SelectedReply | undefined) => ReactNode;
  readonly onAskSideChat?: (quote: ComposerSelectionQuoteDraft) => void;
  readonly sideChatLabel?: string;
}): JSX.Element | null {
  const [anchor, setAnchor] = useState<SelectionAnchor>();
  const visibleAnchor = anchor?.quote.sessionId === sessionId
    && (anchor.quote.kind === "file" ? anchor.quote.sourcePath === sourcePath : sourcePath === undefined) ? anchor : undefined;
  const anchorRef = useRef(visibleAnchor);
  anchorRef.current = visibleAnchor;

  // A selection belongs to the file/session that produced it. Never leave a
  // floating action live after a route or preview switch, even if the browser
  // keeps a stale native range around while CodeMirror is being replaced.
  useEffect(() => setAnchor(undefined), [sessionId, sourcePath]);

  const commit = useCallback((consume: (quote: ComposerSelectionQuoteDraft) => void, force = false): void => {
    const container = containerRef.current;
    const current = readSelectionInStream(sessionId, container, force, { sourcePath, getQuoteText, getQuoteMetadata });
    if (current !== undefined) {
      consume(current.quote);
      container?.ownerDocument.defaultView?.getSelection()?.removeAllRanges();
    }
    setAnchor(undefined);
  }, [containerRef, getQuoteMetadata, getQuoteText, sessionId, sourcePath]);

  // A timeline refresh can replace the recipient between mouseup and the next frame.
  const addFromMenu = useEffectEvent((container: HTMLElement, ownerWindow: Window) => {
    const selection = ownerWindow.getSelection();
    const quotes = onCommitMessageRange === undefined ? undefined : readOrdinaryMessageRange(sessionId, container, selection);
    if (quotes === undefined || onCommitMessageRange === undefined) {
      commit(onCommit, true);
      return;
    }
    onCommitMessageRange(quotes);
    selection?.removeAllRanges();
    setAnchor(undefined);
  });

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const ownerDocument = container.ownerDocument;
    const ownerWindow = ownerDocument.defaultView;
    if (ownerWindow === null) return;
    const options = { sourcePath, getQuoteText, getQuoteMetadata };
    const read = (): SelectionAnchor | undefined => readSelectionInStream(sessionId, container, false, options);
    let pointerSample: number | undefined;
    const cancelPointerSample = (): void => {
      if (pointerSample !== undefined) ownerWindow.cancelAnimationFrame(pointerSample);
      pointerSample = undefined;
    };
    const onMouseUp = (): void => {
      cancelPointerSample();
      pointerSample = ownerWindow.requestAnimationFrame(() => { pointerSample = undefined; setAnchor(read()); });
    };
    const dismiss = (): void => {
      cancelPointerSample();
      setAnchor(undefined);
    };
    const onSelectionChange = (): void => {
      if (ownerWindow.getSelection()?.isCollapsed !== false) dismiss();
      else if (anchorRef.current !== undefined) setAnchor(read());
    };
    const hide = (event: Event): void => {
      if (event.target === toolbar.current) return;
      // A sibling pane can finish restoring its scroll between mouseup and
      // the first measurement. It cannot move the selection in this pane.
      if (event.type === "resize" || !(event.target instanceof ownerWindow.Node)
        || container.contains(event.target) || event.target.contains(container)) cancelPointerSample();
      if (anchorRef.current !== undefined) setAnchor(undefined);
    };
    const suppliedContextAttribute = container.hasAttribute("data-selection-quote-context");
    const suppliedJokoContextAttribute = container.hasAttribute("data-joko-selection-quote-context");
    if (!suppliedContextAttribute) container.setAttribute("data-selection-quote-context", "");
    if (!suppliedJokoContextAttribute) container.setAttribute("data-joko-selection-quote-context", "");
    if (dismissOnCopy) container.addEventListener("copy", dismiss);
    ownerDocument.addEventListener("mouseup", onMouseUp);
    ownerDocument.addEventListener("selectionchange", onSelectionChange);
    ownerDocument.addEventListener("scroll", hide, true);
    ownerWindow.addEventListener("resize", hide);
    const nativeSelectionContextMenu = ownerWindow.jokoDesktop?.selectionContextMenu
      ?? ownerWindow.jokoInspectorDesktop?.selectionContextMenu;
    const unsubscribeContextMenu = nativeSelectionContextMenu?.onAddToChat(() => addFromMenu(container, ownerWindow));
    return () => {
      cancelPointerSample();
      if (dismissOnCopy) container.removeEventListener("copy", dismiss);
      ownerDocument.removeEventListener("mouseup", onMouseUp);
      ownerDocument.removeEventListener("selectionchange", onSelectionChange);
      ownerDocument.removeEventListener("scroll", hide, true);
      ownerWindow.removeEventListener("resize", hide);
      unsubscribeContextMenu?.();
      if (!suppliedContextAttribute) container.removeAttribute("data-selection-quote-context");
      if (!suppliedJokoContextAttribute) container.removeAttribute("data-joko-selection-quote-context");
    };
  }, [containerRef, dismissOnCopy, getQuoteMetadata, getQuoteText, sessionId, sourcePath]);

  const toolbar = useRef<HTMLDivElement>(null);
  const [toolbarWidth, setToolbarWidth] = useState(0);
  const activeSelection = visibleAnchor?.pluginText !== undefined;
  useLayoutEffect(() => {
    const node = toolbar.current;
    if (!node || !activeSelection) return;
    const measure = () => setToolbarWidth(node.getBoundingClientRect().width);
    measure();
    const Observer = node.ownerDocument.defaultView?.ResizeObserver;
    if (!Observer) return;
    const observer = new Observer(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [activeSelection]);
  const ownerDocument = containerRef.current?.ownerDocument;
  const ownerWindow = ownerDocument?.defaultView;
  if (visibleAnchor === undefined || ownerDocument === undefined || ownerWindow === null || ownerWindow === undefined) return null;
  const acquire = (): SelectedReply | undefined => {
    const current = readSelectionInStream(sessionId, containerRef.current);
    const selection = ownerWindow.getSelection();
    if (!selection || !current?.pluginText || current.pluginText !== visibleAnchor.pluginText
      || current.quote.kind !== "message" || visibleAnchor.quote.kind !== "message"
      || visibleAnchor.quote.messageId !== current.quote.messageId) return;
    const { anchorNode, focusNode, anchorOffset, focusOffset } = selection;
    return { text: current.pluginText, document: ownerDocument, dismiss: () => {
      const live = ownerWindow.getSelection();
      if (live && anchorNode === live.anchorNode && focusNode === live.focusNode && anchorOffset === live.anchorOffset
        && focusOffset === live.focusOffset && readSelectionInStream(sessionId, containerRef.current)?.pluginText === current.pluginText) {
        live.removeAllRanges();
        setAnchor(undefined);
      }
    } };
  };
  const margin = activeSelection ? Math.ceil(toolbarWidth / 2) + 8 : 0;
  return createPortal(
    <div ref={toolbar} className="selection-quote-actions"
      style={{
        left: `${clamp(visibleAnchor.x, Math.max(BUTTON_MIN_X_PX, margin), ownerWindow.innerWidth - Math.max(BUTTON_RIGHT_MARGIN_PX, margin))}px`,
        top: visibleAnchor.placement === "above"
          ? `${Math.max(visibleAnchor.y - BUTTON_GAP_PX, BUTTON_MIN_TOP_PX)}px`
          : `${Math.min(
            visibleAnchor.y + BUTTON_GAP_PX,
            Math.max(BUTTON_MIN_TOP_PX, ownerWindow.innerHeight - BUTTON_HEIGHT_ESTIMATE_PX - BUTTON_GAP_PX)
          )}px`,
        transform: visibleAnchor.placement === "above" ? "translate(-50%, -100%)" : "translate(-50%, 0)"
      }}
    >
      <button type="button" className="selection-quote-button" onMouseDown={(event) => event.preventDefault()} onClick={() => commit(onCommit)}>
        <MessageSquarePlus aria-hidden="true" /><span>{label}</span>
      </button>
      {onAskSideChat !== undefined && visibleAnchor.quote.kind !== "tool" && <button type="button" className="selection-quote-button"
        onMouseDown={(event) => event.preventDefault()} onClick={() => commit(quote => { if (quote.kind !== "tool") onAskSideChat(quote); })}>
        <MessageSquarePlus aria-hidden="true" /><span>{sideChatLabel}</span></button>}
      {activeSelection && renderSelectionActions?.(acquire)}
    </div>,
    ownerDocument.body
  );
}

// A native selection spanning several messages must keep each source event.
// Range.toString() concatenates the raw text nodes, including hidden UI.
function selectedMessageText(body: Element, range: Range): string {
  const view = body.ownerDocument.defaultView;
  if (!view) return "";
  let result = "";
  let breaks = 0;
  let gap = false;
  const append = (value: string): void => {
    if (!value) return;
    if (result && breaks) {
      const have = (result.endsWith("\n\n") ? 2 : result.endsWith("\n") ? 1 : 0)
        + (value.startsWith("\n\n") ? 2 : value.startsWith("\n") ? 1 : 0);
      result += "\n".repeat(Math.max(0, breaks - have));
    } else if (gap && result && !/\s$/u.test(result) && !/^\s/u.test(value)) result += " ";
    gap = false;
    breaks = 0;
    result += value;
  };
  const walk = (element: Element, selectable: boolean, inRow = false): void => {
    if (element.matches("button, input, select, textarea, script, style, [hidden], .sr-only, .katex-mathml, .timeline-code-block__toolbar")) return;
    const style = view.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse"
      || style.contentVisibility === "hidden" || style.opacity === "0") return;
    const canSelect = style.userSelect === "text" || style.userSelect === "all" || (selectable && style.userSelect !== "none");
    if (element.tagName === "BR") { if (canSelect) append("\n"); return; }
    const grid = style.display === "grid" || style.display === "inline-grid";
    const row = grid || ((style.display === "flex" || style.display === "inline-flex") && !style.flexDirection.startsWith("column"));
    const spaced = grid || (row && (Number.parseFloat(style.columnGap || style.gap.split(" ").at(-1) || "0") > 0
      || style.justifyContent.startsWith("space-")));
    const block = element.tagName === "P" ? 2 : !inRow && /^(block|grid|flex|table|table-row|list-item)$/u.test(style.display) ? 1 : 0;
    breaks = Math.max(breaks, block);
    const summary = element.matches("details:not([open])") ? element.querySelector(":scope > summary") : undefined;
    let hasCell = false;
    const before = result.length;
    for (const child of element.childNodes) {
      if ((summary !== undefined && child !== summary) || !range.intersectsNode(child)) continue;
      if (spaced && result.length > before) gap = true;
      if (child.nodeType === 3 && canSelect) {
        const text = child.textContent ?? "";
        append(text.slice(child === range.startContainer ? range.startOffset : 0,
          child === range.endContainer ? range.endOffset : text.length));
      } else if (child instanceof view.Element) {
        if (style.display === "table-row" && child.matches("td, th")) {
          if (hasCell) append("\t");
          hasCell = true;
        }
        walk(child, canSelect, row);
      }
    }
    breaks = Math.max(breaks, block);
  };
  walk(body, true);
  return result;
}

function readOrdinaryMessageRange(
  sessionId: string,
  container: HTMLElement,
  selection: Selection | null
): readonly ComposerSelectionQuoteDraft[] | undefined {
  if (!container.isConnected || selection === null || selection.isCollapsed || selection.rangeCount !== 1) return undefined;
  const range = selection.getRangeAt(0);
  const start = selectionNodeElement(range.startContainer)?.closest("[data-selection-quote-body]");
  const end = selectionNodeElement(range.endContainer)?.closest("[data-selection-quote-body]");
  if (!start || !end || start === end || start.closest("[data-selection-quote-context]") !== container
    || end.closest("[data-selection-quote-context]") !== container) return undefined;
  const firstRow = start.closest<HTMLElement>(".timeline__row");
  const lastRow = end.closest<HTMLElement>(".timeline__row");
  if (!firstRow || !lastRow || firstRow === lastRow || firstRow.parentElement !== lastRow.parentElement) return undefined;
  const firstIndex = Number(firstRow.dataset.index), lastIndex = Number(lastRow.dataset.index);
  if (!Number.isSafeInteger(firstIndex) || !Number.isSafeInteger(lastIndex) || firstIndex >= lastIndex) return undefined;

  const quotes: ComposerMessageSelectionQuoteDraft[] = [];
  let remaining = SELECTION_QUOTE_MAX_CHARS;
  let clipped = false;
  let row: Element | null = firstRow;
  for (let index = firstIndex; index <= lastIndex; index += 1) {
    if (row === null || !row.matches(`.timeline__row[data-index="${index}"]:not([data-timeline-search-only])`)
      || (row === lastRow) !== (index === lastIndex)) return undefined;
    const message = row.querySelector<HTMLElement>(":scope > article[data-selection-quote-message-id]");
    const body = message?.querySelector("[data-selection-quote-body]");
    const messageId = message?.dataset.selectionQuoteMessageId;
    const sourceEventId = message?.dataset.selectionQuoteSourceEventId;
    const role = message?.dataset.selectionQuoteRole;
    if (!body || !messageId || !sourceEventId || (role !== "user" && role !== "assistant")
      || (index === firstIndex && body !== start) || (index === lastIndex && body !== end)
      || body.querySelector(".message-user__content.is-collapsed") !== null) return undefined;

    const part = container.ownerDocument.createRange();
    part.selectNodeContents(body);
    if (index === firstIndex) part.setStart(range.startContainer, range.startOffset);
    if (index === lastIndex) part.setEnd(range.endContainer, range.endOffset);
    const text = boundedSelectionQuoteText(selectedMessageText(body, part));
    if (text !== undefined) {
      const prefix = selectionQuotePrefix(text, remaining);
      if (prefix) quotes.push({ kind: "message", id: randomUuid(), sessionId, role, messageId, sourceEventId, text: prefix });
      clipped ||= text.length > remaining;
      remaining = Math.max(0, remaining - text.length);
    }
    row = row.nextElementSibling;
  }
  const final = quotes.at(-1);
  if (clipped && final !== undefined) quotes[quotes.length - 1] = { ...final, text: `${final.text}…` };
  const normalized = normalizeSelectionQuoteDrafts(quotes);
  return normalized.length > 0 && normalized.length === quotes.length ? normalized : undefined;
}

function isRenderedFileQuoteNode(node: Node): boolean {
  const element = node.nodeType === 1 ? node as Element : node.parentElement;
  return Boolean(element?.closest("[data-workspace-file-quote-rendered]"));
}

function selectionSourceElement(node: Node): HTMLElement | null {
  return selectionNodeElement(node)?.closest<HTMLElement>("[data-selection-quote-message-id]") ?? null;
}

function selectionNodeElement(node: Node): Element | null {
  return node.nodeType === 1 ? node as Element : node.parentElement;
}

function getFloatingAnchor(
  selection: Selection,
  range: Range,
  viewportHeight: number
): Pick<SelectionAnchor, "x" | "y" | "placement"> | undefined {
  const rects = [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
  if (rects.length === 0) return undefined;
  const bounds = rectBounds(rects);
  if (bounds === undefined) return undefined;
  const direction = selectionDirection(selection);
  const edgeRect = direction === "forward" ? rects.at(-1) : rects[0];
  if (edgeRect === undefined) return undefined;
  const canPlaceAbove = edgeRect.top - BUTTON_GAP_PX - BUTTON_HEIGHT_ESTIMATE_PX >= BUTTON_MIN_TOP_PX;
  const canPlaceBelow = edgeRect.bottom + BUTTON_GAP_PX + BUTTON_HEIGHT_ESTIMATE_PX <= viewportHeight;
  const placement = edgeRect.top + edgeRect.height / 2 > bounds.top + bounds.height / 2 && canPlaceBelow
    ? "below" as const
    : canPlaceAbove ? "above" as const : "below" as const;
  return {
    x: direction === "forward" ? edgeRect.right : edgeRect.left,
    y: placement === "above" ? edgeRect.top : edgeRect.bottom,
    placement
  };
}

function selectionDirection(selection: Selection): "forward" | "backward" {
  if (selection.anchorNode === null || selection.focusNode === null) return "forward";
  if (selection.anchorNode === selection.focusNode) {
    return selection.focusOffset >= selection.anchorOffset ? "forward" : "backward";
  }
  const position = selection.anchorNode.compareDocumentPosition(selection.focusNode);
  if ((position & 4) !== 0) return "forward"; // Node.DOCUMENT_POSITION_FOLLOWING, cross-realm safe.
  if ((position & 2) !== 0) return "backward"; // Node.DOCUMENT_POSITION_PRECEDING.
  return "forward";
}

function rectBounds(rects: readonly DOMRect[]): RectBounds | undefined {
  let left = Number.POSITIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const rect of rects) {
    if (rect.width <= 0 || rect.height <= 0) continue;
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  }
  if (![left, top, right, bottom].every(Number.isFinite)) return undefined;
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

function safeQuoteText(getQuoteText: SelectionQuoteReadOptions["getQuoteText"]): string | null | undefined {
  try {
    return getQuoteText?.();
  } catch {
    return undefined;
  }
}

function safeQuoteMetadata(getQuoteMetadata: SelectionQuoteReadOptions["getQuoteMetadata"]): SelectionQuoteFileMetadata | null | undefined {
  try {
    return getQuoteMetadata?.();
  } catch {
    return undefined;
  }
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum);
}
