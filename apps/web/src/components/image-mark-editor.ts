import {
  acceptsImageMarkFill, fitImageMarks, imageMarkInks, imageMarkMaxStep, imageMarkMaxText, layoutImageMark,
  normalizeImageCropMark, normalizeImageMarks, pairedDraftAnnotationMaxPoints, pairedDraftAnnotationMaxStrokes, sameImageMarks,
  type ImageMark, type ImageMarkBox, type ImageMarkInk, type ImageMarkKind, type ImageMarkPoint
} from "@joko/contracts";

type Point = ImageMarkPoint;
type Tool = "select" | Exclude<ImageMarkKind, "crop">;
type Style = { ink: ImageMarkInk; size: 0 | 1 | 2; filled: boolean };
type Size = { width: number; height: number };
type Edit = { index: number; mark: ImageMark; text: string };
type Gesture = { start: Point; last: Point; mark: ImageMark; index: number; resize?: Point; fresh: boolean; shift: boolean };
export const markKeys = { select: "V", pen: "P", rect: "R", ellipse: "E", polygon: "G", line: "L", arrow: "A", step: "N", text: "T" } as const;
export const markTools = Object.keys(markKeys) as Tool[];
const preference = "joko.image.mark-tool.v1";
const bound = (n: number) => Math.min(1, Math.max(0, n));
function moved(mark: ImageMark, dx: number, dy: number): ImageMark {
  const x = mark.points.map(p => p.x), y = mark.points.map(p => p.y);
  const xShift = Math.min(1 - Math.max(...x), Math.max(-Math.min(...x), dx));
  const yShift = Math.min(1 - Math.max(...y), Math.max(-Math.min(...y), dy));
  return { ...mark, ...(mark.kind === "crop" ? { fitted: false } : {}),
    points: mark.points.map(p => ({ x: bound(p.x + xShift), y: bound(p.y + yShift) })) };
}

function constrained(start: Point, end: Point, size: Size, square: boolean): Point {
  const dx = (end.x - start.x) * size.width, dy = (end.y - start.y) * size.height;
  const angle = Math.round(Math.atan2(dy, dx) * 4 / Math.PI) * Math.PI / 4;
  const reach = Math.hypot(dx, dy), side = Math.max(Math.abs(dx), Math.abs(dy));
  const x = square ? Math.sign(dx || 1) * side : reach * Math.cos(angle);
  const y = square ? Math.sign(dy || 1) * side : reach * Math.sin(angle);
  const scale = Math.min(1, x ? (x < 0 ? -start.x : 1 - start.x) * size.width / x : 1,
    y ? (y < 0 ? -start.y : 1 - start.y) * size.height / y : 1);
  return { x: bound(start.x + scale * x / size.width), y: bound(start.y + scale * y / size.height) };
}

function corners(box: ImageMarkBox, size: Size): Point[] {
  return [box.x, box.x + box.width].flatMap(x => [box.y, box.y + box.height].map(y => ({ x: x / size.width, y: y / size.height })));
}
function styleMark(mark: ImageMark, style: Style): ImageMark {
  const { ink, size, filled } = style;
  const { ink: _ink, size: _size, filled: _filled, ...plain } = mark;
  return { ...plain, ...(ink === "red" ? {} : { ink }), ...(size === 1 ? {} : { size }),
    ...(filled && acceptsImageMarkFill(mark.kind ?? "pen") ? { filled: true } : {}) };
}

/** One lightbox owns one editor. History contains complete immutable edits, never a pointer sample. */
export class ImageMarkEditor {
  readonly original: readonly ImageMark[];
  marks: readonly ImageMark[];
  size: Size = { width: 1, height: 1 };
  screen: Size = this.size;
  tool: Tool = "pen";
  selected?: number;
  edit?: Edit;
  polygon: Point[] = [];
  hidden = false;
  limit = false;
  #style: Style = { ink: "red", size: 1, filled: false };
  #undo: (readonly ImageMark[])[] = [];
  #redo: (readonly ImageMark[])[] = [];
  #drag?: Gesture;
  #preview?: ImageMark;
  #peek?: number;
  #nudge?: { index: number; time: number };
  #render: () => void;
  #window: Window;

  constructor(initial: readonly ImageMark[], owner: Window, render: () => void) {
    this.original = this.marks = initial;
    this.#render = render;
    this.#window = owner;
    try {
      const saved = JSON.parse(owner.localStorage.getItem(preference) ?? "null") as (Style & { tool: Tool }) | null;
      if (saved && markTools.includes(saved.tool) && imageMarkInks.includes(saved.ink)
        && [0, 1, 2].includes(saved.size) && typeof saved.filled === "boolean") {
        this.tool = saved.tool;
        this.#style = { ink: saved.ink, size: saved.size, filled: saved.filled };
      }
    } catch { /* Per-window preferences are optional. */ }
  }

