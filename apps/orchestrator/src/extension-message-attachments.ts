import { createHash } from "node:crypto";
import type { BlobRef } from "@joko/core";
import type { OperationalStore } from "@joko/store";
import type { ArtifactStore } from "./artifact-store.js";
import { sniffMediaMime } from "./extension-cards/media-sniff.js";

const MAXIMUM = 20 * 1024 * 1024;
export const extensionTaskAttachmentLimits = {
  kinds: ["image", "video", "audio", "file"], maxCount: 10, contextMaxCount: 10,
  maxBytes: 50 * 1024 * 1024, maxItemBytes: 30 * 1024 * 1024, attachmentOnly: true
} as const;
let inFlightBytes = 0;
export interface ExtensionMessageAttachment {
  readonly data: Buffer; readonly mimeType: string; readonly sha256: string; readonly name: string;
  readonly context?: true;
}
export type ExtensionMessageImage = ExtensionMessageAttachment;
const invalid = (): never => { throw Object.assign(new Error("Plugin attachments are invalid."), { code: "INVALID_ATTACHMENTS" }); };

/** Shared tasks/targets budget includes decoding and time waiting for receipt locks. */
export async function withExtensionMessageImages<T>(value: unknown, use: (images: readonly ExtensionMessageImage[]) => Promise<T>): Promise<T> {
  return withAttachments(value, undefined, true, use);
}

export async function withExtensionTaskAttachments<T>(value: unknown, context: unknown,
  use: (items: readonly ExtensionMessageAttachment[]) => Promise<T>): Promise<T> {
  return withAttachments(value, context, false, use);
}

async function withAttachments<T>(value: unknown, context: unknown, imagesOnly: boolean,
  use: (items: readonly ExtensionMessageAttachment[]) => Promise<T>): Promise<T> {
  const { maxCount, contextMaxCount, maxBytes, maxItemBytes } = extensionTaskAttachmentLimits;
  if (value !== undefined && (!Array.isArray(value) || value.length > (imagesOnly ? 4 : maxCount))
    || context !== undefined && (!Array.isArray(context) || context.length > contextMaxCount)) invalid();
  const ordinary = (value ?? []) as readonly Record<string, unknown>[];
  const attachments = [...ordinary, ...((context ?? []) as readonly Record<string, unknown>[])];
  const maximum = imagesOnly ? MAXIMUM : maxBytes, perItem = imagesOnly ? MAXIMUM : maxItemBytes;
  let bytes = 0;
  for (const item of attachments) {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).some(key => !["base64", "name"].includes(key))
      || typeof item.base64 !== "string" || !item.base64.length || item.base64.length > Math.ceil(perItem / 3) * 4
      || item.base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(item.base64)
      || item.name !== undefined && (typeof item.name !== "string" || !item.name.trim() || item.name.length > 200 || /[\\/\0-\x1f\x7f]/u.test(item.name))) invalid();
    const base64 = item.base64 as string;
    const size = base64.length / 4 * 3 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
    if (size > perItem || (bytes += size) > maximum) invalid();
  }
  if (bytes && inFlightBytes + bytes > maximum * 2) throw Object.assign(new Error("Plugin attachment delivery is busy."), { code: "TASK_BUSY" });
  inFlightBytes += bytes;
  try {
    const items = attachments.map((item, index): ExtensionMessageAttachment => {
      const data = Buffer.from(item.base64 as string, "base64"), mimeType = sniffMediaMime(data) ?? "application/octet-stream";
      if (data.toString("base64") !== item.base64 || imagesOnly && !["image/png", "image/jpeg", "image/webp"].includes(mimeType)) return invalid();
      const [kind, suffix] = mimeType.split("/");
      const fallback = kind === "application" ? "attachment" : `${kind}.${suffix === "jpeg" ? "jpg" : suffix === "mpeg" ? "mp3" : suffix}`;
      return { data, mimeType, sha256: createHash("sha256").update(data).digest("hex"),
        ...(index >= ordinary.length && { context: true }), name: typeof item.name === "string" ? item.name : fallback };
    });
    return await use(items);
  } finally { inFlightBytes -= bytes; }
}

export async function stageExtensionMessageAttachments(items: readonly ExtensionMessageAttachment[], artifacts: Pick<ArtifactStore, "ingestBytes">,
  store: OperationalStore, assertCurrent: () => void) {
  const blobs: BlobRef[] = [], images: { blob: BlobRef }[] = [], files: { blob: BlobRef }[] = [], context: string[] = [];
  try {
    for (const item of items) {
      assertCurrent();
      const artifact = await artifacts.ingestBytes(item.data, { fileName: item.name, mimeType: item.mimeType, expiresAt: Date.now() + 10 * 60_000 });
      const blob: BlobRef = { id: artifact.id, sha256: artifact.sha256, byteLength: artifact.byteLength, mimeType: artifact.mimeType,
        ...(artifact.fileName === undefined ? {} : { fileName: artifact.fileName }) };
      blobs.push(blob);
      const image = item.mimeType.startsWith("image/"), list = image ? images : files;
      list.push({ blob });
      if (item.context) context.push(`${image ? "image" : "file"} #${list.length}`);
      assertCurrent();
    }
    return { images, files, context, adopt: (transaction: OperationalStore, accepted: { readonly sessionId: string; readonly runId: string }) => {
      assertCurrent(); for (const blob of blobs) transaction.adoptSessionArtifact({ blob, sessionId: accepted.sessionId, runId: accepted.runId });
    }, release: () => store.releaseArtifactStaging(blobs.map(blob => blob.id)) };
  } catch (error) { store.releaseArtifactStaging(blobs.map(blob => blob.id)); throw error; }
}
export const stageExtensionMessageImages = stageExtensionMessageAttachments;
