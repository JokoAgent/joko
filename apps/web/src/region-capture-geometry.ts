export interface PixelBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export type RegionHandle = "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "nw" | "move";
type Size = { readonly width: number; readonly height: number };
type Point = { readonly x: number; readonly y: number };
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/** Keep all gestures on the native pixel grid, including fractional display scales. */
export function pixelRegion(rect: PixelBounds, source: Size): PixelBounds {
  const edge = (value: number, size: number) => {
    const n = value * size;
    return Math.abs(n - Math.round(n)) < 1e-8 ? Math.round(n) : n;
  };
  return { left: Math.floor(edge(rect.left, source.width)), top: Math.floor(edge(rect.top, source.height)),
    right: Math.ceil(edge(rect.right, source.width)), bottom: Math.ceil(edge(rect.bottom, source.height)) };
}

export function normalizedRegion(rect: PixelBounds, source: Size): PixelBounds {
  return { left: rect.left / source.width, top: rect.top / source.height,
    right: rect.right / source.width, bottom: rect.bottom / source.height };
}

export function adjustRegion(rect: PixelBounds, handle: RegionHandle, dx: number, dy: number, source: Size): PixelBounds {
  let { left, top, right, bottom } = rect;
  const x = Math.round(dx), y = Math.round(dy);
  if (handle === "move") {
    const moveX = clamp(x, -left, source.width - right), moveY = clamp(y, -top, source.height - bottom);
    return { left: left + moveX, top: top + moveY, right: right + moveX, bottom: bottom + moveY };
  }
  if (handle.includes("w")) left = clamp(left + x, 0, right - 1);
  if (handle.includes("e")) right = clamp(right + x, left + 1, source.width);
  if (handle.includes("n")) top = clamp(top + y, 0, bottom - 1);
  if (handle.includes("s")) bottom = clamp(bottom + y, top + 1, source.height);
  return { left, top, right, bottom };
}

export function nudgeRegion(rect: PixelBounds, key: string, resize: boolean, faster: boolean, source: Size, viewport: Size) {
  const x = faster ? 10 * source.width / viewport.width : 1;
  const y = faster ? 10 * source.height / viewport.height : 1;
  return adjustRegion(rect, resize ? "se" : "move", key === "ArrowRight" ? x : key === "ArrowLeft" ? -x : 0,
    key === "ArrowDown" ? y : key === "ArrowUp" ? -y : 0, source);
}

export function regionHit(rect: PixelBounds, point: Point, margin = 6): RegionHandle | undefined {
  const { x, y } = point, { left, top, right, bottom } = rect;
  if (x < left - margin || x > right + margin || y < top - margin || y > bottom + margin) return;
  const edge = (p: number, a: number, b: number, start: string, end: string) => {
    const lo = Math.abs(p - a), hi = Math.abs(p - b);
    if (Math.min(lo, hi) > margin) return "";
    return lo < hi ? start : end;
  };
  return (edge(y, top, bottom, "n", "s") + edge(x, left, right, "w", "e") || "move") as RegionHandle;
}

export function remapRegionPoint({ x, y }: Point, from: PixelBounds, to: PixelBounds): Point {
  return { x: (from.left + x * (from.right - from.left) - to.left) / (to.right - to.left),
    y: (from.top + y * (from.bottom - from.top) - to.top) / (to.bottom - to.top) };
}
