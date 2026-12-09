import type { MessagingAddress } from "../types.js";

const ACTION_COMPONENT_LIMIT = 5;
export const FEISHU_CARD_REQUEST_MAXIMUM_BYTES = 30 * 1024;

/** Schema 2.0 Markdown is shared by progress and independently sent finals. */
export function buildFeishuMarkdownCard(text: string, images: readonly { readonly key: string; readonly alt: string }[] = []): unknown {
  const build = (content: string) => ({ schema: '2.0', config: { update_multi: true }, body: { elements: [
    ...(content ? [{ tag: 'markdown', content: stripInlineCode(spaceReplyEmphasis(content)) }] : []),
    ...images.map(image => ({ tag: 'img', img_key: image.key, alt: { tag: 'plain_text', content: image.alt } }))
  ] } });
  const size = (card: unknown) => Buffer.byteLength(JSON.stringify({ content: JSON.stringify(card) }), 'utf8');
  const full = build(text);
  if (size(full) <= FEISHU_CARD_REQUEST_MAXIMUM_BYTES) return full;
  const chars = Array.from(text), suffix = '\n\n[Response truncated]';
  let low = 0, high = chars.length, fitted = build(suffix);
  if (size(fitted) > FEISHU_CARD_REQUEST_MAXIMUM_BYTES) throw new Error('Feishu image card exceeds the request limit.');
  while (low <= high) {
    const middle = Math.floor((low + high) / 2), candidate = build(`${chars.slice(0, middle).join('')}${suffix}`);
    if (size(candidate) <= FEISHU_CARD_REQUEST_MAXIMUM_BYTES) { fitted = candidate; low = middle + 1; } else high = middle - 1;
  }
  return fitted;
}

export function buildFeishuInteractionCard(input: {
  readonly address: MessagingAddress;
  readonly text: string;
  readonly buttons: readonly { readonly label: string; readonly actionValue: string }[];
}): unknown {
  const elements: unknown[] = [{
    tag: "div",
    text: { tag: "lark_md", content: stripInlineCode(spaceReplyEmphasis(input.text)) }
  }];
  for (let index = 0; index < input.buttons.length; index += ACTION_COMPONENT_LIMIT) {
    elements.push({
      tag: "action",
      actions: input.buttons.slice(index, index + ACTION_COMPONENT_LIMIT).map((button) => ({
        tag: "button",
        text: { tag: "plain_text", content: button.label },
        type: "default",
        value: {
          id: button.actionValue,
          joko_address: {
            channel: input.address.channel,
            connection_id: input.address.connectionId,
            conversation_id: input.address.providerConversationId,
            thread_id: input.address.providerThreadId,
            conversation_kind: input.address.conversationKind
          }
        }
      }))
    });
  }
  return { config: { wide_screen_mode: true, update_multi: true }, elements };
}

export function buildFeishuClosedCard(): unknown {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    elements: [{ tag: "div", text: { tag: "lark_md", content: "This request is closed." } }]
  };
}

function stripInlineCode(value: string): string {
  return value.split(/(```[\s\S]*?```)/gu).map((part, index) => index % 2 === 1
    ? part
    : stripSegmentInlineCode(part)).join("");
}

function stripSegmentInlineCode(value: string): string {
  let output = '', offset = 0;
  while (offset < value.length) {
    const open = value.indexOf('`', offset);
    if (open < 0) { output += value.slice(offset); break; }
    output += value.slice(offset, open);
    let openEnd = open + 1; while (value.charCodeAt(openEnd) === 0x60) openEnd++;
    const close = value.indexOf('`', openEnd);
    if (close < 0) { output += value.slice(open); break; }
    output += value.slice(openEnd, close);
    let closeEnd = close + 1; while (value.charCodeAt(closeEnd) === 0x60) closeEnd++;
    offset = closeEnd;
  }
  return output;
}

const ORDINARY_CHAR = /[^\s\p{P}\p{S}]/u;
const PUNCTUATION_CHAR = /^(?![*_])[\p{P}\p{S}]/u;
const CJK_FRIENDLY_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF00-\uFFEF]/u;

interface DelimiterRun {
  readonly start: number;
  readonly end: number;
  readonly char: "*" | "_";
  readonly length: number;
  readonly canOpen: boolean;
  readonly canClose: boolean;
  readonly scopeId: number;
  remaining: number;
}

