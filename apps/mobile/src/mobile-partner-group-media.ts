import { mobileTextDocument } from "./mobile-text-pages";
import type { MobileFilesClipboardLease } from "./mobile-files-clipboard";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { PartnerGroupAttachmentCategory, type PartnerGroupApi, type PartnerGroupAttachment, type PartnerGroupMessage, type PartnerGroupSummary, type BlobRef, type ImageThumbnail } from "@joko/contracts";
import { MobileFilesThumbnailReader } from "./mobile-files-thumbnails";
import { inspectMobileImageGalleryBytes, mobileImageGalleryDimensionsMatch, mobileImageGalleryNativeAnimationMatches, mobileImageGalleryPreviewUri, type MobileImageGalleryNativeDecode } from "./mobile-image-gallery";
import { encodeMobileBase64 } from "./mobile-image-annotation";
import { inspectMobileImageOutputBytes } from "./mobile-image-output-format";
import type { MobileComposerImageEditorSession } from "./mobile-composer-image-editor";
import type { MobileImageOutputSource } from "./mobile-image-output";
import { MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES, type AuthorizedBlobDownload } from "./network";
import type { MobileFileShare } from "./mobile-file-share";
import { isMobilePdfPreviewMediaType, type MobilePdfPreviewFiles, type MobilePdfPreviewLease } from "./mobile-pdf-preview";
import { mobileMediaPreviewKind, type MobileMediaPreviewFiles, type MobileMediaPreviewLease } from "./mobile-media-preview";
import { mobileModelPreviewKind, type MobileModelPreviewFiles, type MobileModelPreviewLease } from "./mobile-model-preview";
import { isTextFilePreviewMetadata, normalizeMediaType, type MobileFilePreview } from "./workspace-files";

export type MobileGroupFilePreview =
  | Extract<MobileFilePreview, { kind: "text" }>
  | { readonly kind: "pdf"; readonly pdf: MobilePdfPreviewLease }
  | { readonly kind: "media"; readonly media: MobileMediaPreviewLease }
  | { readonly kind: "model"; readonly model: MobileModelPreviewLease }
  | { readonly kind: "unsupported" };

