import type { MakerMemoryEntry } from "@joko/store";

type SearchEntry = Pick<MakerMemoryEntry, "id" | "title" | "description" | "body">;
type Match = { phrase: boolean; count: number; weight: number };

// The store merges candidates from verified worktrees before this filter runs.
// Keep match details local to the request and out of tool results.
export function memorySearchRanker(query: string) {
  const phrase = query.toLowerCase();
  const terms = [...new Set(phrase.split(/\s+/u))].slice(0, 8);
  const matches = new Map<string, Match>();
  const phrasePattern = pattern([phrase]), termPattern = pattern(terms);
  function rank(entry: SearchEntry) {
    const title = entry.title.toLowerCase(), description = entry.description.toLowerCase(), body = entry.body.toLowerCase();
    const exact = title.includes(phrase) || description.includes(phrase) || body.includes(phrase);
    let count = 0, weight = 0;
    for (const term of terms) {
      const inTitle = title.includes(term), inDescription = description.includes(term);
      let at = body.indexOf(term);
      if (!inTitle && !inDescription && at < 0) continue;
      count++;
      if (inTitle) weight += 12;
      if (inDescription) weight += 6;
      if (at >= 0) {
        let occurrences = 1;
        while (occurrences < 5 && (at = body.indexOf(term, at + term.length)) >= 0) occurrences++;
        weight += (6 + 3 * (occurrences - 1)) / Math.sqrt(Math.max(1, body.length / 1_000));
      }
    }
    if (!count) return;
    matches.set(entry.id, { phrase: exact, count, weight });
    // Lower scores win. Field weights break ties without outranking another term.
    const score = -((exact ? terms.length + 1 : 0) + count + weight / (36 * terms.length + 1));
    const highlight = exact ? phrasePattern : termPattern;
    const source = [entry.body, entry.description, entry.title].find(field => field.search(highlight) >= 0) ?? entry.title;
    return { score, snippet: excerpt(source, highlight, exact ? 1 : count) };
  }
  function select<T extends { id: string }>(hits: readonly T[]): readonly T[] {
    const exact = hits.filter(hit => matches.get(hit.id)?.phrase);
    if (exact.length) return exact;
    const required = Math.ceil(terms.length / 2);
    const best = terms.length === 2 ? hits.reduce((max, hit) => Math.max(max, matches.get(hit.id)!.weight), 0) : 0;
    const qualified = hits.filter(hit => {
      const hitMatch = matches.get(hit.id)!;
      return hitMatch.count >= required && (hitMatch.count > 1 || hitMatch.weight >= best / 2);
    });
    return qualified.length ? qualified : hits;
  }
  return { rank, select };
}

function pattern(terms: string[]) {
  const alternatives = [...terms].sort((a, b) => b.length - a.length)
    .map(term => term.replace(/[.*+?^\x24{}()|[\]\\]/gu, "\\$&"));
  return new RegExp(alternatives.join("|"), "giu");
}

function excerpt(source: string, highlight: RegExp, expected: number) {
  const positions = new Map<string, { start: number; end: number }>();
  for (const match of source.matchAll(highlight)) {
    const key = match[0].toLowerCase();
    if (!positions.has(key)) positions.set(key, { start: match.index, end: match.index + match[0].length });
    if (positions.size === expected) break;
  }
  const ranges: { start: number; end: number }[] = [];
  const first = positions.values().next().value;
  if (!first) return "";
  let remaining = Math.max(200, first.end - first.start);
  const padding = positions.size > 1 ? 24 : Math.min(60, Math.floor((remaining - (first.end - first.start)) / 2));
  for (const hit of positions.values()) {
    const start = Math.max(0, hit.start - padding), end = Math.min(source.length, hit.end + padding * 2);
    const previous = ranges.at(-1);
    if (previous && start <= previous.end) previous.end = Math.max(end, previous.end);
    else ranges.push({ start, end });
  }
  const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const parts: string[] = [];
  for (const range of ranges) {
    if (remaining <= 0) break;
    let { start, end } = range;
    if (start && /[\uDC00-\uDFFF]/u.test(source[start]!)) start--;
    end = Math.min(end, start + remaining);
    if (/[\uD800-\uDBFF]/u.test(source[end - 1]!)) end--;
    const text = source.slice(start, end);
    let at = 0, marked = "";
    for (const match of text.matchAll(highlight)) {
      marked += escape(text.slice(at, match.index)) + "<mark>" + escape(match[0]) + "</mark>";
      at = match.index + match[0].length;
    }
    parts.push((start && !parts.length ? "…" : "") + marked + escape(text.slice(at)));
    remaining -= text.length;
    if (end < source.length && (remaining <= 0 || range === ranges.at(-1))) parts.push("");
  }
  return parts.join("…");
}
