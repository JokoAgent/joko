type Args = Readonly<Record<string, unknown>>;

interface Dimensions { readonly width: number; readonly height: number }
export interface ComputerZoomCrop extends Dimensions { readonly left: number; readonly top: number }
export interface ComputerZoomImage extends Dimensions { readonly mimeType: "image/png" | "image/jpeg" }
interface Source extends Dimensions { readonly pid: number; readonly windowId: number }
interface Frame extends Dimensions {
  readonly source: Source;
  readonly left: number;
  readonly top: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

export function zoomCrop(source: Dimensions, native: Dimensions, args: Args):
  | ComputerZoomCrop | "screenshot_context_missing" | "INVALID_ARGS" {
  const { x1, x2, y1, y2 } = args;
  if (typeof x1 !== "number" || typeof x2 !== "number" || typeof y1 !== "number" || typeof y2 !== "number"
    || !(x2 > x1 && y2 > y1 && x1 < source.width && y1 < source.height && x2 > 0 && y2 > 0)) return "INVALID_ARGS";
  const rx = native.width / source.width;
  const ry = native.height / source.height;
  if (Math.abs(rx / ry - 1) > 0.02) return "screenshot_context_missing";
  const dx = (x2 - x1) / 5;
  const dy = (y2 - y1) / 5;
  const left = Math.max(0, Math.floor((x1 - dx) * rx));
  const top = Math.max(0, Math.floor((y1 - dy) * ry));
  const width = Math.min(native.width, Math.ceil((x2 + dx) * rx)) - left;
  const height = Math.min(native.height, Math.ceil((y2 + dy) * ry)) - top;
  return width >= 1 && height >= 1 ? { left, top, width, height } : "INVALID_ARGS";
}

// One instance per live driver transport. No captured pixels survive a call.
export class ComputerWindowZooms {
  readonly #sources = new Map<number, Source>();
  #frame: Frame | undefined;

  reset(): void {
    this.#sources.clear();
    this.#frame = undefined;
  }

  forget(windowId: number): void {
    this.#sources.delete(windowId);
    if (this.#frame?.source.windowId === windowId) this.#frame = undefined;
  }

  remember(pid: number, windowId: number, state: Args): void {
    this.forget(windowId);
    const width = state["screenshot_width"];
    const height = state["screenshot_height"];
    if (state["screenshot_frame_valid"] === false || typeof width !== "number" || typeof height !== "number"
      || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) return;
    this.#sources.set(windowId, { pid, windowId, width, height });
    const first = this.#sources.keys().next().value;
    if (first !== undefined && this.#sources.size > 64) this.forget(first);
  }

  begin(windowId: number, pid: unknown): Source | undefined {
    this.#frame = undefined;
    const source = this.#sources.get(windowId);
    return source && (pid === undefined || pid === source.pid) ? source : undefined;
  }

  finish(source: Source, native: Dimensions, crop: ComputerZoomCrop, image: ComputerZoomImage): boolean {
    if (this.#sources.get(source.windowId) !== source || !Number.isSafeInteger(image.width) || image.width < 1 ||
      !Number.isSafeInteger(image.height) || image.height < 1) return false;
    const ratioX = source.width / native.width;
    const ratioY = source.height / native.height;
    this.#frame = {
      source, width: image.width, height: image.height, left: crop.left * ratioX, top: crop.top * ratioY,
      scaleX: crop.width * ratioX / image.width, scaleY: crop.height * ratioY / image.height
    };
    return true;
  }

  resolve(args: Args, drag: boolean): Record<string, unknown> | "zoom_context_missing" | "INVALID_ARGS" {
    const frame = this.#frame;
    if (!frame || args["pid"] !== frame.source.pid ||
      (args["window_id"] !== undefined && args["window_id"] !== frame.source.windowId)) return "zoom_context_missing";
    if (["element_token", "element_index", "target", "snapshot_id"].some(key => args[key] !== undefined)) return "INVALID_ARGS";
    const result: Record<string, unknown> = { ...args, window_id: frame.source.windowId };
    delete result["from_zoom"];
    for (const prefix of drag ? ["from_", "to_"] : [""]) {
      const x = args[prefix + "x"];
      const y = args[prefix + "y"];
      if (typeof x !== "number" || typeof y !== "number" || !(x >= 0 && x < frame.width && y >= 0 && y < frame.height)) {
        return "INVALID_ARGS";
      }
      result[prefix + "x"] = frame.left + x * frame.scaleX;
      result[prefix + "y"] = frame.top + y * frame.scaleY;
    }
    return result;
  }
}
