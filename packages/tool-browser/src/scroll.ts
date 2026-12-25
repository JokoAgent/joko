export const DEFAULT_BROWSER_SCROLL_PIXELS = 600;
export const MAX_BROWSER_SCROLL_PIXELS = 20_000;

export interface BrowserScroll {
  readonly direction: "up" | "down" | "left" | "right";
  readonly pixels: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly ref?: string;
  readonly selector?: string;
}

function scrollAxis(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > MAX_BROWSER_SCROLL_PIXELS) {
    throw new Error("Browser scroll delta must be a finite number between -20000 and 20000.");
  }
  return Math.round(value) || 0;
}

export function resolveBrowserScroll(input: Readonly<Record<string, unknown>>, frame?: unknown): BrowserScroll {
  const { direction = "down", pixels = DEFAULT_BROWSER_SCROLL_PIXELS, ref, selector } = input;
  if (input["query"] !== undefined || frame !== undefined || input["frame"] !== undefined) {
    throw new Error("Browser scroll targets a ref or selector, not query or frame.");
  }
  if (ref !== undefined && selector !== undefined) throw new Error("Browser scroll accepts either ref or selector.");
  if (ref !== undefined && (typeof ref !== "string" || !ref.trim() || ref.length > 256)) throw new Error("Invalid Browser scroll ref.");
  if (selector !== undefined && (typeof selector !== "string" || !selector.trim() || selector.length > 4096)) throw new Error("Invalid Browser scroll selector.");
  const region = ref !== undefined ? { ref } : selector !== undefined ? { selector } : {};
  if (input["deltaX"] !== undefined || input["deltaY"] !== undefined) {
    if (input["direction"] !== undefined || input["pixels"] !== undefined) {
      throw new Error("Browser scroll cannot mix direction or pixels with deltaX or deltaY.");
    }
    const deltaX = scrollAxis(input["deltaX"]);
    const deltaY = scrollAxis(input["deltaY"]);
    const distance = Math.max(Math.abs(deltaX), Math.abs(deltaY));
    if (distance === 0) throw new Error("Browser scroll requires a nonzero delta after rounding.");
    return { ...region, deltaX, deltaY, pixels: distance,
      direction: Math.abs(deltaX) > Math.abs(deltaY) ? (deltaX < 0 ? "left" : "right") : (deltaY < 0 ? "up" : "down") };
  }
  if (direction !== "up" && direction !== "down" && direction !== "left" && direction !== "right") {
    throw new Error("Browser scroll direction must be up, down, left, or right.");
  }
  if (typeof pixels !== "number" || !Number.isInteger(pixels) || pixels < 1 || pixels > MAX_BROWSER_SCROLL_PIXELS) {
    throw new Error("Browser scroll pixels must be an integer from 1 to 20000.");
  }
  return { ...region, direction, pixels,
    deltaX: direction === "left" ? -pixels : direction === "right" ? pixels : 0,
    deltaY: direction === "up" ? -pixels : direction === "down" ? pixels : 0 };
}

export function browserScrollReceipt({ direction, deltaX, deltaY }: BrowserScroll, result: { scroll?: unknown; target?: unknown }) {
  const scroll: Record<string, number | boolean> = {};
  if (result.scroll && typeof result.scroll === "object" && !Array.isArray(result.scroll)) {
    for (const [key, value] of Object.entries(result.scroll)) {
      if (["x", "y", "maxX", "maxY", "movedX", "movedY"].includes(key) && typeof value === "number" && Number.isFinite(value)) scroll[key] = value;
      if (["atTop", "atBottom", "atLeft", "atRight"].includes(key) && typeof value === "boolean") scroll[key] = value;
    }
  }
  const moved = scroll["movedX"] !== undefined || scroll["movedY"] !== undefined;
  return { direction, deltaX, deltaY,
    ...(result.target === "page" || result.target === "element" ? { target: result.target } : {}),
    ...(moved ? { scrolled: Boolean(scroll["movedX"] || scroll["movedY"]) } : {}),
    ...(Object.keys(scroll).length ? { scroll } : {}) };
}
