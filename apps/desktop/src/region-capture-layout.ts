import type { Display, Rectangle } from "electron";

function spacesOutside(region: Rectangle, area: Rectangle, gap: number) {
  const left = area.x + 8, right = area.x + area.width - 8;
  const top = area.y + 8, bottom = area.y + area.height - 8;
  return [
    { x: Math.max(left, region.x + region.width + gap), y: top, right, bottom },
    { x: left, y: top, right: Math.min(right, region.x - gap), bottom },
    { x: left, y: Math.max(top, region.y + region.height + gap), right, bottom },
    { x: left, y: top, right, bottom: Math.min(bottom, region.y - gap) }
  ];
}

/** The renderer may request a location, but never chooses the size, work
 * area or exclusion rectangle. Clamp the whole panel to the nearest slot. */
export function recordingPanelBounds(region: Rectangle, workAreas: readonly Rectangle[],
  expanded: boolean, requested: { x: number; y: number }): Rectangle | undefined {
  const height = expanded ? 336 : 71;
  let nearest: Rectangle | undefined;
  let distance = Infinity;
  for (const area of workAreas) {
    for (const slot of spacesOutside(region, area, 8)) {
      const width = Math.min(460, slot.right - slot.x);
      if (width < (expanded ? 340 : 270) || slot.bottom - slot.y < height) continue;
      const x = Math.round(Math.max(slot.x, Math.min(requested.x, slot.right - width)));
      const y = Math.round(Math.max(slot.y, Math.min(requested.y, slot.bottom - height)));
      const delta = Math.hypot(requested.x - x, requested.y - y);
      if (delta < distance) {
        nearest = { x, y, width, height };
        distance = delta;
      }
    }
  }
  return nearest;
}

/** A single protected window holds both the running preview and its actions.
 * Keep even its outer edge clear of the sampled display pixels. */
export function scrollingPanelBounds(region: Rectangle, workAreas: readonly Rectangle[]): Rectangle | undefined {
  const widthLimit = Math.min(540, Math.max(400, Math.round(region.width * 0.6)));
  for (const area of workAreas) {
    for (const slot of spacesOutside(region, area, 12)) {
      const width = Math.min(widthLimit, slot.right - slot.x), height = Math.min(640, slot.bottom - slot.y);
      if (width < 208 || height < 162) continue;
      const x = Math.max(slot.x, Math.min(slot.right - width, region.x + region.width - width));
      const y = Math.max(slot.y, Math.min(slot.bottom - height, region.y + region.height - height));
      return { x, y, width, height };
    }
  }
  return undefined;
}

