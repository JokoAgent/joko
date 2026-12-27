import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { ReviewedExtensionPackageAttachmentSchema, type ExtensionPackageAttachment,
  type ReviewedExtensionPackageAttachment } from "@joko/contracts";
import type { ConnectionRecord, OperationalStore } from "@joko/store";
import { extract, list } from "tar";
import type { ArtifactStore } from "./artifact-store.js";
import { isCollaborationWorkerSession } from "./paired-worker-binding.js";
import type { PiExtensionSourcePackageInput, PiResourceManager } from "./resource-manager.js";

const unsafePart = /[\\:<>"|?*\u0000-\u001f\u007f]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;

/** Both npm output and received packages must be a single, regular package/ tree. */
export async function extractExtensionPackageArchive(archive: string, unpacked: string, maxFiles: number, maxBytes: number,
  assertCurrent: () => void): Promise<void> {
  const entries = new Map<string, { type: string; size: number }>();
  const canonical = new Set<string>();
  let bytes = 0, invalid = false;
  await list({ file: archive, strict: true, onReadEntry: entry => {
    if (invalid) return;
    const path = entry.path.replace(/\/$/u, "");
    const parts = path.split("/");
    const key = path.normalize("NFC").toLowerCase();
    bytes += entry.size;
    if (entries.size >= maxFiles || bytes > maxBytes || !Number.isSafeInteger(entry.size) || entry.size < 0
      || (entry.type !== "File" && entry.type !== "Directory") || entry.linkpath || path.length > 4096
      || parts[0] !== "package" || (parts.length === 1 && entry.type !== "Directory") || canonical.has(key)
      || parts.some(part => !part || unsafePart.test(part) || part.toLowerCase() === ".git")) {
      invalid = true;
      return;
    }
    canonical.add(key);
    entries.set(entry.path, { type: entry.type, size: entry.size });
  } });
  if (invalid || entries.get("package/package.json")?.type !== "File") throw new Error("The archive contains an unsafe or oversized entry.");
  assertCurrent();
  await extract({ file: archive, cwd: unpacked, strict: true, strip: 1, preservePaths: false, preserveOwner: false, noMtime: true,
    filter: (path, entry) => {
      const expected = entries.get(path);
      if (!expected || !("type" in entry) || entry.type !== expected.type || entry.size !== expected.size) {
        invalid = true;
        return false;
      }
      entries.delete(path);
      return true;
    } });
  if (invalid || entries.size) throw new Error("The package archive changed during extraction.");
  assertCurrent();
}

export function assertPackageAttachment(store: OperationalStore, connection: ConnectionRecord, backendId: string,
  attachment?: ExtensionPackageAttachment, review?: ReviewedExtensionPackageAttachment) {
  store.authorizeConnection(connection.id, connection.authKeyDigest);
  if (!attachment || !attachment.sessionId || !attachment.artifactId || attachment.artifactId !== attachment.blobId
    || !/^[^/\\]+\.tgz$/iu.test(attachment.fileName) || unsafePart.test(attachment.fileName) || attachment.byteSize < 1n) {
    throw new ConnectError("Choose a package attachment in the original task.", Code.InvalidArgument);
  }
  const artifact = store.getArtifact(attachment.artifactId);
  const session = store.getSession(attachment.sessionId).descriptor;
  const backend = store.getBackend(backendId).descriptor;
  if (artifact.sessionId !== attachment.sessionId || artifact.blob.id !== attachment.blobId
    || artifact.blob.fileName !== attachment.fileName || BigInt(artifact.blob.byteLength) !== attachment.byteSize
    || session.archived || session.deletedAt !== undefined || session.hidden || store.findPendingSessionLifecycleCleanup(attachment.sessionId)
    || isCollaborationWorkerSession(store, attachment.sessionId)
    || (review && (
      review.artifactRevision?.value !== artifact.revision || review.sha256Hex !== artifact.blob.sha256
      || review.connectionId !== connection.id || review.backendId !== backendId
      || review.sessionGeneration !== BigInt(session.binding.generation) || review.backendGeneration !== BigInt(backend.instanceGeneration)
    ))) throw new ConnectError("The package attachment or its owner changed. Review it again.", Code.Aborted);
  return { artifact, session, backend };
}

export async function withPackageAttachment<T>(dependencies: { store: OperationalStore; artifactStore: ArtifactStore },
  resources: PiResourceManager, connection: ConnectionRecord, backendId: string, attachment: ExtensionPackageAttachment,
  signal: AbortSignal, consume: (input: PiExtensionSourcePackageInput, review: ReviewedExtensionPackageAttachment) => Promise<T>,
  expected?: ReviewedExtensionPackageAttachment): Promise<T> {
  const { store, artifactStore } = dependencies;
  const { artifact, session, backend } = assertPackageAttachment(store, connection, backendId, attachment, expected);
  if (artifact.blob.byteLength > resources.maximumBytes) throw new ConnectError("The package archive exceeds the host limit.", Code.ResourceExhausted);
  const review = create(ReviewedExtensionPackageAttachmentSchema, {
    attachment, artifactRevision: { value: artifact.revision }, sha256Hex: artifact.blob.sha256, connectionId: connection.id,
    sessionGeneration: BigInt(session.binding.generation), backendGeneration: BigInt(backend.instanceGeneration), backendId
  });
  const assertCurrent = () => {
    signal.throwIfAborted();
    assertPackageAttachment(store, connection, backendId, attachment, review);
  };
  const directory = await mkdtemp(join(tmpdir(), "joko-package-"));
  let verified = false;
  try {
    assertCurrent();
    const { data } = await artifactStore.readBlob(artifact.blob);
    assertCurrent();
    const archive = join(directory, "source.tar"), packageRoot = join(directory, "unpacked");
    await mkdir(packageRoot, { mode: 0o700 });
    // Bound the entire expanded stream including headers, padding and metadata.
    let remaining = resources.maximumBytes + resources.maximumFiles * 2048;
    let prefix = Buffer.alloc(0);
    await pipeline(Readable.from([data]), createGunzip(), new Transform({
      transform(chunk: Buffer, _encoding, done) {
        if (prefix.length < 4) prefix = Buffer.concat([prefix, chunk.subarray(0, 4 - prefix.length)]);
        remaining -= chunk.length;
        if (remaining < 0) done(new Error("The package exceeds the extraction limit."));
        else done(null, chunk);
      }
    }), createWriteStream(archive, { flags: "wx", mode: 0o600 }), { signal });
    // tar detects gzip and zstd even without a suffix. Never decompress again
    // after the bounded gzip pass.
    if (prefix.length < 4 || prefix.readUInt16BE() === 0x1f8b || prefix.readUInt32BE() === 0x28b52ffd) {
      throw new ConnectError("Choose a single npm package archive.", Code.FailedPrecondition);
    }
    await extractExtensionPackageArchive(archive, packageRoot, resources.maximumFiles, resources.maximumBytes, assertCurrent);
    const inspection = await resources.inspectPackageCandidate(packageRoot, backendId, signal);
    assertCurrent();
    const binding = inspection.compatibility.resources.find(resource => resource.kind === "extension");
    if (!binding || !inspection.compatibility.packageNameDeclared || !inspection.compatibility.declaresExtensions) {
      throw new ConnectError("The attachment does not declare a named Extension package.", Code.FailedPrecondition);
    }
    review.packageContentRevision = inspection.discoveredRevision;
    if (expected && expected.packageContentRevision !== inspection.discoveredRevision) {
      throw new ConnectError("The reviewed package content changed.", Code.Aborted);
    }
    // Separate immutable attachments are distinct sources. A change of source
    // must pass the same explicit replacement review as a catalog package.
    const identity = createHash("sha256").update(JSON.stringify(["attachment", attachment.sessionId, artifact.blob.id, artifact.blob.sha256])).digest("hex");
    verified = true;
    const result = await consume({
      backendId, resourceId: "resource_attachment_" + identity.slice(0, 32),
      sourceId: "extension_source_" + identity.slice(0, 32), sourceIdentity: "attachment:" + identity,
      sourceRevision: artifact.revision, sourceDisplay: attachment.fileName,
      packageRelativePath: "package", packageContentRevision: inspection.discoveredRevision, packageRoot,
      packageName: inspection.compatibility.name, bindingName: binding.name, bindingOrdinal: 0,
      ...(inspection.compatibility.version === undefined ? {} : { version: inspection.compatibility.version })
    }, review);
    assertCurrent();
    return result;
  } catch (error) {
    if (error instanceof ConnectError || verified || signal.aborted) throw error;
    throw new ConnectError("The attachment could not be verified as an Extension package.", Code.FailedPrecondition);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
