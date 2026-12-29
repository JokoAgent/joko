import type { AttachmentDraft } from "./model.js";
import { normalizeImageAnnotationStrokes, sameImageAnnotationStrokes, type ImageAnnotationStroke } from "./image-annotations.js";
import { paintMarkedImage } from "./components/ImageMarkLayer.js";
import { describeImageMarks, type MarkedImage } from "@joko/contracts";

/** Save vectors on the same original file, rejecting a replaced or edited draft. */
export function editImageAttachment(attachments: readonly AttachmentDraft[], source: AttachmentDraft, strokes: readonly ImageAnnotationStroke[]): readonly AttachmentDraft[] {
  const current = attachments.find(item => item.id === source.id);
  if (current === undefined || current.kind !== "image" || current.file !== source.file
    || !sameImageAnnotationStrokes(current.annotationStrokes, source.annotationStrokes)) throw new Error("The image draft has changed.");
  const annotationStrokes = normalizeImageAnnotationStrokes(strokes);
  if (annotationStrokes === null) throw new Error("The image annotations are invalid.");
  if (sameImageAnnotationStrokes(current.annotationStrokes, annotationStrokes)) return attachments;
  const { annotationStrokes: _previous, renderedAnnotation: _rendered, ...original } = current;
  return attachments.map(item => item === current ? { ...original, ...(annotationStrokes === undefined ? {} : { annotationStrokes }) } : item);
}

export async function materializeImageAttachment(attachment: AttachmentDraft, signal: AbortSignal, ownerDocument?: Document): Promise<File> {
  return (await renderImageInput(attachment, signal, ownerDocument)).file;
}

/** Snapshot membership before the first await. Finish every burn before the
 * first upload, releasing each decoded canvas before starting the next one. */
export async function renderAttachmentBatch(attachments: readonly AttachmentDraft[], signal: AbortSignal) {
  const prepared = [];
  for (const attachment of [...attachments]) {
    const { kind, file: original } = attachment;
    const result = await renderImageInput(attachment, signal);
    prepared.push({ kind, displayName: original.name, ...result });
  }
  signal.throwIfAborted();
  return prepared;
}

/** Burn only the captured send input. The editable draft and original bytes stay intact. */
async function renderImageInput(attachment: AttachmentDraft, signal: AbortSignal, ownerDocument?: Document):
Promise<{ file: File; annotation?: MarkedImage }> {
  signal.throwIfAborted();
  if (attachment.kind !== "image" || !attachment.annotationStrokes?.length) return { file: attachment.file };
  const strokes = normalizeImageAnnotationStrokes(attachment.annotationStrokes);
  if (strokes === null || strokes === undefined) throw new Error("The image annotations are invalid.");
  const sourceDocument = ownerDocument ?? document;
  const ownerWindow = sourceDocument.defaultView ?? window;
  const image = sourceDocument.createElement("img"), canvas = sourceDocument.createElement("canvas");
  const url = ownerWindow.URL.createObjectURL(attachment.file);
  let detach = (): void => {};
  try {
    await new Promise<void>((resolve, reject) => {
      const abort = (): void => reject(signal.reason);
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("Image decode failed."));
      signal.addEventListener("abort", abort, { once: true });
      detach = () => { signal.removeEventListener("abort", abort); image.onload = null; image.onerror = null; };
      image.src = url;
      if (signal.aborted) abort();
    });
    detach();
    signal.throwIfAborted();
    paintMarkedImage(canvas, image, strokes);
    const blob = await new Promise<Blob>((resolve, reject) => {
      const abort = (): void => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      detach = () => signal.removeEventListener("abort", abort);
      canvas.toBlob(result => result === null ? reject(new Error("Image encoding failed.")) : resolve(result), "image/png");
      if (signal.aborted) abort();
    });
    signal.throwIfAborted();
    const file = new ownerWindow.File([blob], `${attachment.file.name.replace(/\.[^.]+$/, "") || "image"}.png`, { type: "image/png", lastModified: attachment.file.lastModified });
    return { file, annotation: describeImageMarks(strokes, { width: image.naturalWidth, height: image.naturalHeight }) };
  } finally {
    detach();
    image.removeAttribute("src");
    ownerWindow.URL.revokeObjectURL(url);
    canvas.width = 0; canvas.height = 0;
  }
}