  get target() { return this.selected === undefined ? undefined : this.marks[this.selected]; }
  get style(): Style {
    const target = this.target;
    return target ? { size: target.size ?? 1, ink: target.ink ?? "red", filled: !!target.filled } : this.#style;
  }
  get canUndo() { return !!(this.#undo.length || this.marks.length || this.polygon.length); }
  get canRedo() { return !!this.#redo.length; }
  get cropped() { return this.marks.some(item => item.kind === "crop"); }
  get pending() { return !!(this.#drag || this.polygon.length || this.edit); }
  get changed() { return this.pending || !sameImageMarks(this.original, this.marks); }
  get display(): readonly ImageMark[] {
    if (this.hidden || this.#peek !== undefined) return [];
    if (this.#preview && this.#drag) return this.#replace(this.#drag.index, this.#preview);
    if (this.polygon.length) return [...this.marks, styleMark({ points: this.polygon }, this.#style)];
    return this.marks;
  }
  #remember() {
    try { this.#window.localStorage.setItem(preference, JSON.stringify({ tool: this.tool, ...this.#style })); } catch { /* optional */ }
  }
  #replace(index: number, value: ImageMark): ImageMark[] {
    return index < 0 ? [...this.marks, value] : this.marks.map((item, i) => i === index ? value : item);
  }
  #withCrop(marks: readonly ImageMark[]) {
    const ink = marks.filter(mark => mark.kind !== "crop");
    const crop = marks.find(mark => mark.kind === "crop");
    if (!ink.length) return [];
    if (!crop?.fitted) return marks;
    const updated = fitImageMarks(ink, this.size.width, this.size.height);
    return marks.map(item => item === crop && updated ? updated : item);
  }
  #save(next: readonly ImageMark[], selected?: number, merge = false) {
    const safe = normalizeImageMarks(this.#withCrop(next));
    if (!safe) { this.limit = true; this.#render(); return; }
    if (!sameImageMarks(this.marks, safe)) {
      if (!merge) {
        this.#undo.push(this.marks);
        if (this.#undo.length > pairedDraftAnnotationMaxStrokes) this.#undo.shift();
      }
      this.#redo = [];
      this.marks = safe;
    }
    this.#nudge = undefined;
    this.selected = selected;
    this.limit = this.hidden = false;
    this.#peek = undefined;
    this.#render();
  }

  reset() {
    this.marks = this.original;
    this.#undo = []; this.#redo = [];
    this.polygon = []; this.selected = this.edit = this.#peek = this.#nudge = undefined;
    this.limit = this.hidden = false;
    this.cancelContact();
    this.#render();
  }
  undo() {
    if (this.polygon.length) this.polygon = this.polygon.slice(0, -1);
    else if (this.canUndo) {
      this.#redo.push(this.marks);
      this.marks = this.#undo.pop() ?? this.#withCrop(this.marks.slice(0, -1));
    }
    this.#afterHistory();
  }
  redo() {
    if (!this.#redo.length) return;
    this.#undo.push(this.marks);
    this.marks = this.#redo.pop()!;
    this.#afterHistory();
  }
  #afterHistory() {
    this.selected = this.#nudge = this.#peek = undefined;
    this.hidden = this.limit = false;
    this.cancelContact();
    this.#render();
  }
  clear() { this.polygon = []; this.edit = undefined; this.#save([]); }
  remove() {
    if (this.selected !== undefined) this.#save(this.marks.filter((_, i) => i !== this.selected));
  }
  toggleCrop() {
    const ink = this.marks.filter(mark => mark.kind !== "crop");
    const crop = !this.cropped && fitImageMarks(ink, this.size.width, this.size.height);
    this.#save(crop ? [...ink, crop] : ink);
  }
  choose(tool: Tool) {
    if (this.edit) this.applyText();
    if (this.polygon.length) this.finishPolygon();
    this.selected = this.#nudge = undefined;
    this.tool = tool;
    this.#remember();
    this.#render();
  }
  restyle(value: Partial<Style>) {
    const style = { ...this.style, ...value };
    if (this.target && this.target.kind !== "crop") this.#save(this.#replace(this.selected!, styleMark(this.target, style)), this.selected);
    else { this.#style = style; this.#remember(); this.#render(); }
  }
  peek() { if (this.#peek === undefined && this.marks.length) { this.#peek = performance.now(); this.#render(); } }
  unpeek(blur = false) {
    if (this.#peek === undefined) return;
    if (!blur && performance.now() - this.#peek < 300) this.hidden = !this.hidden;
    this.#peek = undefined;
    this.#render();
  }
  toggleHidden() { this.hidden = !this.hidden; this.#render(); }

  #near(a: Point, b: Point, radius = 9): boolean {
    return Math.hypot((a.x - b.x) * this.screen.width, (a.y - b.y) * this.screen.height) <= radius;
  }
  #handle(index: number, at: Point) {
    const mark = this.marks[index];
    if (!mark || mark.kind === "text" || mark.kind === "step") return undefined;
    const { bounds } = layoutImageMark(mark, this.size.width, this.size.height);
    const all = corners(bounds, this.size);
    const corner = all.findIndex(p => this.#near(p, at));
    return corner < 0 ? undefined : all[3 - corner];
  }
  #pick(at: Point) {
    const x = at.x * this.size.width, y = at.y * this.size.height;
    const gap = 7 * this.size.width / this.screen.width;
    return this.marks.findLastIndex(mark => {
      if (mark.kind === "crop") return false;
      const { bounds: b } = layoutImageMark(mark, this.size.width, this.size.height);
      if (x < b.x - gap || y < b.y - gap || x > b.x + b.width + gap || y > b.y + b.height + gap) return false;
      if (mark.filled || mark.kind === "text" || mark.kind === "step") return true;
      if (mark.kind === "rect") return Math.min(Math.abs(x - b.x), Math.abs(y - b.y),
        Math.abs(x - b.x - b.width), Math.abs(y - b.y - b.height)) <= gap;
      if (mark.kind === "ellipse") {
        const r = Math.hypot(2 * (x - b.x) / b.width - 1, 2 * (y - b.y) / b.height - 1);
        return Math.abs(r - 1) * Math.min(b.width, b.height) / 2 <= gap;
      }
      return mark.points.some((p, i) => {
        const q = mark.points[i + 1] ?? (mark.kind === "polygon" ? mark.points[0]! : p);
        const dx = (q.x - p.x) * this.screen.width, dy = (q.y - p.y) * this.screen.height;
        const t = bound(((at.x - p.x) * this.screen.width * dx + (at.y - p.y) * this.screen.height * dy) / (dx * dx + dy * dy || 1));
        return this.#near(at, { x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
      });
    });
  }

  begin(at: Point, shift: boolean, double = false): boolean {
    if (this.edit) this.applyText();
    this.#nudge = this.#peek = undefined;
    this.hidden = this.limit = false;
    const crop = this.marks.findIndex(mark => mark.kind === "crop");
    const handle = this.#handle(crop, at);
    if (handle || this.tool === "select") {
      const resize = handle ?? this.#handle(this.selected ?? -1, at);
      const index = handle ? crop : resize ? this.selected! : this.#pick(at);
      this.selected = index < 0 ? undefined : index;
      this.#render();
      if (index < 0) return false;
      const mark = this.marks[index]!;
      if (double && mark.kind === "text") { this.editText(); return true; }
      this.#drag = { start: at, last: at, index, mark, resize, fresh: false, shift };
      return true;
    }
    this.selected = undefined;
    if (this.tool === "polygon") {
      if (this.polygon.length && (double || this.#near(at, this.polygon[0]!))) this.finishPolygon();
      else if (this.polygon.length < pairedDraftAnnotationMaxPoints) this.polygon = [...this.polygon, at];
      this.#render();
      return true;
    }
    const kind = this.tool;
    const step = kind === "step" ? Math.min(imageMarkMaxStep, 1 + Math.max(0, ...this.marks.map(m => m.step ?? 0))) : undefined;
    const mark = styleMark({ ...(kind === "pen" ? {} : { kind }), points: [at], ...(step ? { step } : {}) }, this.#style);
    this.#drag = { start: at, last: at, index: -1, mark, fresh: true, shift };
    if (kind === "pen" || kind === "step") this.#preview = mark;
    this.#render();
    return true;
  }
  move(at: Point, shift: boolean) {
    const drag = this.#drag;
    if (!drag) return;
    drag.shift = shift;
    drag.last = at;
    const { mark, start, resize } = drag;
    if (resize) {
      const to = shift ? constrained(resize, at, this.size, true) : at;
      const scale = (point: number, first: number, anchor: number, last: number) =>
        bound(Math.abs(first - anchor) < 1e-8 ? point : anchor + (point - anchor) * (last - anchor) / (first - anchor));
      this.#preview = { ...mark, ...(mark.kind === "crop" ? { fitted: false } : {}),
        points: mark.points.map(p => ({ x: scale(p.x, start.x, resize.x, to.x), y: scale(p.y, start.y, resize.y, to.y) })) };
      if (!(mark.kind === "crop" ? normalizeImageCropMark(this.#preview) : normalizeImageMarks([this.#preview]))) this.#preview = undefined;
    } else if (!drag.fresh || mark.kind === "step" || mark.kind === "text") {
      this.#preview = moved(mark, at.x - start.x, at.y - start.y);
    } else if (!mark.kind || mark.kind === "pen") {
      const points = this.#preview?.points ?? mark.points;
      const last = points.at(-1)!;
      if (Math.hypot(last.x - at.x, last.y - at.y) < 0.002) return;
      if (points.length >= pairedDraftAnnotationMaxPoints) { this.limit = true; this.#render(); return; }
      this.#preview = { ...mark, points: [...points, at] };
    } else {
      const to = shift ? constrained(start, at, this.size, mark.kind === "rect" || mark.kind === "ellipse") : at;
      const next = { ...mark, points: [start, to] };
      this.#preview = !this.#near(start, to, 3) && normalizeImageMarks([next]) ? next : undefined;
    }
    this.#render();
  }
  shift(active: boolean) {
    if (this.#drag && this.#drag.shift !== active) this.move(this.#drag.last, active);
  }
  finish() {
    const drag = this.#drag, mark = this.#preview;
    this.cancelContact();
    if (!drag) return;
    if (drag.fresh && drag.mark.kind === "text") {
      this.edit = { index: -1, mark: mark ?? drag.mark, text: "" };
    } else if (mark) {
      const selected = drag.fresh ? (mark.kind && mark.kind !== "pen" ? this.marks.length : undefined) : drag.index;
      this.#save(this.#replace(drag.index, mark), selected);
    }
    this.#render();
  }
  cancelContact() { this.#drag = this.#preview = undefined; }
  finishPolygon() {
    if (!this.polygon.length) return false;
    const points = this.polygon;
    this.polygon = [];
    if (points.length >= 3) this.#save([...this.marks, styleMark({ kind: "polygon", points }, this.#style)], this.marks.length);
    else this.#render();
    return true;
  }
  editText() {
    if (this.target?.kind !== "text") return false;
    this.edit = { index: this.selected!, mark: this.target, text: this.target.text ?? "" };
    this.#render();
    return true;
  }
  typeText(text: string) {
    if (!this.edit) return;
    this.edit = { ...this.edit, text: text.slice(0, imageMarkMaxText) };
    this.#render();
  }
  applyText() {
    if (!this.edit) return;
    const { index, text, mark } = this.edit;
    this.edit = undefined;
    if (text.trim()) this.#save(this.#replace(index, { ...mark, text }), index === -1 ? this.marks.length : index);
    else if (index >= 0) this.#save(this.marks.filter((_, i) => i !== index));
    this.#render();
  }
  escape() {
    if (this.edit) this.edit = undefined;
    else if (this.#drag) {
      if (this.#drag.fresh && !this.#drag.mark.kind) return false;
      this.cancelContact();
    }
    else if (this.polygon.length) this.polygon = [];
    else if (this.selected !== undefined) this.selected = undefined;
    else return false;
    this.#render();
    return true;
  }
  key(event: KeyboardEvent): boolean {
    const key = event.key.toLowerCase();
    if (event.altKey) return false;
    if (event.ctrlKey || event.metaKey) {
      if (key === "z") { if (event.shiftKey) this.redo(); else this.undo(); return true; }
      if (key === "y" && !event.metaKey && !event.shiftKey) { this.redo(); return true; }
      return false;
    }
    if (key === "shift") { this.shift(true); return false; }
    if (key === "escape") return this.escape();
    if (key === "enter" && !event.repeat) return this.finishPolygon() || this.editText();
    if (key === "delete" || key === "backspace") {
      if (this.polygon.length) this.undo(); else this.remove();
      return true;
    }
    if (this.selected !== undefined && this.target && ["arrowdown", "arrowup", "arrowleft", "arrowright"].includes(key)) {
      const distance = event.shiftKey ? 10 : 1;
      const dx = key === "arrowleft" ? -distance : key === "arrowright" ? distance : 0;
      const dy = key === "arrowup" ? -distance : key === "arrowdown" ? distance : 0;
      const index = this.selected, time = performance.now();
      this.#save(this.#replace(index, moved(this.target, dx / this.screen.width, dy / this.screen.height)), index,
        this.#nudge?.index === index && time - this.#nudge.time < 450);
      this.#nudge = { index, time };
      return true;
    }
    if (event.shiftKey || event.repeat) return false;
    const tool = markTools.find(t => markKeys[t].toLowerCase() === key), ink = imageMarkInks[Number(key) - 1];
    if (tool) this.choose(tool);
    else if (key === "h") this.peek();
    else if (ink) this.restyle({ ink });
    else if (key === "[" || key === "]") this.restyle({ size: Math.max(0, Math.min(2, this.style.size + (key === "[" ? -1 : 1))) as Style["size"] });
    else if (key === "f" && acceptsImageMarkFill(this.target?.kind ?? this.tool)) this.restyle({ filled: !this.style.filled });
    else return false;
    return true;
  }
}
