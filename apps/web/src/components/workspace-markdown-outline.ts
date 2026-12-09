export interface MarkdownOutlineItem {
  readonly id: string;
  readonly level: 1 | 2 | 3 | 4 | 5 | 6;
  readonly text: string;
  readonly line: number;
}

export const OUTLINE_TOGGLE_MIN_HEADINGS = 2;
export const MAX_OUTLINE_HEADINGS = 500;
export const MAX_OUTLINE_HEADING_RAW_LENGTH = 2_048;

const FRONTMATTER_OPEN_RE = /^---\s*$/;
const FRONTMATTER_CLOSE_RE = /^(?:---|\.\.\.)\s*$/;
const BLOCKQUOTE_PREFIX_RE = /^ {0,3}>[ \t]?/;
const LIST_MARKER_PREFIX_RE = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/;
const ATX_HEADING_PREFIX_RE = /^ {0,3}(#{1,6})(?:[ \t]+|[ \t]*$)/;
const ESCAPABLE_PUNCT = new Set("\\`*_{}[]()#+-.!~|<>");

interface FenceState {
  readonly char: "`" | "~";
  readonly length: number;
  readonly blockquoteDepth: number;
  readonly listContentIndent: number;
}

/**
 * Pure linear-time ATX heading extractor for Markdown documents.
 * Skips leading YAML frontmatter, fenced code blocks (including inside
 * blockquotes and 4+ space indented list items), and single/multi-line HTML
 * comments without backtracking regexes.
 */
export function extractMarkdownOutline(source: string): readonly MarkdownOutlineItem[] {
  if (source.trim().length === 0) return [];
  const lines = source.split(/\r?\n/);
  const items: MarkdownOutlineItem[] = [];

  let index = 0;
  if (lines.length > 1 && FRONTMATTER_OPEN_RE.test(lines[0] ?? "")) {
    for (let closeIndex = 1; closeIndex < lines.length; closeIndex += 1) {
      if (FRONTMATTER_CLOSE_RE.test(lines[closeIndex] ?? "")) {
        index = closeIndex + 1;
        break;
      }
    }
  }

  let fence: FenceState | undefined;
  let inHtmlComment = false;
  let htmlCommentBlockquoteDepth = 0;

  for (; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";

    if (fence !== undefined) {
      let rest = rawLine;
      let bqMatched = 0;
      while (bqMatched < fence.blockquoteDepth) {
        const bq = BLOCKQUOTE_PREFIX_RE.exec(rest);
        if (!bq) break;
        bqMatched += 1;
        rest = rest.slice(bq[0].length);
      }

      if (bqMatched < fence.blockquoteDepth) {
        fence = undefined;
      } else if (fence.listContentIndent > 0) {
        if (rest.trim().length === 0) continue;
        const { consumed, rest: afterIndent } = stripLeadingColumns(rest, fence.listContentIndent);
        if (consumed < fence.listContentIndent) {
          const unindentedCloser = isFenceCloseLine(rest, fence.char, fence.length);
          fence = undefined;
          if (unindentedCloser) continue;
        } else {
          if (isFenceCloseLine(afterIndent, fence.char, fence.length)) {
            fence = undefined;
          }
          continue;
        }
      } else {
        if (isFenceCloseLine(rest, fence.char, fence.length)) {
          fence = undefined;
        }
        continue;
      }
    }

    if (inHtmlComment) {
      let rest = rawLine;
      let bqMatched = 0;
      while (bqMatched < htmlCommentBlockquoteDepth) {
        const bq = BLOCKQUOTE_PREFIX_RE.exec(rest);
        if (!bq) break;
        bqMatched += 1;
        rest = rest.slice(bq[0].length);
      }
      if (bqMatched < htmlCommentBlockquoteDepth) {
        inHtmlComment = false;
      } else {
        if (rest.includes("-->")) inHtmlComment = false;
        continue;
      }
    }

    const peeled = peelContainerPrefix(rawLine);
    const htmlCommentOpen = matchHtmlCommentOpen(peeled.rest);
    if (htmlCommentOpen !== undefined) {
      if (!htmlCommentOpen.closedOnLine) {
        inHtmlComment = true;
        htmlCommentBlockquoteDepth = peeled.blockquoteDepth;
      }
      continue;
    }

    const opened = matchFenceOpen(peeled.rest);
    if (opened !== undefined) {
      fence = {
        ...opened,
        blockquoteDepth: peeled.blockquoteDepth,
        listContentIndent: peeled.listContentIndent
      };
      continue;
    }

    // Only recognize top-level ATX headings (outside blockquotes/lists) so list/quote examples do not pollute the outline.
    if (peeled.blockquoteDepth > 0 || peeled.listContentIndent > 0) continue;
    const headingMatch = ATX_HEADING_PREFIX_RE.exec(rawLine);
    if (!headingMatch) continue;
    const bodyStart = headingMatch[0].length;
    if (bodyStart >= rawLine.length) continue;

    const rawBody = rawLine.length - bodyStart > MAX_OUTLINE_HEADING_RAW_LENGTH
      ? rawLine.slice(bodyStart, bodyStart + MAX_OUTLINE_HEADING_RAW_LENGTH + 1)
      : rawLine.slice(bodyStart);
    const text = stripInlineMarkdown(rawBody);
    if (!text) continue;

    const level = headingMatch[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
    const line = index + 1;
    items.push({
      id: `outline-${line}-${items.length}`,
      level,
      text,
      line
    });
    if (items.length >= MAX_OUTLINE_HEADINGS) break;
  }
  return items;
}

function advanceColumns(segment: string, startCol: number): number {
  let cols = startCol;
  for (let idx = 0; idx < segment.length; idx += 1) {
    if (segment[idx] === "\t") cols += 4 - (cols % 4);
    else cols += 1;
  }
  return cols;
}

function stripLeadingColumns(text: string, maxCols: number): { readonly consumed: number; readonly rest: string } {
  let cols = 0;
  let idx = 0;
  while (idx < text.length && cols < maxCols) {
    const ch = text[idx];
    if (ch === " ") {
      cols += 1;
      idx += 1;
    } else if (ch === "\t") {
      cols += 4 - (cols % 4);
      idx += 1;
    } else {
      break;
    }
  }
  return { consumed: cols, rest: text.slice(idx) };
}

function peelContainerPrefix(line: string): {
  readonly rest: string;
  readonly blockquoteDepth: number;
  readonly listContentIndent: number;
} {
  let rest = line;
  let blockquoteDepth = 0;
  let listContentIndent = 0;
  while (true) {
    const bq = BLOCKQUOTE_PREFIX_RE.exec(rest);
    if (bq) {
      blockquoteDepth += 1;
      listContentIndent = 0;
      rest = rest.slice(bq[0].length);
      continue;
    }
    const list = LIST_MARKER_PREFIX_RE.exec(rest);
    if (list) {
      listContentIndent = advanceColumns(list[0], listContentIndent);
      rest = rest.slice(list[0].length);
      continue;
    }
    break;
  }
  return { rest, blockquoteDepth, listContentIndent };
}

function matchHtmlCommentOpen(rest: string): { readonly closedOnLine: boolean } | undefined {
  let index = 0;
  while (index < 3 && index < rest.length && rest[index] === " ") index += 1;
  if (!rest.startsWith("<!--", index)) return undefined;
  return { closedOnLine: rest.indexOf("-->", index + 2) !== -1 };
}

function matchFenceOpen(line: string): { readonly char: "`" | "~"; readonly length: number } | undefined {
  let index = 0;
  while (index < line.length && index < 3 && line[index] === " ") index += 1;
  const ch = line[index];
  if (ch !== "`" && ch !== "~") return undefined;
  let count = 0;
  while (index + count < line.length && line[index + count] === ch) count += 1;
  if (count < 3) return undefined;
  if (ch === "`" && line.indexOf("`", index + count) !== -1) return undefined;
  return { char: ch, length: count };
}

function isFenceCloseLine(line: string, fenceChar: "`" | "~", minLength: number): boolean {
  let index = 0;
  while (index < line.length && index < 3 && line[index] === " ") index += 1;
  let count = 0;
  while (index + count < line.length && line[index + count] === fenceChar) count += 1;
  if (count < minLength) return false;
  for (let tail = index + count; tail < line.length; tail += 1) {
    const ch = line[tail];
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function isAsciiSpaceOrTab(ch: string): boolean {
  return ch === " " || ch === "\t";
}

function isWhitespaceChar(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v" || ch === "\u00a0";
}

function isAsciiAlpha(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWordChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isHtmlTagNameChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 45;
}

function trimAndCapRawHeading(raw: string): string {
  let start = 0;
  while (start < raw.length && isAsciiSpaceOrTab(raw[start]!)) start += 1;
  if (start >= raw.length) return "";

  const remaining = raw.length - start;
  const truncated = remaining > MAX_OUTLINE_HEADING_RAW_LENGTH;
  let end = truncated ? start + MAX_OUTLINE_HEADING_RAW_LENGTH : raw.length;
  while (end > start && isAsciiSpaceOrTab(raw[end - 1]!)) end -= 1;

  if (!truncated) {
    let hashStart = end;
    while (hashStart > start && raw[hashStart - 1] === "#") hashStart -= 1;
    if (hashStart < end && (hashStart === start || isAsciiSpaceOrTab(raw[hashStart - 1]!))) {
      end = hashStart;
      while (end > start && isAsciiSpaceOrTab(raw[end - 1]!)) end -= 1;
    }
  }
  return raw.slice(start, end).trim();
}

function stashCodeAndEscapes(input: string, stash: (value: string) => string): string {
  const rawRunsByLen = new Map<number, Array<{ readonly start: number; readonly end: number }>>();
  for (let i = 0; i < input.length;) {
    if (input[i] === "`") {
      let end = i + 1;
      while (end < input.length && input[end] === "`") end += 1;
      const len = end - i;
      let list = rawRunsByLen.get(len);
      if (!list) {
        list = [];
        rawRunsByLen.set(len, list);
      }
      list.push({ start: i, end });
      i = end;
    } else {
      i += 1;
    }
  }

  const nextPtrByLen = new Map<number, number>();
  let out = "";
  for (let i = 0; i < input.length;) {
    if (input[i] === "\\" && i + 1 < input.length && ESCAPABLE_PUNCT.has(input[i + 1]!)) {
      out += stash(input[i + 1]!);
      i += 2;
      continue;
    }
    if (input[i] === "`") {
      let openEnd = i + 1;
      while (openEnd < input.length && input[openEnd] === "`") openEnd += 1;
      const tickLen = openEnd - i;
      const list = rawRunsByLen.get(tickLen);
      let closeRun: { readonly start: number; readonly end: number } | undefined;
      if (list) {
        let ptr = nextPtrByLen.get(tickLen) ?? 0;
        while (ptr < list.length && list[ptr]!.start < openEnd) ptr += 1;
        if (ptr < list.length) {
          closeRun = list[ptr];
          nextPtrByLen.set(tickLen, ptr + 1);
        } else {
          nextPtrByLen.set(tickLen, ptr);
        }
      }
      if (closeRun) {
        out += stash(input.slice(openEnd, closeRun.start).trim());
        i = closeRun.end;
      } else {
        out += input.slice(i, openEnd);
        i = openEnd;
      }
      continue;
    }
    out += input[i];
    i += 1;
  }
  return out;
}

function stripBracketedSyntax(input: string, imagesOnly: boolean): string {
  let out = "";
  let hasMoreCloseParen = true;
  let i = 0;
  while (i < input.length) {
    const isMatchStart = imagesOnly
      ? input[i] === "!" && input[i + 1] === "["
      : input[i] === "[";
    if (!isMatchStart) {
      out += input[i];
      i += 1;
      continue;
    }
    const labelStart = imagesOnly ? i + 2 : i + 1;
    const closeBracket = input.indexOf("]", labelStart);
    if (closeBracket === -1) {
      out += input.slice(i);
      break;
    }
    const nextCh = input[closeBracket + 1];
    const hasNonEmptyLabel = closeBracket > labelStart;
    if (nextCh === "(" && hasMoreCloseParen) {
      const closeParen = input.indexOf(")", closeBracket + 2);
      if (closeParen !== -1) {
        if (imagesOnly || hasNonEmptyLabel) {
          out += input.slice(labelStart, closeBracket);
          i = closeParen + 1;
          continue;
        }
      } else {
        hasMoreCloseParen = false;
      }
    } else if (nextCh === "[") {
      const closeRef = input.indexOf("]", closeBracket + 2);
      if (closeRef !== -1) {
        if (imagesOnly || hasNonEmptyLabel) {
          out += input.slice(labelStart, closeBracket);
          i = closeRef + 1;
          continue;
        }
      } else {
        out += input.slice(i);
        break;
      }
    }
    out += input.slice(i, closeBracket + 1);
    i = closeBracket + 1;
  }
  return out;
}

function stripHtmlTags(input: string): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    if (input[i] !== "<") {
      out += input[i];
      i += 1;
      continue;
    }
    if (input.startsWith("<!--", i)) {
      const close = input.indexOf("-->", i + 2);
      if (close !== -1) {
        i = close + 3;
        continue;
      }
      out += input.slice(i);
      break;
    }
    let p = i + 1;
    if (p < input.length && input[p] === "/") p += 1;
    if (p >= input.length || !isAsciiAlpha(input[p]!)) {
      out += "<";
      i += 1;
      continue;
    }
    p += 1;
    while (p < input.length && isHtmlTagNameChar(input[p]!)) p += 1;
    if (p < input.length && input[p] === ">") {
      i = p + 1;
      continue;
    }
    if (p + 1 < input.length && input[p] === "/" && input[p + 1] === ">") {
      i = p + 2;
      continue;
    }
    if (p < input.length && isWhitespaceChar(input[p]!)) {
      let q = p + 1;
      while (q < input.length && input[q] !== "<" && input[q] !== ">") q += 1;
      if (q < input.length && input[q] === ">") {
        i = q + 1;
        continue;
      }
      out += input.slice(i, q);
      i = q;
      continue;
    }
    out += input.slice(i, p);
    i = p;
  }
  return out;
}

function stripDelimitedPairs(input: string, marker: string, requireWordBoundary: boolean): string {
  const m = marker.length;
  let out = "";
  let i = 0;
  while (i < input.length) {
    if (
      input.startsWith(marker, i) &&
      i + m < input.length &&
      !isWhitespaceChar(input[i + m]!) &&
      (!requireWordBoundary || i === 0 || !isWordChar(input[i - 1]!))
    ) {
      const contentStart = i + m;
      let closeIdx = -1;
      let searchFrom = contentStart + 1;
      while (searchFrom <= input.length - m) {
        const candidate = input.indexOf(marker, searchFrom);
        if (candidate === -1) break;
        if (
          !isWhitespaceChar(input[candidate - 1]!) &&
          (!requireWordBoundary || candidate + m === input.length || !isWordChar(input[candidate + m]!))
        ) {
          closeIdx = candidate;
          break;
        }
        searchFrom = candidate + 1;
      }
      if (closeIdx !== -1) {
        out += input.slice(contentStart, closeIdx);
        i = closeIdx + m;
        continue;
      }
      out += input.slice(i);
      break;
    }
    out += input[i];
    i += 1;
  }
  return out;
}

export function stripInlineMarkdown(raw: string): string {
  let text = trimAndCapRawHeading(raw);
  if (!text) return "";

  const literals: string[] = [];
  const stash = (value: string): string => {
    const idx = literals.push(value) - 1;
    return `\uE000LIT${idx}\uE001`;
  };

  text = stashCodeAndEscapes(text, stash);
  text = stripBracketedSyntax(text, true);
  text = stripBracketedSyntax(text, false);
  text = stripHtmlTags(text);

  for (let pass = 0; pass < 2; pass += 1) {
    text = stripDelimitedPairs(text, "**", false);
    text = stripDelimitedPairs(text, "__", false);
    text = stripDelimitedPairs(text, "~~", false);
    text = stripDelimitedPairs(text, "*", true);
    text = stripDelimitedPairs(text, "_", true);
  }

  text = text.replace(/\uE000LIT(\d+)\uE001/g, (_m, idx: string) => literals[Number(idx)] ?? "");
  return text.replace(/\s+/g, " ").trim();
}
