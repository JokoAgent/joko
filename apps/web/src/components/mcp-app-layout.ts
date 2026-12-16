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

const invisible = new Map<HTMLElement, { expire(): void; cancel(): void }>();

export function keepOffscreen(element: HTMLElement, release: () => void): void {
  if (invisible.has(element)) return;
  const expire = () => { forgetOffscreen(element); release(); };
  const timer = setTimeout(expire, 5000);
  invisible.set(element, { expire, cancel: () => clearTimeout(timer) });
  if (invisible.size > 2) {
    invisible.values().next().value!.expire();
  }
}

export function forgetOffscreen(element: HTMLElement): void {
  invisible.get(element)?.cancel();
  invisible.delete(element);
}
