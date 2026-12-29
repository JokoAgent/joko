import { fitsReplyCard, SAFE_CARD_HEAD_LENGTH } from "./cards.js";

export const DINGTALK_TEXT_LIMIT = 3_500;

const BLOCK_CUT_MIN_RATIO = 0.5;
const FENCE_RE = /^([ \t]{0,3})(`{3,}|~{3,})([\s\S]*)$/u;
const TABLE_SEPARATOR_CELL_RE = /^:?-+:?$/u;

interface OpenFence {
  readonly char: "`" | "~";
  readonly length: number;
  readonly marker: string;
  readonly opener: string;
}

interface TableHead {
  readonly header: string;
  readonly separator: string;
}

interface LineInfo {
  readonly start: number;
  readonly text: string;
  readonly fenceBefore: OpenFence | null;
  readonly tableHead: TableHead | null;
  readonly isTableSeparator: boolean;
}

interface Cut {
  readonly chunk: string;
  readonly rest: string;
}

export function dingTalkMarkdownTitle(text: string): string {
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (/^(?:`{3,}|~{3,})/u.test(trimmed)) continue;
    const title = trimmed.replace(/^(?:#{1,6}|>|[-+*]|\d+\.)\s+/u, "")
      .replace(/!?\[([^\[\]]*)\]\([^)]+\)/gu, "$1")
      .replace(/^(\*\*|__|`)(.+)\1$/u, "$2").trim();
    if (!title || /^[-*_#\s]+$/u.test(title)) continue;
    const characters = Array.from(title);
    return characters.length > 64 ? `${characters.slice(0, 63).join("")}…` : title;
  }
  return "Joko";
}

export function hasDingTalkUnuploadedImage(text: string): boolean {
  return /!\[|<(?:[\w-]+:)?(?:img|image)\b/iu.test(text);
}

export function hasDingTalkMarkdown(text: string): boolean {
  if (hasDingTalkUnuploadedImage(text)) return false;
  return (
    /^[ \t]{0,3}(?:#{1,6}|>|[-+*]|\d+\.)[ \t]+\S/mu.test(text) ||
    /^[ \t]{0,3}(?:`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?\r?\n[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*(?:\r?\n|$)/mu.test(text) ||
    /(\*\*|__)(?=\S).+?\1/u.test(text) ||
    /(?:^|\s)(?:\*[^*\s][^*\n]*\*|_[^_\s][^_\n]*_)/u.test(text) ||
    /(?<![!\\])\[[^[\]\r\n]{1,512}\]\(https?:\/\/[^\s)]{1,2048}\)/u.test(text)
  );
}

/**
 * Splits a completed Markdown reply into bounded DingTalk chunks (`<= 3,500`
 * UTF-16 code units), closing and reopening arbitrary fenced code blocks and
 * repeating Markdown table headers across chunk boundaries. Returns `null` when
 * the reply is plain text, contains un-uploaded raw image syntax, has an
 * unclosed/mismatched code fence, or cannot be bounded cleanly.
 */
export function chunkDingTalkMarkdown(source: string): readonly string[] | null {
  const text = source.trim();
  if (!text || hasDingTalkUnuploadedImage(text) || !hasDingTalkMarkdown(text)) return null;
  const initialScan = scanLines(text);
  if (initialScan.openFenceAtEnd !== null) return null;
  if (text.length <= DINGTALK_TEXT_LIMIT && fitsReplyCard(text)) return [text];

  const maxChunks = Math.max(2, Math.ceil(text.length / DINGTALK_TEXT_LIMIT) * 2);
  const parts: string[] = [];
  const fits = (chunk: string) => chunk.length <= DINGTALK_TEXT_LIMIT
    && (parts.length > 0 || fitsReplyCard(chunk)) && !hasDingTalkUnuploadedImage(chunk);
  let rest = text;
  while (rest.trim() !== "") {
    if (parts.length >= maxChunks) return null;
    if (fits(rest)) {
      parts.push(rest);
      break;
    }
    const cut = cutMarkdownPrefix(rest, fits);
    if (cut === null || cut.rest.length >= rest.length) return null;
    parts.push(cut.chunk);
    rest = cut.rest;
  }
  if (parts.length === 0 || parts.length > maxChunks) return null;
  if (parts.some((chunk) => chunk.length > DINGTALK_TEXT_LIMIT || hasDingTalkUnuploadedImage(chunk))) return null;
  return parts;
}

export function splitDingTalkCompletedText(source: string): readonly string[] {
  const text = source.trim();
  const markdownParts = chunkDingTalkMarkdown(text);
  if (markdownParts !== null) return markdownParts;
  return splitDingTalkText(text);
}

export function splitDingTalkText(source: string): readonly string[] {
  const normalized = source.trim() || "(Empty response)";
  const parts: string[] = [];
  let remaining = normalized;
  let limit = fitsReplyCard(remaining.slice(0, DINGTALK_TEXT_LIMIT)) ? DINGTALK_TEXT_LIMIT : SAFE_CARD_HEAD_LENGTH;
  while (remaining.length > limit) {
    let splitAt = remaining.lastIndexOf("\n", limit);
    if (splitAt < Math.floor(limit / 2)) splitAt = limit;
    limit = DINGTALK_TEXT_LIMIT;
    if (splitAt > 0 && isHighSurrogate(remaining.charCodeAt(splitAt - 1)) && isLowSurrogate(remaining.charCodeAt(splitAt))) {
      splitAt -= 1;
    }
    if (splitAt > 0 && remaining[splitAt - 1] === "\r" && remaining[splitAt] === "\n") {
      splitAt -= 1;
    }
    parts.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\r?\n+/u, "");
  }
  if (remaining.length > 0) parts.push(remaining);
  return parts;
}

function matchOpeningFence(line: string): OpenFence | null {
  const bare = stripTrailingCarriageReturn(line);
  const match = FENCE_RE.exec(bare);
  if (!match) return null;
  const indent = match[1]!;
  const ticks = match[2]!;
  const info = match[3]!;
  const char = ticks[0] as "`" | "~";
  if (char === "`" && info.includes("`")) return null;
  return {
    char,
    length: ticks.length,
    marker: `${indent}${ticks}`,
    opener: bare
  };
}

function isClosingFence(line: string, open: OpenFence): boolean {
  const bare = stripTrailingCarriageReturn(line);
  const match = FENCE_RE.exec(bare);
  if (!match) return false;
  const ticks = match[2]!;
  const trailing = match[3]!;
  return ticks[0] === open.char && ticks.length >= open.length && trailing.trim() === "";
}

function isTableSeparator(line: string): boolean {
  const bare = stripTrailingCarriageReturn(line);
  if (!bare.includes("|")) return false;
  const cells = bare.trim().split("|");
  if (cells[0]?.trim() === "") cells.shift();
  if (cells.length > 0 && cells[cells.length - 1]?.trim() === "") cells.pop();
  return cells.length > 0 && cells.every((cell) => TABLE_SEPARATOR_CELL_RE.test(cell.trim()));
}

function scanLines(text: string): { readonly lines: readonly LineInfo[]; readonly openFenceAtEnd: OpenFence | null } {
  const lines: LineInfo[] = [];
  let fence: OpenFence | null = null;
  let table: TableHead | null = null;
  let offset = 0;
  const rawLines = text.split("\n");
  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i]!;
    const line = stripTrailingCarriageReturn(rawLine);
    let tableHead: TableHead | null = null;
    let isSep = false;
    const fenceBefore = fence;
    if (fence) {
      if (isClosingFence(line, fence)) fence = null;
    } else {
      const open = matchOpeningFence(line);
      if (open) {
        fence = open;
        table = null;
      } else if (table) {
        if (line.includes("|") && line.trim() !== "") tableHead = table;
        else table = null;
      } else if (i > 0 && isTableSeparator(line)) {
        const previous = lines[i - 1]!;
        if (previous.fenceBefore === null && previous.text.includes("|") && previous.text.trim() !== "") {
          table = { header: previous.text, separator: line };
          isSep = true;
        }
      }
    }
    lines.push({
      start: offset,
      text: line,
      fenceBefore,
      tableHead,
      isTableSeparator: isSep
    });
    offset += rawLine.length + 1;
  }
  return { lines, openFenceAtEnd: fence };
}

function cutAtLine(text: string, lines: readonly LineInfo[], k: number): Cut {
  const line = lines[k]!;
  const before = text.slice(0, line.start);
  let rest = text.slice(line.start);
  if (line.fenceBefore) {
    const eol = before.endsWith("\r\n") ? "\r\n" : "\n";
    const head = before.endsWith("\r\n")
      ? before.slice(0, -2)
      : before.endsWith("\n")
        ? before.slice(0, -1)
        : before;
    return {
      chunk: `${head}${eol}${line.fenceBefore.marker}`,
      rest: `${line.fenceBefore.opener}${eol}${rest}`
    };
  }
  const chunk = before.replace(/\s+$/u, "");
  if (line.tableHead) {
    rest = `${line.tableHead.header}\n${line.tableHead.separator}\n${rest}`;
  } else {
    rest = rest.replace(/^(?:[ \t]*\r?\n)+/u, "");
  }
  return { chunk, rest };
}

function countPipes(text: string, from: number, to: number): number {
  let count = 0;
  for (let i = from; i < to; i += 1) {
    if (text.charCodeAt(i) === 0x7c) count += 1;
  }
  return count;
}

function cutAtChar(text: string, owner: LineInfo, p: number): Cut {
  let at = p;
  if (at > 0 && at < text.length && isHighSurrogate(text.charCodeAt(at - 1)) && isLowSurrogate(text.charCodeAt(at))) {
    at -= 1;
  }
  if (at > 0 && at < text.length && text[at - 1] === "\r" && text[at] === "\n") {
    at -= 1;
  }
  if (at <= owner.start) return { chunk: "", rest: text };

  const fence = owner.fenceBefore;
  if (fence) {
    const chunkBody = text.slice(0, at);
    if (chunkBody.trim() === fence.opener.trim()) return { chunk: "", rest: text };
    const eol = chunkBody.endsWith("\r\n") || chunkBody.endsWith("\n") ? "" : "\n";
    return {
      chunk: `${chunkBody}${eol}${fence.marker}`,
      rest: `${fence.opener}\n${text.slice(at)}`
    };
  }
  if (matchOpeningFence(owner.text) !== null) {
    return { chunk: "", rest: text };
  }
  const table = owner.tableHead;
  if (table) {
    const pipe = text.lastIndexOf("|", at - 1);
    const cellEnd = pipe > owner.start && countPipes(text, owner.start, pipe + 1) >= 2 ? pipe + 1 : at;
    return {
      chunk: text.slice(0, cellEnd),
      rest: `${table.header}\n${table.separator}\n|${text.slice(cellEnd)}`
    };
  }
  return { chunk: text.slice(0, at), rest: text.slice(at) };
}

function largestFitting(
  count: number,
  cutOf: (index: number) => Cut,
  text: string,
  fits: (chunk: string) => boolean
): Cut | null {
  let low = 0;
  let high = count - 1;
  let best: Cut | null = null;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const cut = cutOf(middle);
    if (cut.chunk.trim() !== "" && fits(cut.chunk)) {
      if (cut.rest.length < text.length) best = cut;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

function canCutBefore(lines: readonly LineInfo[], k: number): boolean {
  const line = lines[k]!;
  const previous = lines[k - 1]!;
  if (line.isTableSeparator || previous.isTableSeparator) return false;
  if (line.fenceBefore) {
    if (previous.fenceBefore === null) return false;
    if (isClosingFence(line.text, line.fenceBefore)) return false;
  }
  return true;
}

function cutOverflowingLineByChar(
  text: string,
  lines: readonly LineInfo[],
  fits: (chunk: string) => boolean
): Cut | null {
  const limit = Math.min(text.length, DINGTALK_TEXT_LIMIT);
  let ownerIndex = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]!.start >= limit) break;
    ownerIndex = i;
  }
  const owner = lines[ownerIndex]!;
  if (matchOpeningFence(owner.text) !== null || owner.isTableSeparator) return null;
  const nextLineStart = ownerIndex + 1 < lines.length ? lines[ownerIndex + 1]!.start : text.length;
  const upperBound = Math.min(nextLineStart - 1, limit);
  const span = upperBound - owner.start;
  if (span < 1) return null;
  return largestFitting(span, (offset) => cutAtChar(text, owner, owner.start + offset + 1), text, fits);
}

function cutMarkdownPrefix(text: string, fits: (chunk: string) => boolean): Cut | null {
  const { lines } = scanLines(text);
  const lineCuts: number[] = [];
  const blockCuts: number[] = [];
  for (let k = 1; k < lines.length; k += 1) {
    if (!canCutBefore(lines, k)) continue;
    lineCuts.push(k);
    if (lines[k]!.fenceBefore === null && lines[k - 1]!.text.trim() === "") blockCuts.push(k);
  }
  const byLine = largestFitting(lineCuts.length, (i) => cutAtLine(text, lines, lineCuts[i]!), text, fits);
  const byBlock = largestFitting(blockCuts.length, (i) => cutAtLine(text, lines, blockCuts[i]!), text, fits);
  if (byBlock && (!byLine || byBlock.chunk.length >= byLine.chunk.length * BLOCK_CUT_MIN_RATIO)) {
    if (byBlock.chunk.length >= DINGTALK_TEXT_LIMIT * BLOCK_CUT_MIN_RATIO) return byBlock;
  }
  if (byLine && byLine.chunk.length >= DINGTALK_TEXT_LIMIT * BLOCK_CUT_MIN_RATIO) {
    if (byBlock && byBlock.chunk.length >= byLine.chunk.length * BLOCK_CUT_MIN_RATIO) return byBlock;
    return byLine;
  }
  const byChar = cutOverflowingLineByChar(text, lines, fits);
  if (byChar && (!byLine || byLine.chunk.length < byChar.chunk.length * BLOCK_CUT_MIN_RATIO)) {
    return byChar;
  }
  if (byBlock && (!byLine || byBlock.chunk.length >= byLine.chunk.length * BLOCK_CUT_MIN_RATIO)) {
    return byBlock;
  }
  return byLine ?? byChar;
}

function stripTrailingCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function isHighSurrogate(value: number): boolean {
  return value >= 0xd800 && value <= 0xdbff;
}

function isLowSurrogate(value: number): boolean {
  return value >= 0xdc00 && value <= 0xdfff;
}
