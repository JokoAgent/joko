type Point = { x: number; y: number };
type Size = { width: number; height: number };
type Tool = "pen" | "outline" | "ellipse" | "line" | "arrow" | "highlight" | "text" | "step" | "mosaic" | "blur";
export interface RegionMark {
  readonly tool: Tool;
  readonly color: string;
  readonly size: 0 | 1 | 2;
  readonly scale: number;
  readonly points: readonly Point[];
  readonly label: string;
}

const sizes: Partial<Record<Tool, [number, number, number]>> = {
  text: [16, 22, 30], step: [11, 14, 18], highlight: [12, 18, 26], mosaic: [6, 10, 16], blur: [4, 8, 14]
};
export const markSize = (mark: RegionMark) => (sizes[mark.tool] ?? [2, 4, 6] as const)[mark.size] * mark.scale;
export const nextStep = (marks: readonly RegionMark[]) =>
  1 + marks.reduce((n, mark) => mark.tool === "step" ? Math.max(n, Number(mark.label)) : n, 0);

export function offsetMark(mark: RegionMark, dx: number, dy: number): RegionMark {
  return { ...mark, points: mark.points.map(p => ({ x: p.x + dx, y: p.y + dy })) };
}

/** Constrain on the source pixel grid. The display and crop can have different aspect ratios. */
export function snapEnd(tool: Tool, start: Point, end: Point, { width, height }: Size): Point {
  let dx = (end.x - start.x) * width, dy = (end.y - start.y) * height;
  if (tool === "arrow" || tool === "line") {
    const angle = Math.round(Math.atan2(dy, dx) * 4 / Math.PI) * Math.PI / 4;
    const length = Math.hypot(dx, dy);
    dx = Math.cos(angle) * length;
    dy = Math.sin(angle) * length;
  } else {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    dx = Math.sign(dx || 1) * side;
    dy = Math.sign(dy || 1) * side;
  }
  return { x: start.x + dx / width, y: start.y + dy / height };
}

export function markBounds(mark: RegionMark, { width, height }: Size, measure: (line: string, fontSize: number) => number) {
  const size = markSize(mark);
  const a = mark.points[0]!;
  if (mark.tool === "text") {
    const lines = mark.label.split("\n");
    return { left: a.x * width, top: a.y * height, right: a.x * width + Math.max(...lines.map(line => measure(line, size))),
      bottom: a.y * height + size * 1.25 * lines.length };
  }
  const pad = mark.tool === "step" ? size : mark.tool === "pen" || mark.tool === "highlight" ? size / 2 : 0;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const point of mark.points) {
    left = Math.min(left, point.x * width - pad);
    top = Math.min(top, point.y * height - pad);
    right = Math.max(right, point.x * width + pad);
    bottom = Math.max(bottom, point.y * height + pad);
  }
  return { left, top, right, bottom };
}

export function hitMark(mark: RegionMark, point: Point, image: Size, scale: number,
  measure: (line: string, fontSize: number) => number) {
  const { width, height } = image;
  const x = point.x * width, y = point.y * height;
  const { left, right, top, bottom } = markBounds(mark, image, measure);
  const edge = Math.min(x - left, right - x, y - top, bottom - y);
  if (["mosaic", "blur", "text", "step"].includes(mark.tool)) return edge >= -2 * scale;
  const tolerance = 6 * scale + markSize(mark) / 2;
  if (edge < -tolerance) return false;
  if (mark.tool === "outline") return edge <= tolerance;
  if (mark.tool === "ellipse") {
    const rx = (right - left) / 2, ry = (bottom - top) / 2;
    if (rx < 1 || ry < 1) return true;
    return Math.abs(Math.hypot((x - left) / rx - 1, (y - top) / ry - 1) - 1) * Math.min(rx, ry) <= tolerance;
  }
  return mark.points.some((b, i) => {
    const a = mark.points[Math.max(0, i - 1)]!;
    const dx = (b.x - a.x) * width, dy = (b.y - a.y) * height;
    const px = x - a.x * width, py = y - a.y * height;
    const t = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(px - t * dx, py - t * dy) <= tolerance;
  });
}

/** Only edits create history entries. A new crop changes coordinates in all versions at once. */
export function markHistory() {
  type Snapshot = readonly RegionMark[];
  let list: Snapshot[] = [[]], index = 0;
  return {
    get marks() { return list[index]!; },
    get canUndo() { return index > 0; },
    get canRedo() { return index + 1 < list.length; },
    commit(next: Snapshot) {
      list.length = index + 1;
      list.push(next);
      if (list.length > 101) list.shift();
      index = list.length - 1;
    },
    undo() { if (index > 0) index--; },
    redo() { if (index < list.length - 1) index++; },
    clear() { list = [[]]; index = 0; },
    remap(transform: (point: Point) => Point) {
      const changed = new Map<RegionMark, RegionMark>();
      list = list.map(snapshot => snapshot.map(mark => {
        if (!changed.has(mark)) changed.set(mark, { ...mark, points: mark.points.map(transform) });
        return changed.get(mark)!;
      }));
    }
  };
}
