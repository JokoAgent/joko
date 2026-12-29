/** Editable marks use the original image as the coordinate system, even when cropped. */
export interface ImageMarkPoint { readonly x: number; readonly y: number }
export const imageMarkKinds = ["pen", "rect", "ellipse", "polygon", "line", "arrow", "step", "text", "crop"] as const;
export type ImageMarkKind = typeof imageMarkKinds[number];
export const imageMarkInks = ["red", "yellow", "green", "blue", "black", "white"] as const;
export type ImageMarkInk = typeof imageMarkInks[number];
export interface ImageMark {
  readonly points: readonly ImageMarkPoint[];
  readonly kind?: ImageMarkKind;
  readonly ink?: ImageMarkInk;
  readonly size?: 0 | 1 | 2;
  readonly filled?: boolean;
  readonly text?: string;
  readonly step?: number;
  readonly fitted?: boolean;
}

export const pairedDraftAnnotationMaxStrokes = 256;
export const pairedDraftAnnotationMaxPoints = 8_192;
export const imageMarkMaxText = 500;
export const imageMarkMaxStep = 999;
export function isStyledImageMark(mark: {
  kind?: unknown; ink?: unknown; size?: unknown; filled?: unknown; text?: unknown; step?: unknown; fitted?: unknown;
}): boolean {
  return mark.kind !== undefined || mark.ink !== undefined || mark.size !== undefined || mark.filled !== undefined
    || mark.text !== undefined || mark.step !== undefined || mark.fitted !== undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function acceptsImageMarkFill(kind: string): boolean {
  return kind === "rect" || kind === "ellipse" || kind === "polygon";
}

/** Validate the complete mark list before storing, previewing or rendering. Never turn
 * an unknown shape into a freehand line or silently ignore an invalid crop. */
export function normalizeImageMarks(value: unknown): ImageMark[] | null {
  const marks = normalizeMarkList(value);
  return marks?.length === 1 && marks[0]?.kind === "crop" ? null : marks;
}

/** A crop handle or an export's bounds are geometry only. They do not form
 * a complete set of editable marks without the associated ink. */
export function normalizeImageCropMark(value: unknown): ImageMark | null {
  const mark = normalizeMarkList([value])?.[0];
  return mark?.kind === "crop" ? mark : null;
}

function normalizeMarkList(value: unknown): ImageMark[] | null {
  if (!Array.isArray(value) || value.length > pairedDraftAnnotationMaxStrokes) return null;
  let count = 0, cropped = false;
  const marks: ImageMark[] = [];
  for (const raw of value as readonly unknown[]) {
    if (!isRecord(raw) || !Array.isArray(raw.points) || raw.points.length === 0) return null;
    count += raw.points.length;
    if (count > pairedDraftAnnotationMaxPoints) return null;
    const points: ImageMarkPoint[] = [];
    for (const point of raw.points as readonly unknown[]) {
      if (!isRecord(point)) return null;
      const { x, y } = point;
      if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)
        || x < 0 || y < 0 || x > 1 || y > 1) return null;
      points.push({ x, y });
    }
    const kind = raw.kind === undefined ? "pen" : imageMarkKinds.find(item => item === raw.kind);
    const ink = raw.ink === undefined ? "red" : imageMarkInks.find(item => item === raw.ink);
    const { size, step, filled, text, fitted } = raw;
    if (!kind || !ink || size !== undefined && size !== 0 && size !== 1 && size !== 2
      || filled !== undefined && (typeof filled !== "boolean" || !acceptsImageMarkFill(kind))
      || fitted !== undefined && (typeof fitted !== "boolean" || kind !== "crop")
      || kind !== "text" && text !== undefined || kind !== "step" && step !== undefined) return null;
    if (kind === "text" || kind === "step") {
      if (points.length !== 1) return null;
      if (kind === "text" && (typeof text !== "string" || !text.trim() || text.length > imageMarkMaxText
        || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u.test(text))) return null;
      if (kind === "step" && (typeof step !== "number" || !Number.isInteger(step) || step < 1 || step > imageMarkMaxStep)) return null;
    } else if (kind === "polygon") {
      if (points.length < 3) return null;
    } else if (kind !== "pen") {
      if (points.length !== 2) return null;
      const a = points[0]!, b = points[1]!;
      if (a.x === b.x && a.y === b.y || (kind === "crop" || kind === "ellipse" || kind === "rect") && (a.x === b.x || a.y === b.y)) return null;
      if (kind === "crop") {
        if (cropped || raw.ink !== undefined || size !== undefined) return null;
        cropped = true;
      }
    }
    marks.push({ points, ...(kind === "pen" ? {} : { kind }), ...(ink === "red" ? {} : { ink }),
      ...(size === 0 || size === 2 ? { size } : {}), ...(filled === true ? { filled } : {}),
      ...(fitted === true ? { fitted } : {}), ...(typeof step === "number" ? { step } : {}), ...(typeof text === "string" ? { text } : {}) });
  }
  return marks;
}

export function sameImageMarks(left: readonly ImageMark[] = [], right: readonly ImageMark[] = []): boolean {
  return left.length === right.length && left.every((mark, i) => {
    const other = right[i]!;
    return (mark.kind ?? "pen") === (other.kind ?? "pen") && (mark.ink ?? "red") === (other.ink ?? "red")
      && (mark.size ?? 1) === (other.size ?? 1) && !!mark.filled === !!other.filled && !!mark.fitted === !!other.fitted
      && mark.step === other.step && mark.text === other.text && mark.points.length === other.points.length
      && mark.points.every(({ x, y }, j) => x === other.points[j]?.x && y === other.points[j]?.y);
  });
}