/**
 * Normalize paired CommonMark emphasis adjacent to CJK punctuation (and CJK-adjacent
 * underscore emphasis) before inline backticks are stripped for Feishu cards.
 */
export function spaceReplyEmphasis(source: string): string {
  if (!/[*_]/u.test(source) || !/\P{ASCII}/u.test(source)) return source;

  const openCandidates = new Set<number>();
  const closeCandidates = new Set<number>();
  for (const match of source.matchAll(/\*+|_+/gu)) {
    const start = match.index;
    const end = start + match[0].length;
    const before = codePointBefore(source, start);
    const after = codePointAt(source, end);
    const underscore = match[0][0] === "_";
    if (ORDINARY_CHAR.test(before) && (underscore || PUNCTUATION_CHAR.test(after))) openCandidates.add(start);
    if (ORDINARY_CHAR.test(after) && (underscore || PUNCTUATION_CHAR.test(before))) closeCandidates.add(end);
  }
  if (openCandidates.size === 0 && closeCandidates.size === 0) return source;

  const lines = source.split(/(?<=\n)/u);
  const definedRefs = collectReferenceDefinitions(lines);
  const inlineBlocks = collectInlineParagraphRanges(lines);

  const matchedOpenStarts = new Set<number>();
  const matchedCloseEnds = new Set<number>();
  let nextScopeId = 1;

  for (const [blockStart, blockEnd] of inlineBlocks) {
    const runs = scanInlineDelimiterRuns(source, blockStart, blockEnd, definedRefs, () => nextScopeId++);
    matchEmphasisRuns(runs, matchedOpenStarts, matchedCloseEnds);
  }

  const insertPositions: number[] = [];
  for (const pos of matchedOpenStarts) {
    if (openCandidates.has(pos)) insertPositions.push(pos);
  }
  for (const pos of matchedCloseEnds) {
    if (closeCandidates.has(pos)) insertPositions.push(pos);
  }
  if (insertPositions.length === 0) return source;

  insertPositions.sort((a, b) => a - b);
  const parts: string[] = [];
  let last = 0;
  for (const pos of insertPositions) {
    if (pos < last) continue;
    parts.push(source.slice(last, pos), " ");
    last = pos;
  }
  parts.push(source.slice(last));
  return parts.join("");
}

function codePointBefore(source: string, index: number): string {
  if (index <= 0) return "";
  const low = source.charCodeAt(index - 1);
  if (low >= 0xDC00 && low <= 0xDFFF && index >= 2) {
    const high = source.charCodeAt(index - 2);
    if (high >= 0xD800 && high <= 0xDBFF) return source.slice(index - 2, index);
  }
  return source.charAt(index - 1);
}

function codePointAt(source: string, index: number): string {
  if (index >= source.length) return "";
  const cp = source.codePointAt(index);
  return cp === undefined ? "" : String.fromCodePoint(cp);
}

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/\s+/gu, " ").toLowerCase();
}

function collectReferenceDefinitions(lines: readonly string[]): ReadonlySet<string> {
  const refs = new Set<string>();
  let fence: { readonly char: string; readonly count: number } | undefined;
  for (const line of lines) {
    const body = line.replace(/\r?\n$/u, "");
    if (!fence) {
      const open = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/u.exec(body);
      if (open && (open[1]![0] !== "`" || !open[2]!.includes("`"))) {
        fence = { char: open[1]![0]!, count: open[1]!.length };
        continue;
      }
      const def = /^ {0,3}\[([^\]\r\n]{1,999})\]:[ \t]*\S/u.exec(body);
      if (def) {
        const normalized = normalizeRefLabel(def[1]!);
        if (normalized) refs.add(normalized);
      }
    } else {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(body);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.count) {
        fence = undefined;
      }
    }
  }
  return refs;
}