/** Group media uses the original authenticated Blob and native image owners. */
export function createMobileGroupMedia(input: {
  ownerKey: string; api: PartnerGroupApi; newId(): string; current(signal: AbortSignal): void;
  thumbnail(blob: BlobRef, signal: AbortSignal): Promise<ImageThumbnail | undefined>;
  download(blob: BlobRef, signal: AbortSignal): Promise<{ bytes: Uint8Array; mediaType: string }>;
  authorize(blob: BlobRef, signal: AbortSignal): Promise<AuthorizedBlobDownload>;
  fileShare?: Pick<MobileFileShare, "perform">;
  pdfPreview?: { readonly profileId: string; readonly files: Pick<MobilePdfPreviewFiles, "stage" | "remove"> };
  mediaPreview?: { readonly profileId: string; readonly files: Pick<MobileMediaPreviewFiles, "stage" | "remove"> };
  modelPreview?: { readonly profileId: string; readonly files: Pick<MobileModelPreviewFiles, "stage" | "remove"> };
}) {
  const thumbnails = new MobileFilesThumbnailReader();
  type Source = { group: PartnerGroupSummary; message: PartnerGroupMessage; attachment: PartnerGroupAttachment };
  type Lease = Source & { id: string; bytes: Uint8Array; session: MobileComposerImageEditorSession; confirmed: boolean };
  const images = new Map<string, Lease>();
  const revalidate = async (source: Source, signal: AbortSignal) => {
    input.current(signal); const response = await input.api.get(source.group.id, source.message.sequence + 1n, signal); input.current(signal);
    const message = response.detail?.messages.find(item => item.id === source.message.id && item.sequence === source.message.sequence);
    const selected = message?.attachments.find(item => item.id === source.attachment.id), blob = source.attachment.blob;
    if (response.detail?.group?.id !== source.group.id || !blob || !selected?.blob
      || selected.category !== source.attachment.category || selected.name !== source.attachment.name
      || selected.blob.blobId !== blob.blobId || selected.blob.sha256Hex !== blob.sha256Hex || selected.blob.byteSize !== blob.byteSize
      || selected.blob.mediaType !== blob.mediaType || selected.blob.fileName !== blob.fileName) throw new Error("The group attachment source changed.");
    return blob;
  };
  const lease = (id: string, signal: AbortSignal) => { input.current(signal); const owned = images.get(id); if (!owned) throw new Error("The group image was closed."); return owned; };
  const verifiedDownload = async (blob: BlobRef, signal: AbortSignal) => {
    const download = await input.download(blob, signal);
    input.current(signal);
    if (BigInt(download.bytes.byteLength) !== blob.byteSize || normalizeMediaType(download.mediaType) !== normalizeMediaType(blob.mediaType)
      || bytesToHex(sha256(download.bytes)) !== blob.sha256Hex) throw new Error("The group attachment bytes changed.");
    return download.bytes;
  };
  const shareOriginal = async (blob: BlobRef, signal: AbortSignal, assertCurrent: () => Promise<void>, onDispatch: () => void) => {
    if (!input.fileShare) throw new Error("System file sharing is unavailable.");
    const source = await input.authorize(blob, signal);
    input.current(signal);
    if (source.blobId !== blob.blobId || BigInt(source.byteSize) !== blob.byteSize || source.sha256Hex !== blob.sha256Hex
      || source.mediaType !== blob.mediaType) throw new Error("The authorized group attachment changed.");
    await input.fileShare.perform({ source, signal, assertCurrent, onDispatch });
  };
  const textOwners = new WeakMap<MobileGroupFilePreview, { source: Source; document: Awaited<ReturnType<typeof mobileTextDocument>> }>();
  const releaseMediaFile = async (preview: MobileGroupFilePreview): Promise<void> => {
    textOwners.delete(preview);
    if (preview.kind === "pdf") await input.pdfPreview?.files.remove(preview.pdf);
    else if (preview.kind === "media") await input.mediaPreview?.files.remove(preview.media);
    else if (preview.kind === "model") await input.modelPreview?.files.remove(preview.model);
  };
  return {
    prepareMediaFile: async (group: PartnerGroupSummary, message: PartnerGroupMessage, attachment: PartnerGroupAttachment, signal: AbortSignal): Promise<MobileGroupFilePreview> => {
      if (attachment.category === PartnerGroupAttachmentCategory.IMAGE) throw new Error("Select a group document.");
      const source = { group, message, attachment }, blob = await revalidate(source, signal);
      const pdf = isMobilePdfPreviewMediaType(blob.mediaType) ? input.pdfPreview : undefined;
      const media = mobileMediaPreviewKind(blob.mediaType) ? input.mediaPreview : undefined;
      const model = mobileModelPreviewKind(blob.mediaType, blob.fileName) ? input.modelPreview : undefined;
      const text = isTextFilePreviewMetadata(blob.mediaType, attachment.name);
      if ((!text && !pdf && !media && !model) || blob.byteSize > BigInt(MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES)) return { kind: "unsupported" };
      const bytes = await verifiedDownload(blob, signal);
      if (pdf || media || model) {
        const leaseId = input.newId();
        let preview: MobileGroupFilePreview;
        if (pdf) preview = { kind: "pdf", pdf: await pdf.files.stage(pdf.profileId, leaseId, blob.fileName, blob.mediaType, blob.sha256Hex, bytes, signal) };
        else if (media) preview = { kind: "media", media: await media.files.stage(media.profileId, leaseId, blob.fileName, blob.mediaType, blob.sha256Hex, bytes, signal) };
        else preview = { kind: "model", model: await model!.files.stage({ profileId: model!.profileId, leaseId, modelPath: blob.fileName,
          mediaType: blob.mediaType, expectedSha256Hex: blob.sha256Hex, bytes, signal }) };
        try {
          await revalidate(source, signal);
          return preview;
        } catch (error) {
          await releaseMediaFile(preview).catch(() => undefined);
          throw error;
        }
      }
      if (bytes.includes(0)) return { kind: "unsupported" };
      const document = await mobileTextDocument(bytes, signal, attachment.name);
      await revalidate(source, signal);
      const preview: MobileGroupFilePreview = { kind: "text", title: attachment.name, fileName: attachment.name, sourceLabel: group.name,
        mediaType: normalizeMediaType(blob.mediaType), byteSize: blob.byteSize, revisionKey: blob.sha256Hex,
        ...document, languageId: "", startByte: 0n };
      textOwners.set(preview, { source, document });
      return preview;
    },
    prepareMediaTextCopy: async (preview: MobileGroupFilePreview, page: number | undefined, signal: AbortSignal): Promise<MobileFilesClipboardLease> => {
      const owner = textOwners.get(preview);
      if (!owner || preview.kind !== "text") throw new Error("The group text was closed.");
      const { document } = owner;
      if (document.pages ? page === undefined : page !== undefined) throw new Error("Select the original text page.");
      const text = document.pages ? document.pages.read(page!).text : document.text;
      const assertCurrent = (effect?: AbortSignal) => {
        signal.throwIfAborted(); effect?.throwIfAborted(); input.current(signal);
        if (textOwners.get(preview) !== owner) throw new Error("The group text was closed.");
      };
      const blob = await revalidate(owner.source, signal);
      assertCurrent();
      if (blob.sha256Hex !== preview.revisionKey) throw new Error("The group text changed.");
      return { kind: "source", text, assertCurrent };
    },
    releaseMediaFile,
    shareMediaFile: async (group: PartnerGroupSummary, message: PartnerGroupMessage, attachment: PartnerGroupAttachment, signal: AbortSignal) => {
      const source = { group, message, attachment };
      const blob = await revalidate(source, signal);
      await shareOriginal(blob, signal, async () => { await revalidate(source, signal); }, () => undefined);
    },
    prepareMediaThumbnail: async (group: PartnerGroupSummary, message: PartnerGroupMessage, attachment: PartnerGroupAttachment, signal: AbortSignal) => {
      const source = { group, message, attachment }, blob = attachment.blob;
      if (!blob || attachment.category !== PartnerGroupAttachmentCategory.IMAGE) throw new Error("Select a current group image.");
      return thumbnails.prepare({ ownerKey: input.ownerKey, sourceKey: JSON.stringify([group.id, message.id, attachment.id, blob.blobId, blob.sha256Hex]),
        assertCurrent: currentSignal => input.current(currentSignal ?? signal), revalidate: currentSignal => revalidate(source, currentSignal).then(() => undefined),
        read: async currentSignal => { const thumbnail = await input.thumbnail(blob, currentSignal); input.current(currentSignal);
          if (thumbnail) return { kind: "image", blob, bytes: thumbnail.data, mediaType: thumbnail.mediaType, thumbnail };
          if (blob.byteSize > BigInt(MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES)) return undefined;
          const download = await input.download(blob, currentSignal); input.current(currentSignal); return { kind: "image", blob, ...download }; }
      }, signal);
    },
    confirmMediaThumbnail: (id: string, decoded: MobileImageGalleryNativeDecode) => thumbnails.confirm(id, decoded),
    releaseMediaThumbnail: (id: string, discard = false) => thumbnails.release(id, discard),
    prepareMediaImage: async (group: PartnerGroupSummary, message: PartnerGroupMessage, attachment: PartnerGroupAttachment, signal: AbortSignal): Promise<MobileComposerImageEditorSession> => {
      if (attachment.category !== PartnerGroupAttachmentCategory.IMAGE) throw new Error("Select a current group image.");
      const source = { group, message, attachment }, blob = await revalidate(source, signal);
      if (blob.byteSize < 1n || blob.byteSize > BigInt(MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES)) throw new Error("The group image exceeds the viewer limit.");
      const bytes = await verifiedDownload(blob, signal);
      const decoded = inspectMobileImageGalleryBytes(bytes, blob.mediaType), id = input.newId();
      const session: MobileComposerImageEditorSession = { leaseId: id, previewUri: mobileImageGalleryPreviewUri(bytes, decoded), sourceBase64: encodeMobileBase64(bytes),
        sourceMediaType: blob.mediaType, fileName: attachment.name, initialStrokes: [], annotatable: false, expectedWidthPixels: decoded.width, expectedHeightPixels: decoded.height,
        ...(decoded.nativeQuarterTurn ? { nativeQuarterTurn: true } : {}), animated: decoded.animated === true, originalOnly: decoded.originalOnly === true,
        ...(decoded.previewMediaType ? { previewMediaType: decoded.previewMediaType } : {}), maximumBytes: MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES };
      images.set(id, { ...source, id, bytes, session, confirmed: false }); return session;
    },
    confirmMediaImage: (id: string, decoded: MobileImageGalleryNativeDecode) => {
      const owned = lease(id, new AbortController().signal), session = owned.session;
      if (!mobileImageGalleryDimensionsMatch({ width: session.expectedWidthPixels!, height: session.expectedHeightPixels!, nativeQuarterTurn: session.nativeQuarterTurn }, decoded.width, decoded.height)
        || !mobileImageGalleryNativeAnimationMatches(session.sourceMediaType, session.animated === true, decoded.isAnimated)) throw new Error("The decoded group image changed.");
      owned.confirmed = true;
    },
    closeMediaImage: (id: string) => { images.delete(id); },
    prepareMediaOutput: async (id: string, decoded: MobileImageGalleryNativeDecode, signal: AbortSignal): Promise<{ source: MobileImageOutputSource; assertCurrent(): Promise<void> }> => {
      const owned = lease(id, signal); if (!owned.confirmed) throw new Error("Confirm the decoded group image before output.");
      await revalidate(owned, signal); const parsed = inspectMobileImageOutputBytes(owned.bytes, owned.session.sourceMediaType, decoded);
      const assertLease = () => { if (lease(id, signal) !== owned) throw new Error("The group image output owner changed."); };
      const assertCurrent = async () => {
        assertLease();
        await revalidate(owned, signal);
        assertLease();
      };
      return { source: { leaseId: id, fileName: owned.attachment.name, mediaType: parsed.mediaType, byteSize: owned.bytes.length,
        sha256Hex: owned.attachment.blob!.sha256Hex, bytes: owned.bytes, width: parsed.width, height: parsed.height }, assertCurrent };
    },
    shareMediaOriginal: async (id: string, signal: AbortSignal, onDispatch: () => void) => {
      const owned = lease(id, signal); if (!owned.confirmed) throw new Error("The group image sharing owner is unavailable.");
      const assertCurrent = async () => { if (lease(id, signal) !== owned) throw new Error("The group image sharing owner changed."); await revalidate(owned, signal); };
      await shareOriginal(await revalidate(owned, signal), signal, assertCurrent, onDispatch);
    }
  };
}
