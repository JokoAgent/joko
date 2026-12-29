import { mobileFileTextLineCharacters, normalizeMobileFileText } from "./mobile-file-text-source";

export const inlineMobileTextBytes = 1_048_576;

// A verified Mermaid file must switch to the chunked renderer before the inline parser limit.
export function mobileTextInlineLimit(fileName?: string) {
  return fileName && /\.(?:mmd|mermaid)$/iu.test(fileName) ? 100_000 : inlineMobileTextBytes;
}

const stride = 65_536;
const lookahead = 2_048;
const maxHits = 200;

export interface MobileTextPage {
  readonly text: string;
  readonly firstLine: number;
  readonly continued: boolean;
  readonly last: boolean;
}

export interface MobileTextMatch {
  readonly page: number;
  readonly row: number;
  /** UTF-16 offset in the displayed row, independent of the preceding pages. */
  readonly offset: number;
}

export interface MobileTextPages {
  readonly byteSize: bigint;
  readonly count: number;
  read(page: number): MobileTextPage;
  locate(line: number, column?: number): MobileTextMatch | undefined;
}

function endOfPage(bytes: Uint8Array, nominal: number) {
  if (nominal + lookahead >= bytes.length) return bytes.length;
  for (let i = nominal; i < nominal + lookahead; i++) if (bytes[i] === 10) return i + 1;
  let end = nominal;
  // A hard break can be in the middle of a four-byte scalar or a CRLF.
  while (end < nominal + 3 && (bytes[end]! & 0xc0) === 0x80) end++;
  return bytes[end - 1] === 13 && bytes[end] === 10 ? end + 1 : end;
}

export function mobileTextPageRows(page: MobileTextPage) {
  const normalizedText = normalizeMobileFileText(page.text);
  const lines: string[] = [], numbers: (number | null)[] = [];
  let line = page.firstLine;
  const rows = normalizedText.split("\n");
  if (!page.last && rows.at(-1) === "") rows.pop();
  for (const raw of rows) {
    let start = 0;
    do {
      let end = Math.min(start + mobileFileTextLineCharacters, raw.length);
      const last = raw.charCodeAt(end - 1);
      if (end < raw.length && last >= 0xd800 && last <= 0xdbff) end--;
      lines.push(raw.slice(start, end));
      numbers.push(start || (page.continued && line === page.firstLine) ? null : line);
      start = end;
    } while (start < raw.length);
    line++;
  }
  return { normalizedText, lines, numbers, firstLine: page.firstLine, shortenedLines: false };
}

function yieldToPreview() {
  return new Promise<void>(resolve => setTimeout(resolve, 0));
}

/** The caller verifies the exact Blob first. Keep immutable page strings, not a row array for the whole file. */
export async function mobileTextDocument(bytes: Uint8Array, signal: AbortSignal, fileName?: string): Promise<{
  readonly text: string; readonly totalLines: number; readonly pages?: MobileTextPages; readonly endByte: bigint; readonly truncated: boolean;
}> {
  signal.throwIfAborted();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const readText = (part: Uint8Array) => {
    const text = decoder.decode(part);
    if (text.includes("\0")) throw new Error("The text file contains binary data.");
    return text;
  };
  if (bytes.length <= mobileTextInlineLimit(fileName)) {
    const text = readText(bytes);
    return { text, totalLines: text === "" ? 0 : text.split(/\r\n?|\n/u).length, endByte: BigInt(bytes.length), truncated: false };
  }
  const chunks: MobileTextPage[] = [];
  let line = 1, start = 0, continued = false;
  while (start < bytes.length) {
    const end = endOfPage(bytes, (chunks.length + 1) * stride);
    const text = readText(bytes.subarray(start, end));
    chunks.push({ text, firstLine: line, continued, last: end === bytes.length });
    for (let i = start; i < end; i++) {
      if (bytes[i] === 10 || bytes[i] === 13 && bytes[i + 1] !== 10) line++;
    }
    start = end;
    continued = !/[\r\n]$/u.test(text);
    if (chunks.length % 8 === 0) { await yieldToPreview(); signal.throwIfAborted(); }
  }
  const pages: MobileTextPages = {
    byteSize: BigInt(bytes.length), count: chunks.length,
    read(page) {
      if (!Number.isSafeInteger(page) || !chunks[page]) throw new RangeError("Invalid text page.");
      return chunks[page]!;
    },
    locate(target, column = 1) {
      if (!Number.isSafeInteger(target) || target < 1 || target > line) return;
      let remaining = Math.max(0, column - 1);
      for (let page = 0; page < chunks.length; page++) {
        const next = chunks[page + 1];
        if (next && (next.firstLine < target || next.firstLine === target && !next.continued)) continue;
        const { lines, numbers } = mobileTextPageRows(chunks[page]!);
        let current = chunks[page]!.firstLine;
        for (let row = 0; row < lines.length; row++) {
          current = numbers[row] ?? current;
          if (current !== target) continue;
          if (remaining < lines[row]!.length || (numbers[row + 1] !== null &&
            !(row === lines.length - 1 && next?.continued))) return { page, row, offset: Math.min(remaining, lines[row]!.length) };
          remaining -= lines[row]!.length;
        }
      }
      return;
    }
  };
  // Preserve the complete inline source for existing bounded HTML and diagram readers.
  const text = bytes.length <= 2_097_152 ? chunks.map(chunk => chunk.text).join("") : chunks[0]!.text;
  const truncated = bytes.length > 2_097_152;
  return { text, totalLines: line, pages, truncated, endByte: BigInt(truncated ? endOfPage(bytes, stride) : bytes.length) };
}

