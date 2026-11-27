import { filterPartnerGroupMentionCandidates } from "./partner-group-mentions.js";

/** Search only the supplied roster. The displayed spelling and the selected identity stay paired. */
export function createPartnerMemberSearch<T extends { name: string }>(
  { match, pinyin }: Pick<typeof import("pinyin-pro"), "match" | "pinyin">, members: readonly T[], displayName?: (member: T) => string
) {
  const roster = members.map(member => ({
    member, name: (displayName?.(member) ?? member.name).normalize("NFKC").trim().toLowerCase(),
    original: member.name.normalize("NFKC").trim().toLowerCase()
  }));
  const readings = new Map<string, readonly string[]>();
  const matchesReading = (name: string, query: string) => {
    if (!/\p{Script=Han}/u.test(name)) return false;
    let terms = readings.get(name);
    if (!terms) {
      const syllables = pinyin(name, { type: "array", toneType: "none", surname: "head", v: true, nonZh: "consecutive" });
      terms = [syllables.join(""), syllables.map(value => value[0]).join("")];
      readings.set(name, terms);
    }
    return terms.some(term => term.includes(query)) || match(name, query, { continuous: true, precision: "start" }) !== null;
  };
  return (query: string): T[] => {
    const needle = query.normalize("NFKC").trim().toLowerCase();
    if (!needle) return [...members];
    const literal = filterPartnerGroupMentionCandidates(needle, roster);
    const selected = new Set(literal);
    const phonetic = needle.replaceAll("ü", "v");
    const usePinyin = /^[a-z]+$/u.test(phonetic);
    const byReading: T[] = [], byOriginal: T[] = [];
    for (const row of roster) {
      if (selected.has(row)) continue;
      if (usePinyin && matchesReading(row.name, phonetic)) byReading.push(row.member);
      else if (displayName && row.original.includes(needle)) byOriginal.push(row.member);
    }
    return [...literal.map(row => row.member), ...byReading, ...byOriginal];
  };
}
