import type { ImageMark, ImageMarkInk, ImageMarkPoint } from "./image-marks.js";

export interface ImageMarkBox { x: number; y: number; width: number; height: number }
export interface ImageMarkGlyph {
  readonly x: number; readonly y: number; readonly text: string; readonly size: number; readonly center: boolean;
}
export interface ImageMarkShape {
  readonly path?: string;
  readonly glyph?: ImageMarkGlyph;
  readonly stroke?: string;
  readonly width?: number;
  readonly fill?: string;
  readonly opacity?: number;
}
export interface ImageMarkLayout {
  readonly bounds: ImageMarkBox;
  readonly shapes: ImageMarkShape[];
}

// These are the user's drawing inks, independent of the application's accent color.
export const imageMarkColors: Readonly<Record<ImageMarkInk, string>> = {
  red: "#ff3b30", green: "#169a45", yellow: "#ffcc00", blue: "#007aff", black: "#151515", white: "#ffffff"
};
export function imageMarkPenWidth(width: number, height: number): number {
  return Math.min(24, Math.max(4, Math.round(Math.min(width, height) * 0.005)));
}

function envelope(points: readonly ImageMarkPoint[]): ImageMarkBox {
  let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
  for (const point of points) {
    x = Math.min(x, point.x); y = Math.min(y, point.y);
    right = Math.max(right, point.x); bottom = Math.max(bottom, point.y);
  }
  return { x, y, width: right - x, height: bottom - y };
}
function oval(x: number, y: number, rx: number, ry: number): string {
  return `M${x - rx} ${y}a${rx} ${ry} 0 1 1 ${rx * 2} 0a${rx} ${ry} 0 1 1 ${-rx * 2} 0Z`;
}

function wrapLabel(text: string, units: number): { lines: string[]; width: number } {
  const lines: string[] = [];
  let width = 0;
  for (const part of text.split(/\r\n?|\n/u)) {
    let line = "", used = 0;
    for (const char of part) {
      const advance = /[\u0000-\u00ff]/u.test(char) ? 0.62 : 1;
      if (line && used + advance > units) { lines.push(line); line = ""; used = 0; }
      line += char;
      used += advance;
      width = Math.max(width, used);
    }
    lines.push(line);
  }
  return { lines, width };
}

