export interface MarkdownOutlineItem {
  readonly id: string;
  readonly level: 1 | 2 | 3 | 4 | 5 | 6;
  readonly text: string;
  readonly line: number;
}

interface FenceState {
  readonly char: "`" | "~";
  readonly length: number;
  readonly blockquoteDepth: number;
}

/**
 * Pure linear-time ATX heading extractor for Markdown documents.
 * Skips fenced code blocks (including inside blockquotes and lists) and
 * single/multi-line HTML comments without backtracking regexes.
 */
export function extractMarkdownOutline(source: string): readonly MarkdownOutlineItem[] {
  if (source.trim().length === 0) return [];
  const lines = source.split(/\r?\n/);
  const items: MarkdownOutlineItem[] = [];
  let fence: FenceState | undefined;
  let inHtmlComment = false;
  let htmlCommentBlockquoteDepth = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";
    const peeled = peelContainerPrefix(rawLine);

    if (inHtmlComment) {
      if (peeled.blockquoteDepth < htmlCommentBlockquoteDepth) {
        inHtmlComment = false;
      } else {
        const closeIndex = peeled.rest.indexOf("-->");
        if (closeIndex >= 0) inHtmlComment = false;
        continue;
      }
    }

    if (fence !== undefined) {
      if (peeled.blockquoteDepth < fence.blockquoteDepth) {
        fence = undefined;
      } else {
        if (isFenceCloseLine(peeled.rest, fence.char, fence.length)) {
          fence = undefined;
        }
        continue;
      }
    }

    const trimmedStart = peeled.rest.trimStart();
    if (trimmedStart.startsWith("<!--")) {
      const closeIndex = trimmedStart.indexOf("-->", 4);
      if (closeIndex < 0) {
        inHtmlComment = true;
        htmlCommentBlockquoteDepth = peeled.blockquoteDepth;
      }
      continue;
    }

    const opened = matchFenceOpen(peeled.rest);
    if (opened !== undefined) {
      fence = { ...opened, blockquoteDepth: peeled.blockquoteDepth };
      continue;
    }

    // Only recognize top-level ATX headings (outside blockquotes/lists) so list/quote examples do not pollute the outline.
    if (peeled.blockquoteDepth > 0 || peeled.listContainer) continue;
    const heading = parseAtxHeading(peeled.rest);
    if (heading !== undefined) {
      items.push({
        id: `outline-${index + 1}-${items.length}`,
        level: heading.level,
        text: heading.text,
        line: index + 1
      });
    }
  }
  return items;
}

function peelContainerPrefix(line: string): {
  readonly rest: string;
  readonly blockquoteDepth: number;
  readonly listContainer: boolean;
} {
  let cursor = 0;
  let blockquoteDepth = 0;
  let listContainer = false;
  while (cursor < line.length) {
    let spaces = 0;
    while (cursor + spaces < line.length && line[cursor + spaces] === " " && spaces < 3) spaces += 1;
    const next = cursor + spaces;
    if (line[next] === ">") {
      blockquoteDepth += 1;
      cursor = next + 1;
      if (line[cursor] === " ") cursor += 1;
      continue;
    }
    break;
  }
  let spaces = 0;
  while (cursor + spaces < line.length && line[cursor + spaces] === " " && spaces < 3) spaces += 1;
  const listStart = cursor + spaces;
  const ch = line[listStart];
  if ((ch === "-" || ch === "*" || ch === "+") && (line[listStart + 1] === " " || line[listStart + 1] === "\t")) {
    listContainer = true;
    cursor = listStart + 2;
  } else if (ch !== undefined && ch >= "0" && ch <= "9") {
    let digitsEnd = listStart;
    while (digitsEnd < line.length && digitsEnd - listStart < 9 && line[digitsEnd]! >= "0" && line[digitsEnd]! <= "9") {
      digitsEnd += 1;
    }
    if ((line[digitsEnd] === "." || line[digitsEnd] === ")") && (line[digitsEnd + 1] === " " || line[digitsEnd + 1] === "\t")) {
      listContainer = true;
      cursor = digitsEnd + 2;
    }
  }
  return { rest: line.slice(cursor), blockquoteDepth, listContainer };
}

function matchFenceOpen(line: string): { readonly char: "`" | "~"; readonly length: number } | undefined {
  let index = 0;
  while (index < line.length && index < 3 && line[index] === " ") index += 1;
  const ch = line[index];
  if (ch !== "`" && ch !== "~") return undefined;
  let count = 0;
  while (index + count < line.length && line[index + count] === ch) count += 1;
  if (count < 3) return undefined;
  const info = line.slice(index + count);
  if (ch === "`" && info.includes("`")) return undefined;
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

function parseAtxHeading(line: string): { readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly text: string } | undefined {
  let index = 0;
  while (index < line.length && index < 3 && line[index] === " ") index += 1;
  if (line[index] !== "#") return undefined;
  let level = 0;
  while (index + level < line.length && line[index + level] === "#" && level <= 6) level += 1;
  if (level < 1 || level > 6) return undefined;
  const afterHashes = index + level;
  if (afterHashes < line.length && line[afterHashes] !== " " && line[afterHashes] !== "\t") return undefined;
  let content = line.slice(afterHashes).trim();
  // Strip optional closing ATX hash sequence preceded by whitespace.
  let end = content.length;
  while (end > 0 && content[end - 1] === "#") end -= 1;
  if (end < content.length && (end === 0 || content[end - 1] === " " || content[end - 1] === "\t")) {
    content = content.slice(0, end).trim();
  }
  const clean = stripInlineMarkdown(content);
  if (clean.length === 0) return undefined;
  return { level: level as 1 | 2 | 3 | 4 | 5 | 6, text: clean };
}

function stripInlineMarkdown(text: string): string {
  // Strip inline HTML comments linearly.
  let out = "";
  let cursor = 0;
  while (cursor < text.length) {
    const commentStart = text.indexOf("<!--", cursor);
    if (commentStart < 0) {
      out += text.slice(cursor);
      break;
    }
    out += text.slice(cursor, commentStart);
    const commentEnd = text.indexOf("-->", commentStart + 4);
    if (commentEnd < 0) break;
    cursor = commentEnd + 3;
  }
  return out
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_~]+/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