function collectInlineParagraphRanges(lines: readonly string[]): Array<readonly [number, number]> {
  const ranges: Array<readonly [number, number]> = [];
  let fence: { readonly char: string; readonly count: number } | undefined;
  let cursor = 0;
  let paraStart = -1;

  const flush = (end: number) => {
    if (paraStart >= 0 && end > paraStart) ranges.push([paraStart, end]);
    paraStart = -1;
  };

  for (const line of lines) {
    const lineEnd = cursor + line.length;
    const body = line.replace(/\r?\n$/u, "");
    if (!fence) {
      const open = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/u.exec(body);
      if (open && (open[1]![0] !== "`" || !open[2]!.includes("`"))) {
        flush(cursor);
        fence = { char: open[1]![0]!, count: open[1]!.length };
        cursor = lineEnd;
        continue;
      }
      if (/^[ \t]*$/u.test(body) || /^ {0,3}(?:[-*_][ \t]*){3,}$/u.test(body)) {
        flush(cursor);
      } else if (/^ {0,3}#{1,6}(?:[ \t]|$)/u.test(body)) {
        flush(cursor);
        ranges.push([cursor, lineEnd]);
      } else if (/^ {0,3}\[([^\]\r\n]{1,999})\]:[ \t]*\S/u.test(body) && paraStart < 0) {
        // Standalone link reference definition line; keep protected from emphasis rewriting.
      } else if (paraStart < 0) {
        paraStart = cursor;
      }
    } else {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(body);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.count) {
        fence = undefined;
      }
    }
    cursor = lineEnd;
  }
  flush(cursor);
  return ranges;
}

function scanInlineDelimiterRuns(
  source: string,
  start: number,
  end: number,
  definedRefs: ReadonlySet<string>,
  allocateScope: () => number
): DelimiterRun[] {
  const runs: DelimiterRun[] = [];
  const baseScope = allocateScope();
  const scopeEnds: Array<{ readonly end: number; readonly id: number }> = [];
  const currentScope = (pos: number): number => {
    while (scopeEnds.length > 0 && pos >= scopeEnds[scopeEnds.length - 1]!.end) {
      scopeEnds.pop();
    }
    return scopeEnds.length > 0 ? scopeEnds[scopeEnds.length - 1]!.id : baseScope;
  };

  let i = start;
  while (i < end) {
    const ch = source.charCodeAt(i);
    // Backslash escape of ASCII punctuation
    if (ch === 0x5C && i + 1 < end && /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/u.test(source.charAt(i + 1))) {
      i += 2;
      continue;
    }
    // Inline code span: exact matching backtick run length
    if (ch === 0x60) {
      let tickEnd = i + 1;
      while (tickEnd < end && source.charCodeAt(tickEnd) === 0x60) tickEnd++;
      const tickLen = tickEnd - i;
      const closeEnd = findMatchingBacktickRun(source, tickEnd, end, tickLen);
      i = closeEnd >= 0 ? closeEnd : tickEnd;
      continue;
    }
    // Autolink or HTML tag <...>
    if (ch === 0x3C) {
      const tagMatch = /^<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]+|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+|\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*?)?)>/u.exec(source.slice(i, end));
      if (tagMatch) {
        i += tagMatch[0].length;
        continue;
      }
    }
    // Bare GFM URL literal
    if ((ch === 0x68 || ch === 0x48) && /^https?:\/\/[^\s<>]/iu.test(source.slice(i, Math.min(end, i + 12)))) {
      const urlEnd = consumeGfmAutolinkUrl(source, i, end);
      if (urlEnd > i) {
        i = urlEnd;
        continue;
      }
    }
    // Link or image label `[` / `![`
    if (ch === 0x5B || (ch === 0x21 && i + 1 < end && source.charCodeAt(i + 1) === 0x5B)) {
      const openBracket = ch === 0x21 ? i + 1 : i;
      const closeBracket = findMatchingBracket(source, openBracket + 1, end);
      if (closeBracket > openBracket) {
        const afterBracket = closeBracket + 1;
        if (afterBracket < end && source.charCodeAt(afterBracket) === 0x28) {
          const closeParen = findLinkDestinationClose(source, afterBracket + 1, end);
          if (closeParen >= 0) {
            // Inline `[label](dest)`: scan inside `label` in its own scope, then skip `(dest)`.
            const innerRuns = scanInlineDelimiterRuns(source, openBracket + 1, closeBracket, definedRefs, allocateScope);
            runs.push(...innerRuns);
            i = closeParen + 1;
            continue;
          }
        } else if (afterBracket < end && source.charCodeAt(afterBracket) === 0x5B) {
          const refClose = findMatchingBracket(source, afterBracket + 1, end);
          if (refClose >= afterBracket + 1) {
            if (refClose === afterBracket + 1) {
              // Collapsed reference `[label][]`: keep visible lookup key intact if defined (or collapsed).
              i = refClose + 1;
              continue;
            }
            const refKey = normalizeRefLabel(source.slice(afterBracket + 1, refClose));
            if (definedRefs.has(refKey)) {
              const innerRuns = scanInlineDelimiterRuns(source, openBracket + 1, closeBracket, definedRefs, allocateScope);
              runs.push(...innerRuns);
              i = refClose + 1;
              continue;
            }
          }
        } else {
          // Shortcut reference `[label]`
          const shortcutKey = normalizeRefLabel(source.slice(openBracket + 1, closeBracket));
          if (shortcutKey && definedRefs.has(shortcutKey)) {
            i = closeBracket + 1;
            continue;
          }
          scopeEnds.push({ end: closeBracket, id: allocateScope() });
          i = openBracket + 1;
          continue;
        }
      }
    }
    // Emphasis delimiter run `*+` or `_+`
    if (ch === 0x2A || ch === 0x5F) {
      const marker = ch === 0x2A ? "*" : "_";
      let runEnd = i + 1;
      while (runEnd < end && source.charCodeAt(runEnd) === ch) runEnd++;
      const { canOpen, canClose } = classifyFlanking(source, i, runEnd, marker);
      runs.push({
        start: i,
        end: runEnd,
        char: marker,
        length: runEnd - i,
        remaining: runEnd - i,
        canOpen,
        canClose,
        scopeId: currentScope(i)
      });
      i = runEnd;
      continue;
    }
    i++;
  }
  return runs;
}

