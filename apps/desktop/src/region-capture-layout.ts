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

export function captureWindowRects(raw: unknown, frame: Rectangle | undefined): readonly CaptureWindow[] {
  if (!frame || !Array.isArray(raw) || raw.length > 256 || frame.width <= 0 || frame.height <= 0) return [];
  const windows: CaptureWindow[] = [];
  let remaining = 2048;
  for (const row of raw) {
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
  }
  return windows;
}
