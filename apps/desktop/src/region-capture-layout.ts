import type { Display, Rectangle } from "electron";

export type CaptureBounds = { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
export type CaptureWindow = { readonly bounds: CaptureBounds; readonly children: readonly CaptureBounds[] };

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
  let remaining = 2048;
  for (const [index, row] of raw.entries()) {
    if (!Array.isArray(row) || row.length < 4 || row.length % 4 || row.length > 4 * 129 || (remaining -= row.length / 4) < 0
      || row.some(value => typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 1048576)) return [];
    const clip = (i: number, limit: CaptureBounds) => {
      const x = row[i] - frame.x, y = row[i + 1] - frame.y;
      const left = Math.max(x / frame.width, limit.left), right = Math.min((x + row[i + 2]) / frame.width, limit.right);
      const top = Math.max(y / frame.height, limit.top), bottom = Math.min((y + row[i + 3]) / frame.height, limit.bottom);
      if ((right - left) * frame.width < 2 || (bottom - top) * frame.height < 2) return undefined;
      return { left, top, right, bottom };
    };
    const bounds = clip(0, screenBounds);
    if (!bounds) continue;
    const children: CaptureBounds[] = [];
    for (let i = 4; i < row.length; i += 4) {
      const rect = clip(i, bounds);
      if (rect) children.push(rect);
    }
    windows.push({ bounds, children });
    rowIndices?.push(index);
  }
  return windows;
}

const contains = (rect: CaptureBounds, x: number, y: number) => x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
const same = (a: CaptureBounds, b: CaptureBounds) =>
  a.left === b.left && a.right === b.right && a.top === b.top && a.bottom === b.bottom;

/** The native query and its window identities stay in Main. Only geometry
 * within the frozen top window on this display may enter the overlay. */
export function captureWindowSnapshot(raw: unknown, frame: Rectangle | undefined) {
  const rows: number[] = [];
  const windows = captureWindowRects(raw, frame, rows);
  const query = Array.isArray(raw) && "elements" in raw && typeof raw.elements === "function"
    ? raw.elements as (index: number, x: number, y: number) => Promise<unknown> : undefined;
  if (!query || !frame || !windows.length) return { windows };
  let busy = false;
  return { windows, query: async (x: number, y: number) => {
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

export type CaptureWindowSnapshot = ReturnType<typeof captureWindowSnapshot>;