const lower = (text: string) => text.toLocaleLowerCase();

// Map a match back through case expansions (e.g. İ → i + combining dot).
// Measuring complete prefixes also accounts for a dot absorbed by a prior I.
export function mobileTextMatchOffset(text: string, folded: string, index: number) {
  if (text.length === folded.length || index <= 0) return index;
  let low = 0, high = text.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (lower(text.slice(0, mid + 1)).length > index) high = mid;
    else low = mid + 1;
  }
  return low;
}

// Keep only the context that can change the case of the next row. A final
// sigma depends on the surrounding cased letters, even across combining marks.
// In Turkic and Lithuanian locales a following accent can also change I/J.
function rowFolder(needle: string, pages: MobileTextPages, signal: AbortSignal) {
  const sigma = /[σς]/u.test(needle);
  const turkic = lower("I") === "ı";
  const lithuanian = lower("J\u0301") === "j\u0307\u0301";
  let before = "";
  function following(letter: string, tail: string) {
    if (letter === "Σ") {
      if (lower("AΣ" + tail)[1] === "σ") return "A";
      return lower("AΣ" + tail + "A")[1] === "ς" ? "" : undefined;
    }
    if (turkic) {
      if (lower("I" + tail)[0] === "i") return "\u0307";
      return lower("I" + tail + "\u0307")[0] === "ı" ? "" : undefined;
    }
    const addsDot = (text: string) => lower("J" + text).length > lower(text).length + 1;
    if (addsDot(tail)) return "\u0301";
    return addsDot(tail + "\u0301") ? undefined : "";
  }
  return (text: string, current: MobileTextPage, page: number, end: number) => {
    if (text.endsWith("\n") && !before) return lower(text);
    if (!sigma && !turkic && !lithuanian) return lower(text);
    const source = before + text;
    const last = Math.max(sigma ? source.lastIndexOf("Σ") : -1,
      turkic || lithuanian ? source.lastIndexOf("I") : -1,
      lithuanian ? Math.max(source.lastIndexOf("J"), source.lastIndexOf("Į")) : -1);
    let after: string | undefined = "";
    if (last >= 0) {
      const letter = source[last]!;
      after = following(letter, source.slice(last + 1));
      if (after === undefined) after = following(letter, current.text.slice(end));
      for (let next = page + 1; after === undefined && next < pages.count; next++) {
        const tail = pages.read(next).text;
        signal.throwIfAborted();
        after = following(letter, tail);
      }
    }
    const folded = lower(source + (after ?? ""));
    // A Turkic combining dot is absorbed by the I in the current row.
    const result = folded.slice(before.length, after === "A" || after === "\u0301" ? -1 : undefined);
    before = turkic && lower(source + "\u0307").length === lower(source).length ? "I"
      : sigma && lower(source + "Σ").endsWith("ς") ? "A" : "";
    return result;
  };
}

export async function findMobileTextPages(pages: MobileTextPages, query: string, signal: AbortSignal) {
  const needle = lower(query), matches: MobileTextMatch[] = [];
  if (!needle || needle.includes("\n")) return { matches, truncated: false };
  const fold = rowFolder(needle, pages, signal);
  // Search batches with one query of overlap. Commit only starts for which
  // the entire query is available, so a long line never needs to be joined.
  const pending: { page: number; row: number; text: string; folded: string }[] = [];
  let size = 0;
  function scan(final: boolean) {
    const content = pending.map(part => part.folded).join("");
    let start = 0, consumed = 0, hit = content.indexOf(needle);
    for (const part of pending) {
      const end = start + part.folded.length;
      if (!final && end + needle.length - 1 > size) break;
      if (hit >= start && hit < end) {
        if (matches.length === maxHits) return true;
        const offset = mobileTextMatchOffset(part.text, part.folded, hit - start);
        matches.push({ page: part.page, row: part.row, offset });
        hit = content.indexOf(needle, end);
      }
      start = end;
      consumed++;
    }
    pending.splice(0, consumed);
    size -= start;
    return false;
  }
  for (let page = 0; page < pages.count; page++) {
    signal.throwIfAborted();
    const source = pages.read(page);
    signal.throwIfAborted();
    const { lines } = mobileTextPageRows(source);
    let end = 0;
    for (const [row, line] of lines.entries()) {
      end += line.length;
      const start = end - line.length;
      if (source.text[end] === "\r") end++;
      if (source.text[end] === "\n") end++;
      const text = source.text.slice(start, end).replace(/\r\n$/u, "\n");
      const folded = fold(text, source, page, end);
      const complete = text.endsWith("\n");
      if (complete && !pending.length) {
        const hit = folded.indexOf(needle);
        if (hit < 0) continue;
        if (matches.length === maxHits) return { matches, truncated: true };
        matches.push({ page, row, offset: mobileTextMatchOffset(text, folded, hit) });
        continue;
      }
      pending.push({ page, row, text, folded });
      size += folded.length;
      if ((complete || size >= stride + 2 * needle.length) && scan(complete)) return { matches, truncated: true };
    }
    if (page % 4 === 3) await yieldToPreview();
  }
  signal.throwIfAborted();
  return { matches, truncated: scan(true) };
}
