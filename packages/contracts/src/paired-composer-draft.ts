import { create, equals, toBinary } from "@bufbuild/protobuf";
import { ComposerDraftFileSchema, ComposerDraftSpanSchema, PairedComposerDraftSchema, type ComposerDraftFile, type PairedComposerDraft } from "./gen/joko/v1/composer_draft_pb.js";
import { isTaskMessageReferenceAnchor } from "./message-reference.js";

export const pairedDraftFileCount = 20;
export const pairedDraftFileBytes = 20 * 1024 * 1024;
export const pairedDraftWireBytes = pairedDraftFileBytes + 1024 * 1024;

export function appendPairedDraftText(body: PairedComposerDraft, text: string): void {
  if (!text) return;
  const last = body.spans.at(-1)?.value;
  if (last?.case === "text") last.value += text;
  else body.spans.push(create(ComposerDraftSpanSchema, { value: { case: "text", value: text } }));
}

export class LocalOnlyDraft extends Error {}

export function composerDraftFileDigest(file: ComposerDraftFile, digest: (bytes: Uint8Array) => string): string {
  return digest(toBinary(ComposerDraftFileSchema, file, { writeUnknownFields: false }));
}

export function checkPairedDraftRoundTrip(expected?: PairedComposerDraft, actual?: PairedComposerDraft): void {
  if (actual === expected || actual && expected && equals(PairedComposerDraftSchema, actual, expected)) return;
  throw new LocalOnlyDraft("The receiving editor cannot preserve this draft.");
}

export function pairedDraftBytes(sessionId: string | undefined, body: PairedComposerDraft): Uint8Array {
  const invalid = () => new LocalOnlyDraft("This draft cannot be transferred in full.");
  if (!body.spans.length && !body.files.length || body.spans.length > 1024 || body.files.length > pairedDraftFileCount) throw invalid();
  let chars = 0, references = 0, bytes = 0;
  for (const { value } of body.spans) {
    if (value.case === "reference") {
      const ref = value.value;
      // Only a copied selection can stand alone before the receiving task exists.
      if (++references > 32 || !isTaskMessageReferenceAnchor(ref)
        || (sessionId === undefined ? ref.excerpt === undefined || ref.label !== ref.role : ref.sourceSessionId !== sessionId)
        || !ref.label.trim() || ref.label.length > 256 || /[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(ref.label)
        || (ref.excerpt === undefined ? ref.role !== "" : (!ref.excerpt.trim() || ref.excerpt.length > 4000 || /[\uD800-\uDFFF]/u.test(ref.excerpt)
          || ref.role !== "assistant" && ref.role !== "user"))) throw invalid();
      chars += (ref.excerpt ?? ref.label).length;
    } else if ((value.case === "text" || value.case === "pastedText") && value.value.length && !/[\uD800-\uDFFF]/u.test(value.value)) {
      chars += value.value.length;
    } else throw invalid();
  }
  if (chars > 256 * 1024) throw invalid();
  for (const file of body.files) {
    bytes += file.data.byteLength;
    if (!file.data.length || bytes > pairedDraftFileBytes || !file.name.trim() || file.name !== file.name.trim()
      || file.name === "." || file.name === ".." || file.name.length > 255 || /[\\/:\u0000-\u001f\u007f]/u.test(file.name)
      || !/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/u.test(file.mediaType) || file.mediaType.length > 127) throw invalid();
  }
  const wire = toBinary(PairedComposerDraftSchema, body, { writeUnknownFields: false });
  if (wire.length > pairedDraftWireBytes) throw invalid();
  return wire;
}
