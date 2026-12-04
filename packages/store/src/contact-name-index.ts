export interface ContactNameFacet {
  readonly normalized: string;
  readonly cjk: boolean;
  readonly tokens: ReadonlySet<string>;
}

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/u;
const SEPARATORS = /[\s·.,_-]+/gu;

export function contactNameFacets(displayName: string, aliases: readonly string[]): readonly ContactNameFacet[] {
  return [displayName, ...aliases].map(value => {
    const folded = value.normalize("NFKC").toLocaleLowerCase("en-US");
    const normalized = folded.replace(SEPARATORS, "");
    return { normalized, cjk: CJK.test(normalized), tokens: new Set(folded.split(SEPARATORS).filter(Boolean)) };
  });
}

export function contactNameFacetsMatch(left: readonly ContactNameFacet[], right: readonly ContactNameFacet[]): boolean {
  return left.some(a => right.some(b => similarFacet(a, b)));
}

function similarFacet(left: ContactNameFacet, right: ContactNameFacet): boolean {
  if (left.normalized === "" || right.normalized === "") return false;
  if (left.normalized === right.normalized) return true;
  if (left.cjk || right.cjk) {
    const [shorter, longer] = left.normalized.length <= right.normalized.length ? [left, right] : [right, left];
    if (shorter.cjk && shorter.normalized.length >= 2 && longer.normalized.includes(shorter.normalized)) return true;
  }
  const [small, large] = left.tokens.size <= right.tokens.size ? [left.tokens, right.tokens] : [right.tokens, left.tokens];
  if (small.size === 0) return false;
  for (const token of small) if (!large.has(token)) return false;
  return true;
}

function facetKeys(facet: ContactNameFacet): ReadonlySet<string> {
  const keys = new Set([`name:${facet.normalized}`]);
  for (const token of facet.tokens) keys.add(`token:${token}`);
  if (facet.cjk) for (let i = 1; i < facet.normalized.length; i++) {
    const pair = facet.normalized.slice(i - 1, i + 1);
    if (CJK.test(pair)) keys.add(`pair:${pair}`);
  }
  return keys;
}

interface IndexedFacet {
  readonly offset: number;
  readonly facet: ContactNameFacet;
}

/** Index only the bounded import batch. A directory can be streamed through it in ID order. */
export class ContactNameIndex<T> {
  readonly #rows: T[] = [];
  readonly #keys = new Map<string, IndexedFacet[]>();

  add(value: T, names: readonly ContactNameFacet[]): void {
    const offset = this.#rows.length;
    this.#rows.push(value);
    for (const facet of names) {
      if (facet.normalized === "") continue;
      const entry = { offset, facet };
      for (const key of facetKeys(facet)) {
        const bucket = this.#keys.get(key);
        if (bucket) bucket.push(entry);
        else this.#keys.set(key, [entry]);
      }
    }
  }

  find(names: readonly ContactNameFacet[], spend: (count: number) => void): readonly T[] {
    const matches = new Set<number>();
    for (const name of names) {
      if (name.normalized === "") continue;
      const examined = new Set<IndexedFacet>();
      for (const key of facetKeys(name)) {
        const bucket = this.#keys.get(key);
        if (!bucket) continue;
        spend(bucket.length);
        for (const entry of bucket) {
          if (matches.has(entry.offset) || examined.has(entry)) continue;
          examined.add(entry);
          if (similarFacet(name, entry.facet)) matches.add(entry.offset);
        }
      }
    }
    return [...matches].sort((a, b) => a - b).map(offset => this.#rows[offset]!);
  }
}