function classifyFlanking(
  source: string,
  runStart: number,
  runEnd: number,
  marker: "*" | "_"
): { readonly canOpen: boolean; readonly canClose: boolean } {
  const before = codePointBefore(source, runStart);
  const after = codePointAt(source, runEnd);
  const beforeWs = before === "" || /^\s$/u.test(before);
  const afterWs = after === "" || /^\s$/u.test(after);
  const beforePunct = !beforeWs && PUNCTUATION_CHAR.test(before);
  const afterPunct = !afterWs && PUNCTUATION_CHAR.test(after);
  const beforeCjk = CJK_FRIENDLY_CHAR.test(before);
  const afterCjk = CJK_FRIENDLY_CHAR.test(after);

  const stdLeft = !afterWs && (!afterPunct || beforeWs || beforePunct);
  const stdRight = !beforeWs && (!beforePunct || afterWs || afterPunct);

  if (marker === "*") {
    const cjkLeft = !afterWs && (beforeCjk || afterCjk);
    const cjkRight = !beforeWs && (beforeCjk || afterCjk);
    return {
      canOpen: stdLeft || cjkLeft,
      canClose: stdRight || cjkRight
    };
  }

  const stdOpen = stdLeft && (!stdRight || beforePunct);
  const stdClose = stdRight && (!stdLeft || afterPunct);
  const cjkOpen = !afterWs && (!afterPunct || beforeWs || beforePunct || beforeCjk || afterCjk) && (beforeWs || beforePunct || beforeCjk);
  const cjkClose = !beforeWs && (!beforePunct || afterWs || afterPunct || beforeCjk || afterCjk) && (afterWs || afterPunct || afterCjk);
  return {
    canOpen: stdOpen || cjkOpen,
    canClose: stdClose || cjkClose
  };
}

function matchEmphasisRuns(
  runs: DelimiterRun[],
  matchedOpenStarts: Set<number>,
  matchedCloseEnds: Set<number>
): void {
  for (let ci = 0; ci < runs.length; ci++) {
    const closer = runs[ci]!;
    if (!closer.canClose) continue;
    while (closer.remaining > 0) {
      let foundOpener = -1;
      for (let oi = ci - 1; oi >= 0; oi--) {
        const opener = runs[oi]!;
        if (opener.scopeId !== closer.scopeId) continue;
        if (opener.char !== closer.char || !opener.canOpen || opener.remaining <= 0) continue;
        if (
          (opener.canClose || closer.canOpen)
          && (opener.length + closer.length) % 3 === 0
          && (opener.length % 3 !== 0 || closer.length % 3 !== 0)
        ) {
          continue;
        }
        foundOpener = oi;
        break;
      }
      if (foundOpener < 0) break;
      const opener = runs[foundOpener]!;
      const use = opener.remaining >= 2 && closer.remaining >= 2 ? 2 : 1;
      opener.remaining -= use;
      closer.remaining -= use;
      // Clear any intervening openers in the same scope (emphasis cannot cross).
      for (let between = foundOpener + 1; between < ci; between++) {
        if (runs[between]!.scopeId === closer.scopeId) {
          runs[between]!.remaining = 0;
        }
      }
      if (opener.remaining === 0) matchedOpenStarts.add(opener.start);
      if (closer.remaining === 0) matchedCloseEnds.add(closer.end);
    }
  }
}

