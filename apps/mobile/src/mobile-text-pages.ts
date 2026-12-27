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
  return { normalizedText, lines, numbers, shortenedLines: false };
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
            !(row === lines.length - 1 && next?.continued))) return { page, row };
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

export async function findMobileTextPages(pages: MobileTextPages, query: string, signal: AbortSignal) {
  const needle = query.toLowerCase(), matches: MobileTextMatch[] = [];
  if (!needle) return { matches, truncated: false };
  for (let page = 0; page < pages.count; page++) {
    signal.throwIfAborted();
    const { lines } = mobileTextPageRows(pages.read(page));
    for (let row = 0; row < lines.length; row++) {
      if (!lines[row]!.toLowerCase().includes(needle)) continue;
      if (matches.length === maxHits) return { matches, truncated: true };
      matches.push({ page, row });
    }
    if (page % 4 === 3) await yieldToPreview();
  }
  signal.throwIfAborted();
  return { matches, truncated: false };
}
