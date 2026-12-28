import type { PixelBounds as Bounds } from "./region-capture-geometry.js";

type Point = { x: number; y: number };
type HitRegion = { parent: number; bounding?: readonly Bounds[]; input?: readonly Bounds[] };
type WindowRegion = { bounds: Bounds; children: readonly Bounds[]; regions?: readonly HitRegion[] };
type Elements = { index: number; children: readonly Bounds[]; preferred?: Bounds };
type Inspect = (x: number, y: number) => Promise<Elements | undefined>;

const full = { left: 0, top: 0, right: 1, bottom: 1 };
const area = (rect: Bounds) => (rect.right - rect.left) * (rect.bottom - rect.top);
const same = (a: Bounds, b: Bounds) =>
  a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
const contains = (rect: Bounds, point: Point) => point.x >= rect.left && point.x < rect.right
  && point.y >= rect.top && point.y < rect.bottom;
const hit = (bounds: Bounds, region: HitRegion | undefined, point: Point) => contains(bounds, point)
  && (!region?.bounding || region.bounding.some(rect => contains(rect, point)))
  && (!region?.input || region.input.some(rect => contains(rect, point)));

// X11 siblings are in front-to-back, depth-first order. Once a sibling
// accepts the point, only its descendants may refine the chosen rectangle.
function hitChildren(window: WindowRegion, point: Point) {
  const { regions, children } = window;
  if (!regions) return children;
  let parent = 0;
  return children.filter((bounds, index) => {
    const region = regions[index + 1];
    if (region?.parent !== parent || !hit(bounds, region, point)) return false;
    parent = index + 1;
    return true;
  });
}

export class WindowSelection {
  private candidates: Bounds[] = [];
  private index = 0;
  private wheelDelta = 0;
  private lastWheel = -Infinity;
  private stepped = false;
  private point: Point | undefined;
  private pending: Point | undefined;
  private hit: Elements | undefined;
  private windowIndex = -1;
  private choice = false;
  private inspecting = false;
  constructor(private readonly windows: readonly WindowRegion[] = [], private readonly inspect?: Inspect,
    private readonly paint?: () => void) {}

  get current() { return this.candidates[this.index]; }

  clear() {
    this.hold();
    this.hit = undefined;
    this.candidates = [];
    this.index = this.wheelDelta = 0;
    this.lastWheel = -Infinity;
    this.stepped = false;
    this.choice = false;
  }

  hold() {
    this.point = this.pending = undefined;
  }

  move(point: Point, inspect = true) {
    if (point.x === this.point?.x && point.y === this.point.y) return false;
    const index = this.windows.findIndex(candidate => hit(candidate.bounds, candidate.regions?.[0], point));
    if (this.windowIndex !== index) {
      this.clear();
      this.windowIndex = index;
    }
    this.point = point;
    const changed = this.update(point, index);
    this.pending = inspect && index >= 0 && this.inspect ? point : undefined;
    if (this.pending && !this.inspecting) void this.refine();
    return changed;
  }

  private async refine() {
    this.inspecting = true;
    try {
      while (this.pending && this.inspect) {
        const point = this.pending;
        this.pending = undefined;
        const result = await this.inspect(point.x, point.y).catch(() => undefined);
        if (this.point !== point) continue;
        const index = this.windowIndex;
        this.hit = result?.index === index ? result : undefined;
        if (this.update(point, index)) this.paint?.();
      }
    } finally { this.inspecting = false; }
  }

  private update(point: Point, index: number) {
    const top = this.windows[index];
    const choices = top ? [...[...hitChildren(top, point), ...(this.hit?.children ?? [])]
      .filter(rect => contains(rect, point)).sort((a, b) => area(a) - area(b)), top.bounds, full]
      : [full];
    const unique = choices.filter((rect, i) => !choices.slice(0, i).some(candidate => same(candidate, rect)));
    const previous = this.current;
    const preferred = this.hit?.preferred;
    const retained = previous && this.choice ? unique.findIndex(rect => same(rect, previous)) : -1;
    if (retained < 0) this.choice = false;
    this.candidates = unique;
    this.index = retained >= 0 ? retained : preferred ? Math.max(0, unique.findIndex(rect => same(rect, preferred))) : 0;
    return !previous || !same(previous, this.current!);
  }

  wheel(event: Pick<WheelEvent, "deltaY" | "deltaMode" | "timeStamp"> & { wheelDeltaY?: number }) {
    const precise = event.deltaMode === 0 && (event.wheelDeltaY
      ? event.wheelDeltaY === -3 * event.deltaY : !Number.isInteger(event.deltaY));
    if (event.timeStamp - this.lastWheel > 220) {
      this.stepped = false;
      this.wheelDelta = 0;
    }
    this.lastWheel = event.timeStamp;
    if (!this.current || (precise && this.stepped)) return;
    this.wheelDelta += event.deltaY * (event.deltaMode ? 60 : 1);
    if (Math.abs(this.wheelDelta) < 60) return;
    const step = this.wheelDelta > 0 ? -1 : 1;
    this.choice = true;
    this.index = Math.max(0, Math.min(this.index + step, this.candidates.length - 1));
    this.stepped = precise;
    this.wheelDelta = 0;
  }
}
