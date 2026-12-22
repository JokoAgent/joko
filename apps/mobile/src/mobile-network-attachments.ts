import type { PartnerNetworkAttachment } from "@joko/contracts";
import type { MobileComposerPastedImagePayload } from "./mobile-composer-image-paste";
import type { MobileAttachmentFiles } from "./mobile-attachment-files";
import { MOBILE_MAXIMUM_ATTACHMENTS, MOBILE_MAXIMUM_ATTACHMENT_BYTES, type MobileAttachmentPolicy, type MobileLocalComposerAttachment } from "./mobile-attachments";
import { mobileAnnotatedImageFileName } from "./mobile-composer-image-editor";
import { decodeMobileBase64, encodeMobileBase64, mobileAnnotationOutputMediaType, normalizeMobileAnnotationStrokes, type MobileImageAnnotationStroke } from "./mobile-image-annotation";
import { inspectMobileImageGalleryBytes } from "./mobile-image-gallery";
import { mobileGroupImageSession } from "./mobile-partner-group-images";
import type { MobilePartnerNetworkApi } from "./mobile-partner-network";
import type { MobilePhotoLibrary, MobilePhotoLibraryAsset } from "./mobile-photo-library";
import type { useMobileAnnotationBurn } from "./use-mobile-annotation-burn";

export const mobileNetworkAttachmentPolicy: MobileAttachmentPolicy = {
  files: true, images: true, maximumItems: MOBILE_MAXIMUM_ATTACHMENTS, maximumBytes: MOBILE_MAXIMUM_ATTACHMENT_BYTES,
  fileMediaTypes: [], imageMediaTypes: []
};
export type MobileNetworkSource = "files" | "camera" | "photos" | "paste";
export type MobileNetworkPick = MobileNetworkSource | { readonly images: readonly MobileComposerPastedImagePayload[] };
export interface MobileNetworkPicker {
  readonly photoLibrary: MobilePhotoLibrary;
  readonly profileId: string;
  readonly shareOwner: string;
  adopt(file: MobileLocalComposerAttachment, signal: AbortSignal): MobileNetworkFile;
  pick(source: MobileNetworkPick, existing: readonly MobileLocalComposerAttachment[], signal: AbortSignal,
    assets?: readonly MobilePhotoLibraryAsset[]): Promise<MobileNetworkFile[]>;
}

type Burn = ReturnType<typeof useMobileAnnotationBurn>["burnIn"];
type Drawing = { strokes: readonly MobileImageAnnotationStroke[]; width: number; height: number };
type Target = { roomId: string; joinId: string };

// The draft keeps only verified, profile-owned file handles. Neither original
// paths nor strokes are part of the room RPC or the durable send journal.
export class MobileNetworkFile {
  private drawing?: Drawing;
  private rendered?: MobileLocalComposerAttachment;
  private disposed = false;
  private intent: { id: string; mediaId?: string; uploaded?: PartnerNetworkAttachment };

  constructor(readonly source: MobileLocalComposerAttachment, private readonly files: MobileAttachmentFiles,
    private readonly profileId: string, private readonly newId: () => string) {
    this.intent = { id: newId() };
  }

  get operationId() { return this.intent.id; }
  get uploaded() { return this.intent.uploaded; }
  get marked() { return !!this.drawing; }

  private read(file: MobileLocalComposerAttachment, signal: AbortSignal) {
    return this.files.readOwnedBytes(this.profileId, file.attachmentId, file.byteSize, file.sha256Hex, signal);
  }
  async preview(signal: AbortSignal) {
    const owned = await this.read(this.source, signal);
    signal.throwIfAborted();
    return mobileGroupImageSession(this.newId(), this.source, owned, mobileNetworkAttachmentPolicy, this.drawing?.strokes ?? []);
  }
  saveDrawing(strokes: readonly MobileImageAnnotationStroke[], { width, height }: { width: number; height: number }) {
    const exact = normalizeMobileAnnotationStrokes(strokes);
    this.drawing = exact.length ? { strokes: exact, width, height } : undefined;
    this.intent = { id: this.newId() };
    this.discardRender();
  }
  private discardRender() {
    if (this.rendered) void this.files.remove(this.profileId, this.rendered).catch(() => undefined);
    this.rendered = undefined;
  }
  release() {
    if (this.disposed) return;
    this.disposed = true;
    this.discardRender();
    void this.files.remove(this.profileId, this.source).catch(() => undefined);
  }

  async upload(api: MobilePartnerNetworkApi, target: Target, burn: Burn, signal: AbortSignal): Promise<PartnerNetworkAttachment> {
    const intent = this.intent;
    const check = () => {
      signal.throwIfAborted();
      if (this.disposed || intent !== this.intent) throw new Error("The group attachment draft changed.");
    };
    check();
    if (intent.uploaded) return intent.uploaded;
    const drawing = this.drawing;
    if (drawing && !this.rendered) {
      const owned = await this.read(this.source, signal);
      const { prepareMobileAnnotationRaster } = await import("./mobile-annotation-raster");
      check();
      const raster = await prepareMobileAnnotationRaster({ base64: encodeMobileBase64(owned.bytes),
        mediaType: this.source.mediaType, width: drawing.width, height: drawing.height }, signal);
      check();
      const output = await burn({ ...raster, strokes: drawing.strokes });
      check();
      const bytes = decodeMobileBase64(output.base64, mobileNetworkAttachmentPolicy.maximumBytes);
      const image = inspectMobileImageGalleryBytes(bytes, output.mediaType);
      if (output.mediaType !== mobileAnnotationOutputMediaType(this.source.mediaType) || image.animated
        || image.width !== output.width || image.height !== output.height) throw new Error("Invalid group drawing.");
      const sha256Hex = await this.files.digestOwnedBytes(bytes, signal);
      // A retry must resume the same bytes even if a later encoder differs.
      const rendered = await this.files.stageVerifiedBytes(this.profileId, [], mobileNetworkAttachmentPolicy,
        { bytes, sha256Hex, mediaType: output.mediaType, byteSize: bytes.length, fileName: mobileAnnotatedImageFileName(this.source.fileName, output.mediaType) },
        this.newId, signal);
      try { check(); this.rendered = rendered; }
      catch (error) { await this.files.remove(this.profileId, rendered); throw error; }
    }
    const file = this.rendered ?? this.source;
    const { bytes } = await this.read(file, signal);
    check();
    const sizeBytes = BigInt(bytes.length);
    let response = await api.mediaPartnerNetwork({ ...target, action: "begin", operationId: intent.id,
      name: file.fileName, mediaType: file.mediaType, sizeBytes }, { signal });
    check();
    const mediaId = intent.mediaId ?? response.attachment?.id;
    if (!mediaId) throw new Error("Missing group upload identity.");
    intent.mediaId = mediaId;
    for (;;) {
      const { attachment, offset, complete } = response;
      if (attachment?.id !== mediaId || attachment.name !== file.fileName || attachment.mediaType !== file.mediaType
        || attachment.sizeBytes !== sizeBytes || offset < 0n || offset > sizeBytes || complete !== (offset === sizeBytes)) {
        throw new Error("Invalid group upload receipt.");
      }
      if (complete) return intent.uploaded = attachment;
      const data = bytes.subarray(Number(offset), Number(offset) + 256 * 1024);
      response = await api.mediaPartnerNetwork({ ...target, action: "write", mediaId, offset, data }, { signal });
      check();
      if (response.offset !== offset + BigInt(data.length)) throw new Error("Invalid group upload offset.");
    }
  }
}
