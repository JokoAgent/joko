import type { ImageAnnotationStroke } from "./image-annotations.js";

export interface EditableImageSource {
  readonly original: File;
  readonly strokes: readonly ImageAnnotationStroke[];
}

export type ImageToChat = (rendered: File, editable?: EditableImageSource) => void | Promise<void>;

export interface FileAttachmentInsertion {
  readonly id: number;
  readonly sessionId: string;
  readonly file: File;
  readonly annotationStrokes?: readonly ImageAnnotationStroke[];
}

/** Route-transition fence for one-shot Files image-lightbox attachments. */
export function fileAttachmentInsertionFor(
  id: number,
  activeSessionId: string | undefined,
  producerSessionId: string,
  rendered: File,
  editable?: EditableImageSource
): FileAttachmentInsertion | undefined {
  if (!Number.isSafeInteger(id) || id < 1 || activeSessionId !== producerSessionId) return undefined;
  const file = editable?.original ?? rendered;
  if (!(file instanceof File) || !file.type.toLocaleLowerCase().startsWith("image/")) return undefined;
  return { id, sessionId: producerSessionId, file, ...(editable ? { annotationStrokes: editable.strokes } : {}) };
}