export type CaptureBounds = { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
type HitRegion = { parent: number; bounding?: CaptureBounds[]; input?: CaptureBounds[] };
export type CaptureWindow = { readonly bounds: CaptureBounds; readonly children: readonly CaptureBounds[]; readonly regions?: readonly HitRegion[] };

export function displayCaptureFrame(display: Pick<Display, "bounds" | "scaleFactor">, platform: string,
  scales: readonly number[], toPixels: (region: Rectangle) => Rectangle): Rectangle | undefined {
  if (platform === "win32") return toPixels(display.bounds);
  if (platform === "darwin") return display.bounds;
  // X11 gives physical root coordinates. There is no single transform for a
  // compositor reporting different scale factors on the same root.
  const scale = display.scaleFactor;
  if (platform !== "linux" || scales.some(value => value !== scale)) return undefined;
  const { x, y, width, height } = display.bounds;
  return { x: Math.round(x * scale), y: Math.round(y * scale), width: Math.round(width * scale), height: Math.round(height * scale) };
}

const screenBounds: CaptureBounds = { left: 0, top: 0, right: 1, bottom: 1 };

export function captureWindowRects(raw: unknown, frame: Rectangle | undefined, rowIndices?: number[]): readonly CaptureWindow[] {
  if (!frame || !Array.isArray(raw) || raw.length > 256 || frame.width <= 0 || frame.height <= 0) return [];
  const windows: CaptureWindow[] = [];
  let remaining = 2048, remainingMasks = 8192;
  for (const [index, row] of raw.entries()) {
    if (!Array.isArray(row) || row.length < 4 || row.length % 4 || row.length > 4 * 129 || (remaining -= row.length / 4) < 0
      || row.some(value => typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 1048576)) return [];
    const clip = (i: number, limit: CaptureBounds, source = row) => {
      const x = source[i] - frame.x, y = source[i + 1] - frame.y;
      const left = Math.max(x / frame.width, limit.left), right = Math.min((x + source[i + 2]) / frame.width, limit.right);
      const top = Math.max(y / frame.height, limit.top), bottom = Math.min((y + source[i + 3]) / frame.height, limit.bottom);
      if (left >= right || top >= bottom || (source === row && ((right - left) * frame.width < 2 || (bottom - top) * frame.height < 2))) return undefined;
      return { left, top, right, bottom };
    };
    const bounds = clip(0, screenBounds);
    if (!bounds) continue;
    const children: CaptureBounds[] = [];
    const tree = "regions" in row ? row.regions : undefined;
    if (tree !== undefined && (!Array.isArray(tree) || tree.length !== row.length / 4)) return [];
    const regions: HitRegion[] = [];
    const visible = new Map<number, number>();
    for (let ordinal = 0; ordinal < row.length / 4; ordinal++) {
      if (!tree) {
        const child = ordinal && clip(ordinal * 4, bounds);
        if (child) children.push(child);
        continue;
      }
      const mask = tree[ordinal];
      if (!Array.isArray(mask) || mask.length < 3 || mask.length > 3 + 4 * remainingMasks
        || mask.some(value => !Number.isSafeInteger(value) || Math.abs(value) > 1048576)) return [];
      const [parent, bounding, input] = mask;
      if (ordinal ? parent < 0 || parent >= ordinal : parent !== -1) return [];
      if (bounding < -1 || input < -1 || bounding > 4096 || input > 4096) return [];
      const count = Math.max(0, bounding) + Math.max(0, input);
      if (mask.length !== 3 + count * 4 || (remainingMasks -= count) < 0) return [];
      const mapped = ordinal ? visible.get(parent) : -1;
      if (mapped === undefined) continue;
      const rect = ordinal ? clip(ordinal * 4, mapped ? children[mapped - 1]! : bounds) : bounds;
      if (!rect) continue;
      const region: HitRegion = { parent: mapped };
      let offset = 3;
      for (const [field, length] of [["bounding", bounding], ["input", input]] as const) {
        if (length < 0) continue;
        const pieces: CaptureBounds[] = [];
        for (let part = 0; part < length; part++, offset += 4) {
          const piece = clip(offset, rect, mask);
          if (piece) pieces.push(piece);
        }
        region[field] = pieces;
      }
      visible.set(ordinal, regions.length);
      regions.push(region);
      if (ordinal) children.push(rect);
    }
    windows.push({ bounds, children, ...(tree && { regions }) });
    rowIndices?.push(index);
  }
  return windows;
}

const contains = (rect: CaptureBounds, x: number, y: number) => x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
const same = (a: CaptureBounds, b: CaptureBounds) =>
  a.left === b.left && a.right === b.right && a.top === b.top && a.bottom === b.bottom;

/** The native query and its window identities stay in Main. Only geometry
 * within the frozen top window on this display may enter the overlay. */
export function captureWindowSnapshot(raw: unknown, frame: Rectangle | undefined): CaptureWindowSnapshot {
  const rows: number[] = [];
  const windows = captureWindowRects(raw, frame, rows);
  const wheel = Array.isArray(raw) && "scroll" in raw && typeof raw.scroll === "function"
    ? raw.scroll as (row: number, x: number, y: number, pixels: number) => boolean : undefined;
  const capture = { windows, ...(wheel && frame && {
    scrollTarget(selection: CaptureBounds) {
      const x = (selection.left + selection.right) / 2, y = (selection.top + selection.bottom) / 2;
      const index = windows.findIndex(({ bounds, regions }) => {
        const mask = regions?.[0];
        return contains(bounds, x, y) && (!mask?.bounding || mask.bounding.some(piece => contains(piece, x, y)))
          && (!mask?.input || mask.input.some(piece => contains(piece, x, y)));
      });
      if (index < 0) return;
      const cx = Math.floor(frame.x + x * frame.width), cy = Math.floor(frame.y + y * frame.height);
      const pixels = Math.min(120, Math.max(1, Math.floor((selection.bottom - selection.top) * frame.height / 5)));
      return () => wheel(rows[index]!, cx, cy, pixels) === true;
    }
  }) };
  const query = Array.isArray(raw) && "elements" in raw && typeof raw.elements === "function"
    ? raw.elements as (index: number, x: number, y: number) => Promise<unknown> : undefined;
  if (!query || !frame || !windows.length) return capture;
  let busy = false;
  return { ...capture, query: async (x: number, y: number) => {
    if (busy || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const index = windows.findIndex(window => contains(window.bounds, x, y));
    if (index < 0) return;
    busy = true;
    try {
      const rect = windows[index]!.bounds;
      const response = await query(rows[index]!, x * frame.width + frame.x, y * frame.height + frame.y);
      const [hit, preferred] = captureWindowRects(response, frame);
      if (!hit || !same(hit.bounds, rect)) return;
      const children = hit.children.filter(child => contains(child, x, y));
      const target = preferred?.bounds;
      return { index, children, ...(target && (same(target, rect) || children.some(child => same(child, target)))
        && { preferred: target }) };
    } catch { return undefined; }
    finally { busy = false; }
  } };
}

export type CaptureWindowSnapshot = {
  readonly windows: readonly CaptureWindow[];
  readonly scrollTarget?: (selection: CaptureBounds) => (() => boolean) | undefined;
  readonly query?: (x: number, y: number) => Promise<{
    index: number; children: readonly CaptureBounds[]; preferred?: CaptureBounds;
  } | undefined>;
};
