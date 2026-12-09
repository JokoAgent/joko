export const CONVERSATION_SEARCH_QUERY_SYNTAX_VERSION = 1;

export interface ParsedConversationSearchTerm {
  readonly raw: string;
  readonly text: string;
  readonly quoted: boolean;
}

export interface ParsedConversationSearchQuery {
  readonly all: boolean;
  readonly terms: readonly ParsedConversationSearchTerm[];
  readonly explicit: boolean;
}

export interface ConversationSearchTextRange {
  readonly start: number;
  readonly end: number;
}

export function tokenizeConversationSearchQuery(query: string): string[] {
  const parts: string[] = [];
  let index = 0;
  let noDoubleQuote = false;
  let noCurlyClose = false;
  while (index < query.length) {
    const ch = query[index]!;
    if (/\s/u.test(ch)) {
      index += 1;
      continue;
    }
    if (ch === "\"" && !noDoubleQuote) {
      const end = query.indexOf("\"", index + 1);
      if (end >= 0) {
        parts.push(query.slice(index, end + 1));
        index = end + 1;
        continue;
      }
      noDoubleQuote = true;
    } else if (ch === "\u201c" && !noCurlyClose) {
      const end = query.indexOf("\u201d", index + 1);
      if (end >= 0) {
        parts.push(query.slice(index, end + 1));
        index = end + 1;
        continue;
      }
      noCurlyClose = true;
    }
    let end = index + 1;
    while (end < query.length && !/\s/u.test(query[end]!)) end += 1;
    parts.push(query.slice(index, end));
    index = end;
  }
  return parts;
}

export function parseConversationSearchQuery(query: string): ParsedConversationSearchQuery {
  const parts = tokenizeConversationSearchQuery(query);
  const all = parts.includes("+");
  const terms = parts
    .filter((part) => part !== "+")
    .map((raw): ParsedConversationSearchTerm => {
      const quoted =
        (raw.startsWith("\"") && raw.endsWith("\"") && raw.length > 1)
        || (raw.startsWith("\u201c") && raw.endsWith("\u201d") && raw.length > 1);
      return { raw, text: quoted ? raw.slice(1, -1) : raw, quoted };
    })
    .filter((term) => term.text.length > 0);
  return {
    all,
    terms,
    explicit: all || parts.some((part) => /^".*"$|^\u201c.*\u201d$/u.test(part))
  };
}

export function setConversationSearchAll(query: string, all: boolean): string {
  const { terms } = parseConversationSearchQuery(query);
  if (terms.length === 0) return all ? "+" : "";
  return `${all ? "+ " : ""}${terms.map((term) => term.raw).join(" ")}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function matchExplicitConversationSearchText(
  text: string,
  parsed: ParsedConversationSearchQuery
): { readonly score: number; readonly ranges: readonly ConversationSearchTextRange[] } | null {
  if (parsed.terms.length === 0 || text.length === 0) return null;
  const indices = new Set<number>();
  let matched = 0;
  for (const term of parsed.terms) {
    const pattern = new RegExp(escapeRegExp(term.text), "igu");
    let termHit = false;
    for (const hit of text.matchAll(pattern)) {
      if (hit.index === undefined || hit[0].length === 0) continue;
      termHit = true;
      for (let offset = 0; offset < hit[0].length; offset += 1) {
        indices.add(hit.index + offset);
      }
    }
    if (termHit) matched += 1;
  }
  if (matched === 0 || (parsed.all && matched !== parsed.terms.length)) return null;
  const sorted = [...indices].sort((a, b) => a - b);
  const ranges: { start: number; end: number }[] = [];
  for (const pos of sorted) {
    const previous = ranges.at(-1);
    if (previous !== undefined && previous.end === pos) {
      previous.end += 1;
    } else {
      ranges.push({ start: pos, end: pos + 1 });
    }
  }
  return { score: matched, ranges };
}

export function enforceExplicitMessageSearchMatches<T extends { readonly snippet: string }>(
  input: {
    readonly matches: readonly T[];
    readonly poolCapped: boolean;
    readonly vectorUsed: boolean;
    readonly querySyntaxVersion?: number;
  },
  query: string
): {
  readonly matches: readonly T[];
  readonly poolCapped: boolean;
  readonly vectorUsed: boolean;
} {
  const parsed = parseConversationSearchQuery(query);
  if (!parsed.explicit || (input.querySyntaxVersion ?? 0) >= CONVERSATION_SEARCH_QUERY_SYNTAX_VERSION) {
    return {
      matches: input.matches,
      poolCapped: input.poolCapped,
      vectorUsed: input.vectorUsed
    };
  }
  if (parsed.terms.length === 0) {
    return {
      matches: [],
      poolCapped: false,
      vectorUsed: false
    };
  }
  return {
    matches: input.matches.filter((match) => matchExplicitConversationSearchText(match.snippet, parsed) !== null),
    poolCapped: true,
    vectorUsed: false
  };
}