/** SVG preview, Canvas output and selection all consume the same pixel geometry. */
export function layoutImageMark(mark: ImageMark, width: number, height: number): ImageMarkLayout {
  const points = mark.points.map(p => ({ x: p.x * width, y: p.y * height }));
  const a = points[0]!, b = points.at(-1)!;
  const bounds = envelope(points);
  if (mark.kind === "crop") return { bounds, shapes: [] };
  const level = mark.size ?? 1, ink = mark.ink ?? "red", color = imageMarkColors[ink];
  const halo = ink === "white" || ink === "yellow" ? "rgba(0,0,0,0.82)" : "rgba(255,255,255,0.9)";
  const base = imageMarkPenWidth(width, height);
  const line = base * (level + 1) / 2;
  const unit = Math.max(base / 4, Math.min(Math.max(width, height) / 1100, Math.min(width, height) / 440));
  const shapes: ImageMarkShape[] = [];
  if (mark.kind === "step") {
    const radius = [11, 14, 18][level]! * unit, text = String(mark.step ?? 1);
    const size = radius * (text.length === 3 ? 0.8 : text.length === 2 ? 1.02 : 1.2);
    const x = Math.min(Math.max(a.x, radius), Math.max(width - radius, width / 2));
    const y = Math.min(Math.max(a.y, radius), Math.max(height - radius, height / 2));
    return { bounds: { x: x - radius, y: y - radius, width: 2 * radius, height: 2 * radius }, shapes: [
      { path: oval(x, y, radius, radius), fill: color, stroke: halo, width: base / 2 },
      { glyph: { x, y: y + size * 0.35, text, size, center: true }, fill: ink === "yellow" || ink === "white" ? "#151515" : "#ffffff" }
    ] };
  }
  if (mark.kind === "text") {
    const size = [16, 22, 30][level]! * unit, gap = size * 0.2;
    const wrapped = wrapLabel(mark.text ?? "", Math.max(2, (width - 2 * gap) / size));
    const w = size * wrapped.width, h = wrapped.lines.length * size * 1.25;
    const x = Math.max(gap, Math.min(a.x, width - gap - w)), y = Math.max(gap, Math.min(a.y, height - gap - h));
    wrapped.lines.forEach((text, i) => shapes.push({
      glyph: { text, size, x, y: y + size * (1 + 1.25 * i), center: false }, fill: color, stroke: halo, width: 0.24 * size
    }));
    return { bounds: { x, y, width: w, height: h }, shapes };
  }
  const { x, y, width: w, height: h } = bounds;
  let path: string, head: string | undefined;
  switch (mark.kind) {
    case "ellipse": path = oval(x + w / 2, y + h / 2, w / 2, h / 2); break;
    case "rect": path = `M${x} ${y}h${w}v${h}h${-w}Z`; break;
    case "arrow": {
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      const dx = (b.x - a.x) / (length || 1), dy = (b.y - a.y) / (length || 1);
      const tip = Math.min(length, 5 * line), half = tip * 0.46;
      const endX = b.x - dx * tip, endY = b.y - dy * tip;
      head = `M${b.x} ${b.y}L${endX - dy * half} ${endY + dx * half}L${endX + dy * half} ${endY - dx * half}Z`;
      path = `M${a.x} ${a.y}L${endX} ${endY}`;
      break;
    }
    case undefined:
    case "pen":
      path = points.map((point, i) => `${i ? "L" : "M"} ${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join(" ");
      if (points.length === 1) path += ` L ${(a.x + 0.1).toFixed(1)} ${a.y.toFixed(1)}`;
      break;
    default:
      path = "M" + points.map(p => `${p.x} ${p.y}`).join("L") + (points.length === 1 ? "l0.1 0" : mark.kind === "polygon" ? "Z" : "");
  }
  if (mark.filled) shapes.push({ path, fill: color, opacity: 0.22 });
  shapes.push({ path, stroke: halo, width: Math.round(line * 1.8) });
  if (head) shapes.push({ path: head, fill: halo, stroke: halo, width: line * 0.8 });
  shapes.push({ path, stroke: color, width: line });
  if (head) shapes.push({ path: head, fill: color });
  return { bounds, shapes };
}

export function imageMarkCrop(marks: readonly ImageMark[], width: number, height: number): ImageMarkBox | undefined {
  const mark = marks.find(item => item.kind === "crop");
  if (!mark) return undefined;
  const { bounds } = layoutImageMark(mark, width, height);
  const x = Math.floor(bounds.x), y = Math.floor(bounds.y);
  const right = Math.min(width, Math.ceil(bounds.x + bounds.width)), bottom = Math.min(height, Math.ceil(bounds.y + bounds.height));
  if (x >= right || y >= bottom) throw new Error("The crop has no pixels.");
  return { x, y, width: right - x, height: bottom - y };
}

export function fitImageMarks(marks: readonly ImageMark[], width: number, height: number): ImageMark | undefined {
  const corners = marks.filter(mark => mark.kind !== "crop").flatMap(mark => {
    const { bounds: box } = layoutImageMark(mark, width, height);
    return [{ x: box.x, y: box.y }, { x: box.x + box.width, y: box.y + box.height }];
  });
  if (!corners.length || width <= 0 || height <= 0) return undefined;
  const box = envelope(corners);
  const padding = Math.max(48, 0.06 * Math.max(width, height));
  const axis = (start: number, length: number, limit: number) => {
    const span = Math.min(limit, Math.max(320, length + 2 * padding));
    const edge = Math.max(0, Math.min(limit - span, start + (length - span) / 2));
    return [Math.floor(edge) / limit, Math.min(limit, Math.ceil(edge + span)) / limit] as const;
  };
  const [x0, x1] = axis(box.x, box.width, width), [y0, y1] = axis(box.y, box.height, height);
  return { kind: "crop", fitted: true, points: [{ x: x0, y: y0 }, { x: x1, y: y1 }] };
}
