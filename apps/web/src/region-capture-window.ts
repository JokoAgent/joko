import type { PixelBounds as Bounds } from "./region-capture-geometry.js";

type Point = { x: number; y: number };
type WindowRegion = { bounds: Bounds; children: readonly Bounds[] };

const full = { left: 0, top: 0, right: 1, bottom: 1 };
const area = (rect: Bounds) => (rect.right - rect.left) * (rect.bottom - rect.top);
const contains = (rect: Bounds, point: Point) => point.x >= rect.left && point.x < rect.right
  && point.y >= rect.top && point.y < rect.bottom;

export class WindowSelection {
  private candidates: Bounds[] = [];
  private index = 0;
  private wheelDelta = 0;
  private lastWheel = -Infinity;
  private stepped = false;
  constructor(private readonly windows: readonly WindowRegion[] = []) {}

  get current() { return this.candidates[this.index]; }

  clear() {
    this.candidates = [];
    this.index = this.wheelDelta = 0;
    this.lastWheel = -Infinity;
    this.stepped = false;
  }

  move(point: Point) {
    const top = this.windows.find(candidate => contains(candidate.bounds, point));
    const choices = top ? [...top.children.filter(rect => contains(rect, point)).sort((a, b) => area(a) - area(b)), top.bounds, full]
      : [full];
    const unique = choices.filter((rect, index) => !choices.slice(0, index).some(candidate =>
      candidate.left === rect.left && candidate.top === rect.top && candidate.bottom === rect.bottom && candidate.right === rect.right));
    const previous = this.current;
    if (unique[0] !== this.candidates[0]) this.clear();
    const retained = this.current && unique.indexOf(this.current);
    this.candidates = unique;
    this.index = Math.max(0, retained ?? 0);
    return previous !== this.current;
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
    this.index = Math.max(0, Math.min(this.index + step, this.candidates.length - 1));
    this.stepped = precise;
    this.wheelDelta = 0;
  }
}
