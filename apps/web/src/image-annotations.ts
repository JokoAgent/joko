import { normalizeImageMarks, type ImageMark } from "@joko/contracts";
export { sameImageMarks as sameImageAnnotationStrokes, type ImageMarkPoint as ImageAnnotationPoint,
  type ImageMark as ImageAnnotationStroke } from "@joko/contracts";

/** Undefined is an unmarked image. Null rejects a malformed draft. */
export function normalizeImageAnnotationStrokes(value: unknown): readonly ImageMark[] | undefined | null {
  if (value === undefined) return undefined;
  const marks = normalizeImageMarks(value);
  return marks?.length === 0 ? undefined : marks;
}
