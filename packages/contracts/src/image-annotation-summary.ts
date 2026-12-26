import { imageMarkCrop, layoutImageMark } from "./image-mark-layout.js";
import { isStyledImageMark, type ImageMark } from "./image-marks.js";

export interface MarkedRegion {
  x0: number; y0: number; x1: number; y1: number;
  labels: string[];
}

export interface MarkedImage {
  regions: MarkedRegion[];
  crop?: MarkedRegion;
}

const maxRegions = 20;
const maxPlain = 6;
const mergeDistance = 0.02;
const clamp = (n: number) => Math.min(1, Math.max(0, n));
const rounded = (n: number) => Math.round(clamp(n) * 100) / 100;

function compactLabel(label: string): string {
  const clean = label.replace(/[\s"\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/gu, " ").trim();
  const chars = Array.from(clean);
  return chars.length <= 60 ? clean : chars.slice(0, 59).join("") + "…";
}

function cleanRegion(region: MarkedRegion): MarkedRegion {
  return { x0: rounded(region.x0), y0: rounded(region.y0), x1: rounded(region.x1), y1: rounded(region.y1),
    labels: region.labels.map(compactLabel).filter(Boolean) };
}

/** Decode untrusted input into data only. Do not copy protobuf fields, draw
 * commands, source bytes, markup, or a client-authored prompt into the queue. */
export function readMarkedImage(value: unknown): MarkedImage | undefined {
  const record = (item: unknown): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item);
  const coordinate = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
  function region(r: unknown): MarkedRegion | undefined {
    if (!record(r)) return;
    const { x0, y0, x1, y1, labels } = r;
    if (!coordinate(x0) || !coordinate(y0) || !coordinate(x1) || !coordinate(y1) || x0 > x1 || y0 > y1
      || !Array.isArray(labels) || labels.length > 4 || labels.some(item => typeof item !== "string" || item.length > 1000)) return;
    return cleanRegion({ x0, y0, x1, y1, labels });
  }
  if (!record(value) || !Array.isArray(value["regions"]) || value["regions"].length > maxRegions) return;
  const regions: MarkedRegion[] = [];
  let plain = 0;
  for (const raw of value["regions"]) {
    const next = region(raw);
    if (!next || (!next.labels.length && ++plain > maxPlain)) return;
    regions.push(next);
  }
  if (value["crop"] === undefined) return { regions };
  const crop = region(value["crop"]);
  if (!crop || crop.labels.length) return;
  return { regions, crop };
}

function mergeRegions(regions: MarkedRegion[]): MarkedRegion[] {
  // Overlaps may form a chain. A number or label must keep its own identity.
  for (;;) {
    const grouped: MarkedRegion[] = [];
    for (const item of regions) {
      const match = grouped.find(other => (!other.labels.length || !item.labels.length)
        && Math.max(other.x0 - item.x1, item.x0 - other.x1, other.y0 - item.y1, item.y0 - other.y1) <= mergeDistance);
      if (!match) { grouped.push(item); continue; }
      match.x0 = Math.min(match.x0, item.x0); match.x1 = Math.max(match.x1, item.x1);
      match.y0 = Math.min(match.y0, item.y0); match.y1 = Math.max(match.y1, item.y1);
      if (item.labels.length) match.labels = item.labels;
    }
    if (grouped.length === regions.length) break;
    regions = grouped;
  }
  const labeled = regions.filter(r => r.labels.length).slice(0, maxRegions);
  const area = (r: MarkedRegion) => (r.x1 - r.x0) * (r.y1 - r.y0);
  const plain = regions.filter(r => !r.labels.length);
  if (labeled.length || plain.length > maxPlain) plain.sort((a, b) => area(b) - area(a));
  return [...labeled, ...plain.slice(0, Math.max(0, maxPlain - labeled.length))]
    .map(cleanRegion).sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
}

/** Use the exact source dimensions used for painting. Older mobile freehand
 * drafts have normalized points and do not need source dimensions. */
export function describeImageMarks(marks: readonly ImageMark[], source?: { width: number; height: number }): MarkedImage {
  const styled = marks.some(isStyledImageMark);
  const size = source && Number.isSafeInteger(source.width) && source.width > 0
    && Number.isSafeInteger(source.height) && source.height > 0 ? source : undefined;
  const crop = size ? imageMarkCrop(marks, size.width, size.height) : undefined;
  const rawCrop = marks.find(m => m.kind === "crop");
  const pointsBox = (mark: ImageMark) => {
    const xs = mark.points.map(p => p.x), ys = mark.points.map(p => p.y);
    return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
  };
  const frame = crop && size ? { x0: crop.x / size.width, x1: (crop.x + crop.width) / size.width,
    y0: crop.y / size.height, y1: (crop.y + crop.height) / size.height }
    : rawCrop ? pointsBox(rawCrop) : { x0: 0, x1: 1, y0: 0, y1: 1 };
  const x = (n: number) => clamp((n - frame.x0) / (frame.x1 - frame.x0));
  const y = (n: number) => clamp((n - frame.y0) / (frame.y1 - frame.y0));
  const regions: MarkedRegion[] = [];
  for (const mark of marks) {
    if (mark.kind === "crop") continue;
    const box = styled && size ? layoutImageMark(mark, size.width, size.height).bounds : undefined;
    const r = box && size ? { x0: box.x / size.width, y0: box.y / size.height,
      x1: (box.x + box.width) / size.width, y1: (box.y + box.height) / size.height } : pointsBox(mark);
    if (r.x1 < frame.x0 || r.y1 < frame.y0 || r.x0 > frame.x1 || r.y0 > frame.y1) continue;
    const label = mark.kind === "step" ? String(mark.step) : mark.kind === "text" ? compactLabel(mark.text ?? "") : "";
    regions.push({ x0: x(r.x0), x1: x(r.x1), y0: y(r.y0), y1: y(r.y1), labels: label ? [label] : [] });
  }
  return { regions: mergeRegions(regions), ...(rawCrop ? { crop: cleanRegion({ ...frame, labels: [] }) } : {}) };
}
