import { useEffect, useState, type RefObject } from "react";
import { clipGroupSelection, groupQuoteCopy, parseGroupQuotes, type GroupQuote } from "@joko/contracts";
import { StreamingMarkdown } from "./Timeline.js";
import type { Translator } from "./types.js";
import { Button } from "./ui.js";

export function CopyGroupMessage({ text, locale }: { text: string; locale: string }) {
  const [receipt, setReceipt] = useState<{ text: string; copied: boolean }>();
  const labels = groupQuoteCopy(locale);
  if (!text.trim()) return null;
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setReceipt({ text, copied: true }); }
    catch { setReceipt({ text, copied: false }); }
  };
  return <span data-rendered-share-exclude=""><Button type="button" tone="ghost" onClick={() => { void copy(); }}>{labels.copy}</Button>
    {receipt?.text === text && <small role="status">{receipt.copied ? labels.copied : labels.copyFailed}</small>}</span>;
}

function rangeText(range: Range) {
  const part = range.cloneContents();
  for (const element of part.querySelectorAll("button, [aria-hidden=true], [data-rendered-share-exclude]")) element.remove();
  for (const element of part.querySelectorAll("br, p, pre, li, tr, h1, h2, h3, h4, h5, h6")) element.after("\n");
  return clipGroupSelection(part.textContent ?? "");
}

/** A drag across messages contributes one slice for each visible speaker, never the intervening controls. */
function readSelection(timeline: HTMLElement): GroupQuote[] {
  const selected = timeline.ownerDocument.getSelection();
  if (!selected?.rangeCount || selected.isCollapsed || !timeline.contains(selected.anchorNode) || !timeline.contains(selected.focusNode)) return [];
  const range = selected.getRangeAt(0);
  const quotes: GroupQuote[] = [];
  for (const body of timeline.querySelectorAll<HTMLElement>("[data-group-quote-author]")) {
    if (!range.intersectsNode(body)) continue;
    const excerpt = timeline.ownerDocument.createRange();
    excerpt.selectNodeContents(body);
    if (body.contains(range.startContainer)) excerpt.setStart(range.startContainer, range.startOffset);
    if (body.contains(range.endContainer)) excerpt.setEnd(range.endContainer, range.endOffset);
    const text = rangeText(excerpt);
    if (text.trim()) quotes.push({ author: body.dataset.groupQuoteAuthor ?? "", text });
  }
  return quotes;
}

export function GroupQuotes({ quotes, remove, disabled, locale }: {
  quotes: readonly GroupQuote[]; remove?: (index: number) => void; disabled?: boolean; locale?: string;
}) {
  if (!quotes.length) return null;
  return <section className="group-excerpts">{quotes.map(({ author, text }, index) =>
    <div key={JSON.stringify([author, text, index])}>
      <details>
        <summary><strong>{author}</strong> {text}</summary>
        <blockquote>{text}</blockquote>
      </details>
      {remove && <button type="button" className="button" disabled={disabled} onClick={() => remove(index)}
        aria-label={groupQuoteCopy(locale ?? "en").remove + " · " + author}>×</button>}
    </div>)}</section>;
}

export function GroupDraftQuotes({ timeline, quotes, locale, disabled, onChange, focus }: {
  timeline: RefObject<HTMLElement | null>; quotes: readonly GroupQuote[]; locale: string; disabled: boolean;
  onChange(next: readonly GroupQuote[]): void; focus(): void;
}) {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    const doc = timeline.current?.ownerDocument ?? document;
    const update = () => {
      const selection = doc.getSelection();
      setAvailable(!!selection?.rangeCount && !selection.isCollapsed && !!timeline.current?.contains(selection.anchorNode)
        && timeline.current.contains(selection.focusNode) && readSelection(timeline.current).length > 0);
    };
    doc.addEventListener("selectionchange", update);
    return () => doc.removeEventListener("selectionchange", update);
  }, [timeline]);
  return <>
    {available && !disabled && <button className="button group-quote-selection" type="button"
      onMouseDown={event => event.preventDefault()} onClick={() => {
        if (!timeline.current) return;
        const added = readSelection(timeline.current);
        if (!added.length) return;
        onChange([...quotes, ...added]);
        timeline.current.ownerDocument.getSelection()?.removeAllRanges();
        setAvailable(false);
        focus();
      }}>{groupQuoteCopy(locale).add}</button>}
    <GroupQuotes quotes={quotes} locale={locale} disabled={disabled} remove={index => onChange(quotes.filter((_, i) => i !== index))} />
  </>;
}

export function NetworkMessageText({ text, author, human, t }: {
  text: string; author: string; human: boolean; t: Translator;
}) {
  const content = human ? parseGroupQuotes(text) : { quotes: [], body: text };
  return <>
    <GroupQuotes quotes={content.quotes} />
    {content.body && <div data-group-quote-author={author}>
      <StreamingMarkdown text={content.body} streaming={false} preserveGroupLines={human} t={t} />
    </div>}
  </>;
}
