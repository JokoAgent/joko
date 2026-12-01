import { basename, isAbsolute, relative, sep } from "node:path";
import { NATIVE_PROMPT_IMAGE_MEDIA_TYPES, type BlobRef, type ImageInput } from "@joko/core";
import { AuthorizationError, operationBodyHash, type OperationalStore } from "@joko/store";
import type { ArtifactStore } from "./artifact-store.js";
import { sniffMediaMime } from "./extension-cards/media-sniff.js";
import type { BridgeToolCallContext } from "./mcp-router.js";
import type { SessionHost } from "./session-host.js";
import type { WorkspaceService } from "./workspace-service.js";

const maximumImageBytes = 20 * 1024 * 1024;
const referenceUnavailable = () => new AuthorizationError("The image must be an original prompt attachment, an image Artifact in this task, or a regular image in its trusted checkout.");

export interface CollaborationImageHandoff {
  readonly digest: string;
  readonly assertCurrent: () => void;
  readonly stage: () => Promise<{ readonly images: readonly ImageInput[]; readonly release: () => void }>;
}

export function createCollaborationImageHandoff(
  store: OperationalStore,
  host: Pick<SessionHost, "captureOwnerInputConnection" | "captureToolWorkspace">,
  artifacts: Pick<ArtifactStore, "readBlob" | "ingestBytes">,
  workspaces: Pick<WorkspaceService, "readToolWorkspaceFile">
) {
  return (references: readonly string[], context: BridgeToolCallContext, signal: AbortSignal): CollaborationImageHandoff => {
    if (!context.assertNativeRoot || !context.inputQueueItem
      || context.nativeRootQueueInput && context.nativeRootQueueInput.queueItemId !== context.inputQueueItem.id) throw referenceUnavailable();
    const owner = host.captureOwnerInputConnection(context.sessionId, context.inputQueueItem);
    const workspace = host.captureToolWorkspace(context);
    if (workspace.remote) throw referenceUnavailable();
    const original = store.getQueueItem(context.inputQueueItem.id);
    const attached = original.body.images.map(image => image.blob);
    const revisions = new Map<string, bigint>();
    const assertCurrent = () => {
      signal.throwIfAborted();
      context.assertCurrent?.();
      context.assertNativeRoot!();
      context.nativeRootQueueInput?.assertCurrent();
      owner.assertCurrent();
      workspace.assertCurrent();
      for (const [id, revision] of revisions) {
        const row = store.findArtifact(id);
        const expiresAt = (row?.metadata as { expiresAt?: unknown } | undefined)?.expiresAt;
        if (row?.revision !== revision || typeof expiresAt === "number" && expiresAt <= Date.now()) throw referenceUnavailable();
      }
    };
    assertCurrent();
    return { digest: operationBodyHash(references), assertCurrent, stage: async () => {
      const blobs: BlobRef[] = [];
      const release = () => store.releaseArtifactStaging(blobs.map(blob => blob.id));
      const digests = new Set<string>();
      let remaining = maximumImageBytes;
      try {
        for (const reference of references) {
          assertCurrent();
          let bytes: Uint8Array, name: string | undefined, expectedMime: string | undefined;
          if (isAbsolute(reference)) {
            const path = relative(workspace.root, reference);
            if (!path || isAbsolute(path) || path === ".." || path.startsWith(".." + sep)) throw referenceUnavailable();
            bytes = await workspaces.readToolWorkspaceFile({ id: context.targetId, root: workspace.root }, path.split(sep).join("/"), remaining, { signal, assertCurrent });
            name = basename(path);
          } else {
            const numbered = /^input:([1-9]\d{0,2})$/u.exec(reference);
            const attachment = numbered ? attached[Number(numbered[1]) - 1] : attached.find(blob => blob.id === reference);
            const row = attachment ? store.findArtifact(attachment.id) : numbered ? undefined : store.getVisibleSessionArtifact(context.sessionId, reference);
            if (!row || numbered && !attachment || row.sessionId !== context.sessionId && (row.sessionId !== undefined || !attachment)
              || attachment && operationBodyHash(attachment) !== operationBodyHash(row.blob)
              || row.blob.byteLength < 1 || row.blob.byteLength > remaining) throw referenceUnavailable();
            revisions.set(row.blob.id, row.revision);
            assertCurrent();
            bytes = (await artifacts.readBlob(row.blob)).data;
            name = row.blob.fileName;
            expectedMime = row.blob.mimeType;
          }
          const mimeType = sniffMediaMime(bytes);
          if (!mimeType || !NATIVE_PROMPT_IMAGE_MEDIA_TYPES.includes(mimeType) || expectedMime && expectedMime !== mimeType
            || bytes.byteLength < 1 || bytes.byteLength > remaining) throw referenceUnavailable();
          const { id, sha256, byteLength, fileName } = await artifacts.ingestBytes(bytes, { fileName: name, mimeType,
            expiresAt: Date.now() + 10 * 60_000, assertCurrent });
          blobs.push({ id, sha256, byteLength, mimeType, ...(fileName === undefined ? {} : { fileName }) });
          if (digests.has(sha256)) throw new Error("Provide each image only once.");
          digests.add(sha256);
          remaining -= byteLength;
        }
        assertCurrent();
        return { images: blobs.map(blob => ({ blob })), release };
      } catch (error) {
        release();
        throw error;
      }
    } };
  };
}
