export const appMaxHeight = 5000;
const storageKey = "joko.mcp-app.measured.v1";
type Size = [width: number, height: number];
const sizes = new Map<string, Size>();
let loaded = false;
let flush: ReturnType<typeof setTimeout> | undefined;

export function recalledHeight(key: string, width: number): number | undefined {
  if (!loaded) {
    loaded = true;
    try {
      const entries: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
      if (Array.isArray(entries)) for (const row of entries.slice(-100)) {
        if (!Array.isArray(row) || typeof row[0] !== "string" || row[0].length > 1024 || !Array.isArray(row[1])) continue;
        const [w, h] = row[1];
        if (Number.isFinite(w) && w > 0 && Number.isInteger(h) && h >= 80 && h <= appMaxHeight) sizes.set(row[0], [w, h]);
      }
    } catch { /* An unavailable cache never prevents the card opening. */ }
  }
  const size = sizes.get(key);
  if (!size || width <= 0 || !Number.isFinite(width) || Math.abs(size[0] - width) > 16) return;
  sizes.delete(key);
  sizes.set(key, size);
  return size[1];
}

export function rememberHeight(key: string, width: number, height: number): void {
  if (!Number.isFinite(width) || width <= 0 || !Number.isInteger(height) || height < 80 || height > appMaxHeight) return;
  const previous = sizes.get(key);
  if (previous?.[0] === width && previous[1] === height) return;
  sizes.delete(key);
  sizes.set(key, [width, height]);
  if (sizes.size > 100) sizes.delete(sizes.keys().next().value!);
  flush ??= setTimeout(() => {
    flush = undefined;
    try { localStorage.setItem(storageKey, JSON.stringify([...sizes])); } catch { /* Keep memory cache only. */ }
  }, 500);
}

/** Alternating sizes can be a resize loop between an iframe and the timeline. */
export class AppFrameHeight {
  private width = -1;
  private locked?: number;
  private recent: { at: number; height: number }[] = [];
  measure(width: number, value: number, now = Date.now()): number {
    if (width !== this.width) {
      this.width = width;
      this.locked = undefined;
      this.recent = [];
    }
    if (this.locked !== undefined) return this.locked;
    const height = Math.min(appMaxHeight, Math.max(80, Math.ceil(value)));
    this.recent = this.recent.filter(item => now - item.at < 2000);
    if (height !== this.recent.at(-1)?.height) this.recent.push({ at: now, height });
    if (this.recent.length > 8) this.recent.shift();
    const values = this.recent.map(item => item.height);
    if (values.length === 8 && values.slice(2).every((next, i) =>
      Math.sign(next - values[i + 1]!) !== Math.sign(values[i + 1]! - values[i]!))) {
      this.locked = values[0]!;
    }
    return this.locked ?? height;
  }
}

interface RetainedFrame {
  readonly since: number;
  readonly lastInteraction: number;
  readonly hidden: boolean;
  readonly expiresAt: number;
  current(): boolean;
  expire(): void;
  cancel(): void;
}
const invisible = new Map<HTMLElement, RetainedFrame>();
const byInteraction = (a: RetainedFrame, b: RetainedFrame) => a.lastInteraction - b.lastInteraction || a.since - b.since;
const mounted = new Set<{ element: HTMLElement; owner: string; closed: Promise<void> }>();

/** When the window reaches its host limit, wait for teardown of a retained peer.
 * Active cards are never closed to make space. The host enforces admission. */
export function reserveAppFrame(element: HTMLElement, owner: string) {
  const peers = [...mounted].filter(item => item.owner === owner && item.element.ownerDocument === element.ownerDocument);
  let resolve!: () => void;
  const entry = { element, owner, closed: new Promise<void>(done => { resolve = done; }) };
  mounted.add(entry);
  const release = () => { mounted.delete(entry); resolve(); };
  const oldest = peers.length < 16 ? undefined : peers.flatMap(peer => {
    const held = invisible.get(peer.element);
    return held ? [{ held, peer }] : [];
  }).sort((a, b) => byInteraction(a.held, b.held))[0];
  oldest?.held.expire();
  return { release, ready: oldest?.peer.closed };
}

export function keepOffscreen(
  element: HTMLElement, hidden: boolean, lastInteraction: number, release: () => void, kind: "card" | "page" = "card",
): RetainedFrame | undefined {
  const prior = invisible.get(element);
  if (prior) return prior;
  const since = Date.now(), duration = !hidden ? 5_000 : kind === "page" ? 60_000 : 30_000;
  const expire = () => { forgetOffscreen(element); release(); };
  const timer = setTimeout(expire, duration);
  const entry: RetainedFrame = { since, hidden, lastInteraction, expiresAt: since + duration,
    current: () => invisible.get(element) === entry, expire, cancel: () => clearTimeout(timer) };
  invisible.set(element, entry);
  if (invisible.size > 2) {
    const oldest = [...invisible.values()].sort(byInteraction)[0]!;
    oldest.expire();
  }
  return invisible.get(element);
}

export function forgetOffscreen(element: HTMLElement): RetainedFrame | undefined {
  const entry = invisible.get(element);
  entry?.cancel();
  invisible.delete(element);
  return entry;
}