function findMatchingBacktickRun(source: string, from: number, end: number, tickLen: number): number {
  let i = from;
  while (i < end) {
    if (source.charCodeAt(i) === 0x60) {
      let runEnd = i + 1;
      while (runEnd < end && source.charCodeAt(runEnd) === 0x60) runEnd++;
      if (runEnd - i === tickLen) return runEnd;
      i = runEnd;
    } else {
      i++;
    }
  }
  return -1;
}

function consumeGfmAutolinkUrl(source: string, start: number, end: number): number {
  let cursor = start;
  while (cursor < end && !/[\s<>]/u.test(source.charAt(cursor))) cursor++;
  while (cursor > start) {
    const tail = source.charAt(cursor - 1);
    if (/[.,!?:;*_'~]/u.test(tail)) {
      cursor--;
      continue;
    }
    if (tail === ")") {
      const slice = source.slice(start, cursor);
      let opens = 0;
      let closes = 0;
      for (const c of slice) {
        if (c === "(") opens++;
        else if (c === ")") closes++;
      }
      if (closes > opens) {
        cursor--;
        continue;
      }
    }
    break;
  }
  return cursor;
}

function findMatchingBracket(source: string, from: number, end: number): number {
  let depth = 1;
  let i = from;
  while (i < end) {
    const ch = source.charCodeAt(i);
    if (ch === 0x5C && i + 1 < end) { i += 2; continue; }
    if (ch === 0x60) {
      let tickEnd = i + 1;
      while (tickEnd < end && source.charCodeAt(tickEnd) === 0x60) tickEnd++;
      const close = findMatchingBacktickRun(source, tickEnd, end, tickEnd - i);
      i = close >= 0 ? close : tickEnd;
      continue;
    }
    if (ch === 0x5B) depth++;
    else if (ch === 0x5D) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function findLinkDestinationClose(source: string, from: number, end: number): number {
  let i = from;
  while (i < end && /[ \t\r\n]/u.test(source.charAt(i))) i++;
  if (i >= end) return -1;
  if (source.charCodeAt(i) === 0x3C) {
    i++;
    while (i < end && source.charCodeAt(i) !== 0x3E) {
      if (source.charCodeAt(i) === 0x5C && i + 1 < end) { i += 2; continue; }
      if (source.charCodeAt(i) === 0x0A || source.charCodeAt(i) === 0x3C) return -1;
      i++;
    }
    if (i >= end) return -1;
    i++;
  } else {
    let parens = 0;
    while (i < end && !/[ \t\r\n]/u.test(source.charAt(i))) {
      const ch = source.charCodeAt(i);
      if (ch === 0x5C && i + 1 < end) { i += 2; continue; }
      if (ch === 0x28) parens++;
      else if (ch === 0x29) {
        if (parens === 0) return i;
        parens--;
      }
      i++;
    }
  }
  while (i < end && /[ \t\r\n]/u.test(source.charAt(i))) i++;
  if (i < end && (source.charCodeAt(i) === 0x22 || source.charCodeAt(i) === 0x27 || source.charCodeAt(i) === 0x28)) {
    const closeQuote = source.charCodeAt(i) === 0x28 ? 0x29 : source.charCodeAt(i);
    i++;
    while (i < end && source.charCodeAt(i) !== closeQuote) {
      if (source.charCodeAt(i) === 0x5C && i + 1 < end) { i += 2; continue; }
      i++;
    }
    if (i >= end) return -1;
    i++;
    while (i < end && /[ \t\r\n]/u.test(source.charAt(i))) i++;
  }
  return i < end && source.charCodeAt(i) === 0x29 ? i : -1;
}
