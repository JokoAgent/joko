import { createHash } from "node:crypto";
import type { BlobRef } from "@joko/core";
import type { OperationalStore } from "@joko/store";
import type { ArtifactStore } from "./artifact-store.js";
import { sniffMediaMime } from "./extension-cards/media-sniff.js";
import { canonicalBase64ByteLength } from "./canonical-base64.js";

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
type AttachmentFailure = "NOT_ARRAY" | "TOO_MANY" | "ITEM_NOT_OBJECT" | "UNKNOWN_FIELD" | "BASE64_MISSING"
  | "BASE64_NOT_CANONICAL" | "ITEM_TOO_LARGE" | "NAME_INVALID" | "TOTAL_TOO_LARGE" | "BASE64_ROUNDTRIP"
  | "UNSUPPORTED_IMAGE" | "SESSION_UNAVAILABLE";

function invalid(stage: "validate" | "decode" | "deliver", failure: AttachmentFailure, context = false): never {
  // Neither the plugin nor the log should receive the original filename, bytes or fields.
  console.warn("Plugin attachment rejected.", { stage, reason: context ? "CONTEXT_" + failure : failure });
  throw Object.assign(new Error("Plugin attachments are invalid."), { code: "INVALID_ATTACHMENTS" });
}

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
  const maximum = imagesOnly ? MAXIMUM : maxBytes, perItem = imagesOnly ? MAXIMUM : maxItemBytes;
  let bytes = 0;
  const validate = (input: unknown, limit: number, reference: boolean) => {
    if (input === undefined) return [];
    if (!Array.isArray(input)) invalid("validate", "NOT_ARRAY", reference);
    if (input.length > limit) invalid("validate", "TOO_MANY", reference);
    const result: { base64: string; name?: string; reference: boolean }[] = [];
    for (const item of input) {
      if (!item || typeof item !== "object" || Array.isArray(item)) invalid("validate", "ITEM_NOT_OBJECT", reference);
      if (Object.keys(item).some(key => key !== "base64" && key !== "name")) invalid("validate", "UNKNOWN_FIELD", reference);
      const { base64, name } = item;
      if (typeof base64 !== "string" || !base64.length) invalid("validate", "BASE64_MISSING", reference);
      if (base64.length > Math.ceil(perItem / 3) * 4) invalid("validate", "ITEM_TOO_LARGE", reference);
      const size = canonicalBase64ByteLength(base64);
      if (size === undefined) invalid("validate", "BASE64_NOT_CANONICAL", reference);
      if (size > perItem) invalid("validate", "ITEM_TOO_LARGE", reference);
      if (name !== undefined && (typeof name !== "string" || !name.trim() || name.length > 200 || /[\\/\0-\x1f\x7f]/u.test(name)))
        invalid("validate", "NAME_INVALID", reference);
      bytes += size;
      result.push({ base64, name, reference });
    }
    return result;
  };
  const attachments = [...validate(value, imagesOnly ? 4 : maxCount, false), ...validate(context, contextMaxCount, true)];
  if (bytes > maximum) invalid("validate", "TOTAL_TOO_LARGE");
  if (bytes && inFlightBytes + bytes > maximum * 2) throw Object.assign(new Error("Plugin attachment delivery is busy."), { code: "TASK_BUSY" });
  inFlightBytes += bytes;
  try {
    const items = attachments.map((item): ExtensionMessageAttachment => {
      const data = Buffer.from(item.base64, "base64"), mimeType = sniffMediaMime(data) ?? "application/octet-stream";
      if (data.toString("base64") !== item.base64) invalid("decode", "BASE64_ROUNDTRIP", item.reference);
      if (imagesOnly && !["image/png", "image/jpeg", "image/webp"].includes(mimeType)) invalid("decode", "UNSUPPORTED_IMAGE");
      const [kind, suffix] = mimeType.split("/");
      const fallback = kind === "application" ? "attachment" : `${kind}.${suffix === "jpeg" ? "jpg" : suffix === "mpeg" ? "mp3" : suffix}`;
      return { data, mimeType, sha256: createHash("sha256").update(data).digest("hex"),
        ...(item.reference && { context: true }), name: item.name ?? fallback };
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
      assertCurrent();
      if (blobs.length && !accepted.sessionId) invalid("deliver", "SESSION_UNAVAILABLE");
      for (const blob of blobs) transaction.adoptSessionArtifact({ blob, sessionId: accepted.sessionId, runId: accepted.runId });
    }, release: () => store.releaseArtifactStaging(blobs.map(blob => blob.id)) };
  } catch (error) { store.releaseArtifactStaging(blobs.map(blob => blob.id)); throw error; }
}
export const stageExtensionMessageImages = stageExtensionMessageAttachments;
