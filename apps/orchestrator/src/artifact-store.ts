import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { copyFile, type FileHandle, lstat, mkdir, open, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { isWithin } from "@joko/core/policy";
import { NATIVE_PROMPT_AUDIO_SUFFIXES, nativePromptAudioSuffix, type BlobRef } from "@joko/core";
import { workspaceMediaTypeForPath as inferMediaType } from "./workspace-file-media.js";

export interface ArtifactRecord extends BlobRef {
  readonly storagePath: string;
  readonly createdAt: number;
  readonly expiresAt?: number;
}

export interface PendingArtifactPublication extends Pick<ArtifactRecord, "id" | "storagePath" | "sha256"> {
  readonly expiresAt: number;
  readonly fileIdentity: string;
}

export interface TransferTicket {
  readonly id: string;
  readonly secretDigest: string;
  readonly direction: "upload" | "download";
  readonly blobId?: string;
  readonly expectedSha256?: string;
  readonly expectedSize?: number;
  readonly maximumSize: number;
  readonly mimeType?: string;
  readonly fileName?: string;
  readonly artifactTtlMs?: number;
  readonly expiresAt: number;
  readonly consumedAt?: number;
}

export interface ArtifactRepository {
  stagePublication(publication: PendingArtifactPublication): Promise<void>;
  listExpiredPublications(now: number): Promise<readonly PendingArtifactPublication[]>;
  clearPublication(id: string): Promise<void>;
  putArtifact(record: ArtifactRecord): Promise<void>;
  getArtifact(id: string): Promise<ArtifactRecord | undefined>;
  recordStorageAccess?(id: string, at: number): void;
  findPermanentArtifact(input: { readonly storagePath: string; readonly mimeType: string; readonly fileName?: string }): Promise<ArtifactRecord | undefined>;
  createTransferTicket(ticket: TransferTicket): Promise<void>;
  consumeTransferTicket(id: string, secretDigest: string, direction: TransferTicket["direction"], now: number): Promise<TransferTicket | undefined>;
  deleteExpiredArtifacts(now: number): Promise<readonly ArtifactRecord[]>;
  hasLiveStorageReference(storagePath: string): Promise<boolean>;
}

export interface ArtifactStoreOptions {
  readonly rootDirectory: string;
  readonly repository: ArtifactRepository;
  readonly ingestRoots: readonly string[];
  readonly maximumBlobBytes?: number;
  readonly ticketTtlMs?: number;
  readonly now?: () => number;
}

export interface ArtifactSnapshotDigest {
  readonly sha256: string;
  readonly byteLength: number;
}

export interface ArtifactFileHandleIngestOptions {
  readonly expectedSize: number;
  readonly fileName?: string;
  readonly mimeType?: string;
  readonly expiresAt?: number;
  readonly signal?: AbortSignal;
  /** Revalidate the source fence after staging but before promotion. */
  readonly beforeFinalize?: (snapshot: ArtifactSnapshotDigest) => Promise<void>;
}

export interface DispatchInputArtifacts {
  stage(bytes: Uint8Array, options: { readonly fileName: string; readonly mimeType: string }): Promise<BlobRef>;
  run<T>(send: () => Promise<T>): Promise<T>;
  release(): Promise<void>;
}

interface DispatchInputArtifact extends ArtifactRecord {
  readonly identity: Awaited<ReturnType<typeof lstat>>;
}

interface ActiveDispatchInputArtifacts {
  readonly files: ReadonlyMap<string, DispatchInputArtifact>;
  readonly assertCurrent: () => void;
  active: boolean;
}

export class ArtifactStore {
  readonly #options: ArtifactStoreOptions;
  readonly #maximumBlobBytes: number;
  readonly #ticketTtlMs: number;
  readonly #now: () => number;
  readonly #blobOperations = new Map<string, Promise<void>>();
  readonly #nativeInputPublications = new Map<string, Promise<string>>();
  readonly #dispatchInputArtifacts = new AsyncLocalStorage<ActiveDispatchInputArtifacts>();

  constructor(options: ArtifactStoreOptions) {
    this.#options = options;
    this.#maximumBlobBytes = options.maximumBlobBytes ?? 256 * 1024 * 1024;
    this.#ticketTtlMs = options.ticketTtlMs ?? 5 * 60 * 1_000;
    this.#now = options.now ?? Date.now;
  }

  get maximumBlobBytes(): number {
    return this.#maximumBlobBytes;
  }

  /** A reserved worktree must stay empty, even when the owner selected a
   * repository that contains the service's data directory. */
  async assertStorageSeparateFrom(directories: readonly string[], digest: string): Promise<void> {
    if (!/^[a-f0-9]{64}$/u.test(digest)) throw new Error("Invalid attachment digest.");
    const root = await realpath(this.#options.rootDirectory);
    for (const directory of directories) {
      const project = await realpath(directory);
      if (isWithin(root, project) || isWithin(project, root)) throw new Error("Artifact storage overlaps the project.");
    }
    const blobs = join(root, "blobs"), prefix = join(blobs, digest.slice(0, 2));
    for (const path of [join(root, "incoming"), blobs, prefix, join(prefix, digest.slice(2, 4))]) {
      const info = await lstat(path).catch(ignoreMissingArtifactFile);
      if (info === undefined && path !== blobs && path !== join(root, "incoming")) break;
      if (!info?.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) {
        throw new Error("The private attachment storage directory changed.");
      }
    }
  }

  async initialize(): Promise<void> {
    await Promise.all([
      mkdir(join(this.#options.rootDirectory, "blobs"), { recursive: true }),
      mkdir(join(this.#options.rootDirectory, "incoming"), { recursive: true })
    ]);
  }

  async ingestPath(sourcePath: string,
    options?: { fileName?: string; mimeType?: string; expiresAt?: number; assertCurrent?: () => void }): Promise<ArtifactRecord> {
    options?.assertCurrent?.();
    const source = await realpath(sourcePath);
    const roots = await Promise.all(this.#options.ingestRoots.map((root) => realpath(root)));
    if (!roots.some((root) => isWithin(source, root))) throw new Error("Artifact source is outside approved roots.");
    const sourceStat = await stat(source);
    if (!sourceStat.isFile()) throw new Error("Artifact source must be a regular file.");
    if (sourceStat.size > this.#maximumBlobBytes) throw new Error("Artifact exceeds the configured size limit.");
    const temporaryPath = join(this.#options.rootDirectory, "incoming", randomUUID());
    try {
      options?.assertCurrent?.();
      await copyFile(source, temporaryPath);
      options?.assertCurrent?.();
      return await this.finalizeIncoming(temporaryPath, {
        expectedSize: sourceStat.size,
        fileName: options?.fileName ?? basename(source),
        mimeType: options?.mimeType ?? inferMediaType(source),
        ...(options?.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
        ...(options?.assertCurrent === undefined ? {} : { assertCurrent: options.assertCurrent })
      });
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Materialize a trusted, already-open service file without buffering it in
   * a normal RPC payload. The source handle remains owned by the caller.
   */
  async ingestFileHandle(handle: FileHandle, options: ArtifactFileHandleIngestOptions): Promise<ArtifactRecord> {
    if (!Number.isSafeInteger(options.expectedSize) || options.expectedSize < 0) {
      throw new Error("Artifact expected size must be a non-negative safe integer.");
    }
    if (options.expectedSize > this.#maximumBlobBytes) {
      throw new Error("Artifact exceeds the configured size limit.");
    }
    options.signal?.throwIfAborted();
    const temporaryPath = join(this.#options.rootDirectory, "incoming", randomUUID());
    let byteLength = 0;
    const limiter = async function* (chunks: AsyncIterable<Buffer | string>): AsyncGenerator<Buffer> {
      for await (const chunk of chunks) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        byteLength += buffer.byteLength;
        if (byteLength > options.expectedSize) {
          throw new Error("Artifact source changed size or exceeds the configured size limit.");
        }
        yield buffer;
      }
    };
    try {
      const source = handle.createReadStream({ autoClose: false, start: 0 });
      if (options.signal === undefined) {
        await pipeline(source, limiter, createWriteStream(temporaryPath, { flags: "wx", mode: 0o600 }));
      } else {
        await pipeline(source, limiter, createWriteStream(temporaryPath, { flags: "wx", mode: 0o600 }), { signal: options.signal });
      }
      return await this.finalizeIncoming(temporaryPath, {
        expectedSize: options.expectedSize,
        ...(options.fileName === undefined ? {} : { fileName: options.fileName }),
        ...(options.mimeType === undefined ? {} : { mimeType: options.mimeType }),
        ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
        ...(options.beforeFinalize === undefined && options.signal === undefined ? {} : {
          beforeFinalize: async (snapshot: ArtifactSnapshotDigest) => {
            await options.beforeFinalize?.(snapshot);
            options.signal?.throwIfAborted();
          }
        })
      });
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Materialize service-produced bytes without routing them through a public upload ticket. */
  async ingestBytes(
    bytes: Uint8Array | readonly Uint8Array[],
    options?: { fileName?: string; mimeType?: string; expiresAt?: number; distinctRecord?: boolean; assertCurrent?: () => void }
  ): Promise<ArtifactRecord> {
    options?.assertCurrent?.();
    const chunks = "byteLength" in bytes ? [bytes] : bytes;
    const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
    if (size > this.#maximumBlobBytes) throw new Error("Artifact exceeds the configured size limit.");
    const temporaryPath = join(this.#options.rootDirectory, "incoming", randomUUID());
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
      for (const chunk of chunks) {
        options?.assertCurrent?.();
        await handle.writeFile(chunk);
      }
    } catch (error) {
      await handle.close().catch(() => undefined);
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
    await handle.close();
    try {
      return await this.finalizeIncoming(temporaryPath, {
        expectedSize: size,
        ...(options?.fileName === undefined ? {} : { fileName: options.fileName }),
        ...(options?.mimeType === undefined ? {} : { mimeType: options.mimeType }),
        ...(options?.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
        ...(options?.distinctRecord === undefined ? {} : { distinctRecord: options.distinctRecord }),
        ...(options?.assertCurrent === undefined ? {} : { assertCurrent: options.assertCurrent })
      });
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** The native input may resolve these bytes only within the owning send. */
  createDispatchInputArtifacts(assertCurrent: () => void): DispatchInputArtifacts {
    const files = new Map<string, DispatchInputArtifact>();
    let released = false;
    let dispatched = false;
    let cleanup: Promise<void> | undefined;
    const assertAvailable = () => {
      if (released) throw new Error("The temporary input attachments have been released.");
      assertCurrent();
    };
    return {
      stage: async (bytes, options) => {
        assertAvailable();
        if (dispatched || bytes.byteLength === 0 || bytes.byteLength > this.#maximumBlobBytes) {
          throw new Error("The temporary input attachment cannot be staged.");
        }
        const root = await realpath(this.#options.rootDirectory);
        const incoming = join(root, "incoming");
        const directory = await lstat(incoming);
        if (!directory.isDirectory() || directory.isSymbolicLink() || await realpath(incoming) !== incoming) {
          throw new Error("Temporary input storage is unavailable.");
        }
        assertAvailable();
        const id = randomUUID();
        const storagePath = join(incoming, `dispatch-input-${id}`);
        const handle = await open(storagePath, "wx", 0o600);
        try {
          await handle.writeFile(bytes);
          const identity = await handle.stat();
          const blob: BlobRef = {
            id,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            byteLength: bytes.byteLength,
            mimeType: options.mimeType,
            fileName: sanitizeFileName(options.fileName)
          };
          await handle.close();
          assertAvailable();
          if (dispatched) throw new Error("The temporary input attachments already entered dispatch.");
          files.set(id, { ...blob, storagePath, identity, createdAt: this.#now() });
          return blob;
        } catch (error) {
          await handle.close().catch(() => undefined);
          await rm(storagePath, { force: true }).catch(() => undefined);
          throw error;
        }
      },
      run: async send => {
        assertAvailable();
        if (dispatched) throw new Error("The temporary input attachments already entered dispatch.");
        dispatched = true;
        const scope = { files, assertCurrent: assertAvailable, active: true };
        try {
          return await this.#dispatchInputArtifacts.run(scope, send);
        } finally {
          scope.active = false;
        }
      },
      release: () => {
        if (cleanup !== undefined) return cleanup;
        released = true;
        cleanup = Promise.allSettled([...files.values()].map(async file => {
          const current = await lstat(file.storagePath).catch(() => undefined);
          if (current !== undefined && sameFileIdentity(current, file.identity)) {
            await rm(file.storagePath, { force: true });
          }
        })).then(() => { files.clear(); });
        return cleanup;
      }
    };
  }

  async createUploadTicket(input: {
    expectedSha256?: string;
    expectedSize?: number;
    maximumSize?: number;
    mimeType?: string;
    fileName?: string;
    artifactTtlMs?: number;
  }): Promise<{ ticketId: string; secret: string; expiresAt: number }> {
    const maximumSize = Math.min(input.maximumSize ?? this.#maximumBlobBytes, this.#maximumBlobBytes);
    if (input.expectedSize !== undefined && input.expectedSize > maximumSize) throw new Error("Expected upload exceeds its size limit.");
    if (input.artifactTtlMs !== undefined && (!Number.isSafeInteger(input.artifactTtlMs) || input.artifactTtlMs <= 0)) {
      throw new Error("Upload artifact retention must be a positive duration.");
    }
    return this.createTicket({ direction: "upload", maximumSize, ...input });
  }

  async createDownloadTicket(blobId: string): Promise<{ ticketId: string; secret: string; expiresAt: number }> {
    const artifact = await this.requireArtifact(blobId);
    return this.createTicket({ direction: "download", maximumSize: artifact.byteLength, blobId });
  }

  /** Return verified metadata without exposing the repository implementation. */
  async get(blobId: string): Promise<ArtifactRecord> {
    const artifact = await this.requireArtifact(blobId);
    await this.verifyStoragePath(artifact);
    return artifact;
  }

  /** Resolve a blob to a verified regular file for a fenced backend process. */
  async resolveBlobPath(blob: BlobRef): Promise<string> {
    return (await this.resolveBlobFile(blob)).path;
  }

  /** Some native inputs need the original registered bytes behind a format-specific path. */
  async resolveNativeInputFile(blob: BlobRef, format: keyof typeof nativeInputSuffixes | "audio"): Promise<string> {
    if ((format !== "audio" && blob.mimeType.toLowerCase() !== format) || this.dispatchInputArtifact(blob.id) !== undefined) {
      return this.resolveBlobPath(blob);
    }
    const artifact = await this.requireArtifact(blob.id);
    assertBlobIdentity(blob, artifact);
    const suffix = format === "audio" ? nativePromptAudioSuffix(artifact) : nativeInputSuffixes[format];
    if (suffix === undefined) return this.resolveBlobPath(blob);
    const key = `${artifact.storagePath}${suffix}`;
    const operation = this.#nativeInputPublications.get(key) ?? this.withBlobStorage(artifact.storagePath, async () => {
      const current = await this.requireArtifact(blob.id);
      assertBlobIdentity(blob, current);
      return this.prepareNativeInputPath(current, suffix);
    });
    this.#nativeInputPublications.set(key, operation);
    try {
      const path = await operation;
      assertBlobIdentity(blob, await this.requireArtifact(blob.id));
      return path;
    } finally {
      if (this.#nativeInputPublications.get(key) === operation) this.#nativeInputPublications.delete(key);
    }
  }

  private async prepareNativeInputPath(artifact: ArtifactRecord, suffix: NativeInputSuffix): Promise<string> {
    const original = await this.verifyStoragePath(artifact);
    const storagePath = `${original.canonical}${suffix}`;
    const existing = await lstat(storagePath).catch(ignoreMissingArtifactFile);
    if (existing === undefined) {
      const temporary = join(this.#options.rootDirectory, "incoming", randomUUID());
      try {
        await copyFile(original.canonical, temporary, constants.COPYFILE_EXCL);
        const copied = await hashFile(temporary, artifact.byteLength);
        const current = await this.verifyStoragePath(artifact);
        if (copied.sha256 !== artifact.sha256 || copied.byteLength !== artifact.byteLength
          || current.canonical !== original.canonical || !sameFileIdentity(current.info, original.info)) {
          throw new Error("The attachment changed while its native path was prepared.");
        }
        try { await rename(temporary, storagePath); }
        catch (error) {
          // A concurrent reader can publish the same immutable representation.
          if (await lstat(storagePath).catch(ignoreMissingArtifactFile) === undefined) throw error;
        }
      } finally { await rm(temporary, { force: true }); }
    }
    await this.verifyPublishedContent({ ...artifact, storagePath }, suffix);
    return storagePath;
  }

  /** The stored name and verified local file come from the same registered Blob. */
  async resolveBlobFile(blob: BlobRef): Promise<{ readonly path: string; readonly fileName?: string }> {
    const dispatch = this.dispatchInputArtifact(blob.id);
    if (dispatch !== undefined) {
      assertBlobIdentity(blob, dispatch.file);
      return { path: (await dispatch.verify()).canonical, fileName: dispatch.file.fileName };
    }
    const artifact = await this.requireArtifact(blob.id);
    assertBlobIdentity(blob, artifact);
    await this.verifyStoragePath(artifact);
    this.#recordStorageAccess(artifact);
    return { path: artifact.storagePath, fileName: artifact.fileName };
  }

  /** Read a verified blob for Pi's native image RPC payload. */
  /** Capture the requested range from the same byte stream that passes full content verification. */
  async readVerifiedChunk(blob: BlobRef, offset: number, length: number, signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted();
    const artifact = await this.requireArtifact(blob.id);
    assertBlobIdentity(blob, artifact);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > artifact.byteLength
      || !Number.isSafeInteger(length) || length < 1 || length > 65536) throw new Error("Invalid artifact chunk.");
    const result = Buffer.alloc(Math.min(length, artifact.byteLength - offset));
    await this.verifyPublishedContent(artifact, "", (buffer, start) => {
      signal?.throwIfAborted();
      const left = Math.max(start, offset);
      const right = Math.min(start + buffer.length, offset + result.length);
      if (right > left) buffer.copy(result, left - offset, left - start, right - start);
    });
    signal?.throwIfAborted();
    assertBlobIdentity(blob, await this.requireArtifact(blob.id));
    this.#recordStorageAccess(artifact);
    return result;
  }

  async readBlob(blob: BlobRef): Promise<{ readonly data: Uint8Array; readonly mimeType: string }> {
    const dispatch = this.dispatchInputArtifact(blob.id);
    const artifact = dispatch?.file ?? await this.requireArtifact(blob.id);
    assertBlobIdentity(blob, artifact);
    const verify = dispatch?.verify ?? (() => this.verifyStoragePath(artifact));
    const before = await verify();
    const handle = await open(before.canonical, "r");
    try {
      const opened = await handle.stat();
      if (!sameFileIdentity(before.info, opened)) throw new Error("Artifact changed while it was being opened.");
      if (opened.size !== artifact.byteLength) throw new Error("Artifact content changed after it was registered.");
      const data = await handle.readFile();
      const afterHandle = await handle.stat();
      const after = await verify();
      if (after.canonical !== before.canonical
        || !sameFileIdentity(opened, afterHandle)
        || !sameFileIdentity(opened, after.info)
        || data.byteLength !== artifact.byteLength
        || createHash("sha256").update(data).digest("hex") !== artifact.sha256.toLowerCase()) {
        throw new Error("Artifact content changed after it was registered.");
      }
      if (dispatch === undefined) this.#recordStorageAccess(artifact);
      return { data, mimeType: artifact.mimeType };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async acceptUpload(ticketId: string, secret: string, source: Readable): Promise<ArtifactRecord> {
    const ticket = await this.consumeTicket(ticketId, secret, "upload");
    const temporaryPath = join(this.#options.rootDirectory, "incoming", randomUUID());
    const handle = await open(temporaryPath, "wx", 0o600);
    await handle.close();
    let bytes = 0;
    const limiter = async function* (chunks: AsyncIterable<Buffer | string>): AsyncGenerator<Buffer> {
      for await (const chunk of chunks) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buffer.byteLength;
        if (bytes > ticket.maximumSize) throw new Error("Upload exceeds its size limit.");
        yield buffer;
      }
    };
    try {
      await pipeline(source, limiter, createWriteStream(temporaryPath, { flags: "w" }));
      return await this.finalizeIncoming(temporaryPath, {
        ...(ticket.expectedSha256 === undefined ? {} : { expectedSha256: ticket.expectedSha256 }),
        ...(ticket.expectedSize === undefined ? {} : { expectedSize: ticket.expectedSize }),
        ...(ticket.fileName === undefined ? {} : { fileName: ticket.fileName }),
        ...(ticket.mimeType === undefined ? {} : { mimeType: ticket.mimeType }),
        ...(ticket.artifactTtlMs === undefined ? {} : { expiresAt: this.#now() + ticket.artifactTtlMs })
      });
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
  }

  async openDownload(ticketId: string, secret: string, range?: { readonly offset: number; readonly length: number }): Promise<{ artifact: ArtifactRecord; stream: Readable }> {
    const ticket = await this.consumeTicket(ticketId, secret, "download");
    if (ticket.blobId === undefined) throw new Error("Download ticket has no blob binding.");
    const artifact = await this.requireArtifact(ticket.blobId);
    const start = range?.offset ?? 0;
    if (!Number.isSafeInteger(start) || start < 0 || start > artifact.byteLength
      || range !== undefined && (!Number.isSafeInteger(range.length) || range.length <= 0)) throw new Error("Invalid artifact download range.");
    const length = range === undefined ? undefined : Math.min(range.length, artifact.byteLength - start);
    const verified = await this.verifyStoragePath(artifact);
    const handle = await open(verified.canonical, "r");
    try {
      const opened = await handle.stat();
      if (!sameFileIdentity(verified.info, opened) || opened.size !== artifact.byteLength) {
        throw new Error("Artifact changed while its download stream was being opened.");
      }
      // Bind the stream to the verified handle. Opening by path after the
      // verification would leave a replace-with-symlink race between those
      // two operations. autoClose transfers handle ownership to the stream.
      this.#recordStorageAccess(artifact);
      if (length === 0) {
        await handle.close();
        return { artifact, stream: Readable.from([]) };
      }
      return { artifact, stream: handle.createReadStream({ autoClose: true, start,
        ...(length === undefined ? {} : { end: start + length - 1 }) }) };
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  }

  #recordStorageAccess(artifact: ArtifactRecord): void {
    if (!artifact.mimeType.startsWith("image/")) return;
    try {
      this.#options.repository.recordStorageAccess?.(artifact.id, this.#now());
    } catch {
      // Optional retention bookkeeping must not interrupt reads.
    }
  }

  async garbageCollect(): Promise<number> {
    const now = this.#now();
    const records = await this.#options.repository.deleteExpiredArtifacts(now);
    const failures: unknown[] = [];
    let collected = 0;
    for (const record of records) {
      try {
        const removed = await this.withBlobStorage(record.storagePath, async () => {
          const verified = await this.verifyStoragePath(record).catch(ignoreMissingArtifactFile);
          if (await this.#options.repository.hasLiveStorageReference(record.storagePath)) return false;
          for (const suffix of artifactInputFileSuffixes) {
            const native = await this.verifyStoragePath({ ...record, storagePath: `${record.storagePath}${suffix}` }, suffix).catch(ignoreMissingArtifactFile);
            if (native !== undefined) await unlink(native.canonical).catch(ignoreMissingArtifactFile);
          }
          return verified !== undefined && await unlink(verified.canonical).then(() => true, ignoreMissingArtifactFile);
        });
        if (removed) collected += 1;
      } catch (error) {
        failures.push(error);
      }
    }
    for (const pending of await this.#options.repository.listExpiredPublications(now)) {
      try {
        await this.withBlobStorage(pending.storagePath, async () => {
          if (!await this.#options.repository.hasLiveStorageReference(pending.storagePath)
            && await publicationFileIdentity(pending.storagePath).catch(ignoreMissingArtifactFile) === pending.fileIdentity) {
            const verified = await this.verifyStoragePath(pending);
            if (await publicationFileIdentity(verified.canonical) === pending.fileIdentity) {
              await unlink(verified.canonical);
              collected += 1;
            }
          }
          await this.#options.repository.clearPublication(pending.id);
        });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, "Some expired artifact files could not be removed.");
    return collected;
  }

  private async createTicket(input: Omit<TransferTicket, "id" | "secretDigest" | "expiresAt">): Promise<{ ticketId: string; secret: string; expiresAt: number }> {
    const ticketId = randomUUID();
    const secret = randomBytes(24).toString("base64url");
    const expiresAt = this.#now() + this.#ticketTtlMs;
    await this.#options.repository.createTransferTicket({
      ...input,
      id: ticketId,
      secretDigest: hashText(secret),
      expiresAt
    });
    return { ticketId, secret, expiresAt };
  }

  private async consumeTicket(id: string, secret: string, direction: TransferTicket["direction"]): Promise<TransferTicket> {
    const ticket = await this.#options.repository.consumeTransferTicket(id, hashText(secret), direction, this.#now());
    if (ticket === undefined) throw new Error("Transfer ticket is invalid, expired, already used, or has the wrong direction.");
    return ticket;
  }

  private async finalizeIncoming(temporaryPath: string, input: {
    distinctRecord?: boolean;
    expectedSha256?: string;
    expectedSize?: number;
    fileName?: string;
    mimeType?: string;
    expiresAt?: number;
    beforeFinalize?: (snapshot: ArtifactSnapshotDigest) => Promise<void>;
    assertCurrent?: () => void;
  }): Promise<ArtifactRecord> {
    const { sha256, byteLength } = await hashFile(temporaryPath, this.#maximumBlobBytes);
    if (input.expectedSha256 !== undefined && input.expectedSha256.toLowerCase() !== sha256) {
      await rm(temporaryPath, { force: true });
      throw new Error("Artifact SHA-256 does not match the declared value.");
    }
    if (input.expectedSize !== undefined && input.expectedSize !== byteLength) {
      await rm(temporaryPath, { force: true });
      throw new Error("Artifact size does not match the declared value.");
    }
    const storagePath = join(this.#options.rootDirectory, "blobs", sha256.slice(0, 2), sha256.slice(2, 4), sha256);
    const fileName = input.fileName === undefined ? undefined : sanitizeFileName(input.fileName);
    const mimeType = input.mimeType ?? inferMediaType(fileName ?? "");
    const publish = async (): Promise<ArtifactRecord> => {
      await input.beforeFinalize?.({ sha256, byteLength });
      const record: ArtifactRecord = {
        id: randomUUID(),
        sha256,
        byteLength,
        mimeType,
        ...(fileName === undefined ? {} : { fileName }),
        storagePath,
        createdAt: this.#now(),
        ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt })
      };
      input.assertCurrent?.();
      const { expiresAt } = record;
      if (expiresAt !== undefined) {
        // A restart between rename and registration must leave GC proof, without exposing an unreadable Artifact.
        const fileIdentity = await publicationFileIdentity(temporaryPath);
        if (fileIdentity === undefined) throw new Error("Staged Artifact is not a private regular file.");
        await this.#options.repository.stagePublication({ id: record.id, storagePath, sha256, expiresAt, fileIdentity });
      }
      try {
        await this.publishIncoming(temporaryPath, record, input.assertCurrent);
      } catch (error) {
        // A staged file still in incoming was never moved to its Blob path.
        if (expiresAt !== undefined && await lstat(temporaryPath).then(info => info.isFile(), () => false)) {
          await this.#options.repository.clearPublication(record.id);
        }
        throw error;
      }
      input.assertCurrent?.();
      if (expiresAt === undefined && !input.distinctRecord) {
        const existing = await this.#options.repository.findPermanentArtifact({
          storagePath, mimeType, ...(fileName === undefined ? {} : { fileName })
        });
        input.assertCurrent?.();
        if (existing !== undefined) return existing;
      }
      await this.#options.repository.putArtifact(record);
      return record;
    };
    return this.withBlobStorage(storagePath, publish);
  }

  // The canonical bytes and format-specific input copies share their storage lifetime.
  private async withBlobStorage<T>(storagePath: string, perform: () => Promise<T>): Promise<T> {
    const operation = (this.#blobOperations.get(storagePath) ?? Promise.resolve()).then(perform);
    const settled = operation.then(() => undefined, () => undefined);
    this.#blobOperations.set(storagePath, settled);
    try {
      return await operation;
    } finally {
      if (this.#blobOperations.get(storagePath) === settled) this.#blobOperations.delete(storagePath);
    }
  }

  private async publishIncoming(temporaryPath: string, published: Pick<ArtifactRecord, "storagePath" | "sha256" | "byteLength">,
    assertCurrent?: () => void): Promise<void> {
    const { storagePath } = published;
    await mkdir(dirname(storagePath), { recursive: true });
    const existing = await lstat(storagePath).catch(ignoreMissingArtifactFile);
    if (existing !== undefined) {
      if (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1) {
        throw new Error("Artifact storage entry is not a private regular file.");
      }
      // Reuse an authenticated Blob without changing the inode under active readers.
      const verified = await this.verifyPublishedContent(published).then(() => true, () => false);
      if (verified) {
        await rm(temporaryPath, { force: true });
        return;
      }
    }
    assertCurrent?.();
    try {
      await rename(temporaryPath, storagePath);
    } catch (error) {
      try { await this.verifyPublishedContent(published); }
      catch { throw error; }
      await rm(temporaryPath, { force: true });
      return;
    }
    try { await this.verifyPublishedContent(published); }
    catch {
      // Another identical publisher may have replaced the path. Acquire fresh proof once.
      await this.verifyPublishedContent(published);
    }
  }

  private async requireArtifact(id: string): Promise<ArtifactRecord> {
    const artifact = await this.#options.repository.getArtifact(id);
    if (artifact === undefined || (artifact.expiresAt !== undefined && artifact.expiresAt <= this.#now())) {
      throw new Error("Artifact does not exist or has expired.");
    }
    return artifact;
  }

  private dispatchInputArtifact(id: string) {
    const scope = this.#dispatchInputArtifacts.getStore();
    const file = scope?.files.get(id);
    if (scope === undefined || file === undefined) return undefined;
    return { file, verify: async () => {
      if (!scope.active) throw new Error("The temporary input dispatch has ended.");
      scope.assertCurrent();
      const canonical = await realpath(file.storagePath);
      const info = await lstat(file.storagePath);
      scope.assertCurrent();
      if (!scope.active || canonical !== file.storagePath || !info.isFile()
        || info.isSymbolicLink() || info.nlink !== 1 || !sameFileIdentity(info, file.identity)) {
        throw new Error("The temporary input attachment changed.");
      }
      return { canonical, info };
    } };
  }

  private async verifyPublishedContent(artifact: Pick<ArtifactRecord, "storagePath" | "sha256" | "byteLength">,
    suffix: "" | NativeInputSuffix = "", onChunk?: (buffer: Buffer, start: number) => void): Promise<void> {
    const before = await this.verifyStoragePath(artifact, suffix);
    const handle = await open(before.canonical, "r");
    try {
      const opened = await handle.stat();
      if (!sameFileIdentity(before.info, opened) || opened.nlink !== 1 || opened.size !== artifact.byteLength) {
        throw new Error("Artifact storage entry changed before publication verification.");
      }
      const actual = await hashFile(handle, this.#maximumBlobBytes, onChunk);
      const afterHandle = await handle.stat();
      const after = await this.verifyStoragePath(artifact, suffix);
      if (after.canonical !== before.canonical || !sameFileIdentity(opened, afterHandle) || !sameFileIdentity(opened, after.info)
        || actual.byteLength !== artifact.byteLength || actual.sha256 !== artifact.sha256) {
        throw new Error("Artifact content changed during publication verification.");
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private async verifyStoragePath(artifact: Pick<ArtifactRecord, "storagePath" | "sha256">, suffix: "" | NativeInputSuffix = ""): Promise<{
    readonly canonical: string;
    readonly info: Awaited<ReturnType<typeof lstat>>;
  }> {
    const canonicalRoot = await realpath(join(this.#options.rootDirectory, "blobs"));
    const direct = await lstat(artifact.storagePath);
    if (!direct.isFile() || direct.isSymbolicLink() || direct.nlink !== 1) {
      throw new Error("Artifact storage entry is not a private regular file.");
    }
    const canonical = await realpath(artifact.storagePath);
    if (!isWithin(canonical, canonicalRoot)) throw new Error("Artifact storage path escaped its root.");
    const expectedCanonical = resolve(
      canonicalRoot,
      artifact.sha256.slice(0, 2),
      artifact.sha256.slice(2, 4),
      `${artifact.sha256}${suffix}`
    );
    if (resolve(canonical) !== expectedCanonical) {
      throw new Error("Artifact storage path does not match its content-addressed identity.");
    }
    const info = await lstat(canonical);
    if (!info.isFile() || info.isSymbolicLink() || !sameFileIdentity(direct, info)) {
      throw new Error("Artifact storage entry changed during path verification.");
    }
    return { canonical, info };
  }
}

const nativeInputSuffixes = { "application/pdf": ".pdf", "image/gif": ".gif" } as const;
const artifactInputFileSuffixes = [...Object.values(nativeInputSuffixes), ...NATIVE_PROMPT_AUDIO_SUFFIXES];
type NativeInputSuffix = (typeof artifactInputFileSuffixes)[number];

export function originalArtifactStoragePath(path: string): string {
  const suffix = artifactInputFileSuffixes.find(value => path.endsWith(value));
  return suffix === undefined ? path : path.slice(0, -suffix.length);
}

async function publicationFileIdentity(path: string): Promise<string | undefined> {
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) return undefined;
  // Renaming the staged file changes ctime while retaining these fields.
  return [info.dev, info.ino, info.size, info.mtimeNs].join(":");
}

function ignoreMissingArtifactFile(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
  return undefined;
}

function sameFileIdentity(
  left: Awaited<ReturnType<typeof lstat>>,
  right: Awaited<ReturnType<typeof lstat>>
): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.birthtimeMs === right.birthtimeMs
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs;
}

async function hashFile(source: string | FileHandle, maximumBytes: number, onChunk?: (buffer: Buffer, start: number) => void): Promise<{ sha256: string; byteLength: number }> {
  const hash = createHash("sha256");
  let byteLength = 0;
  const stream = typeof source === "string" ? createReadStream(source) : source.createReadStream({ autoClose: false, emitClose: false });
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    byteLength += buffer.byteLength;
    if (byteLength > maximumBytes) throw new Error("Artifact exceeds the configured size limit.");
    onChunk?.(buffer, byteLength - buffer.byteLength);
    hash.update(buffer);
  }
  return { sha256: hash.digest("hex"), byteLength };
}

function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}


function sanitizeFileName(value: string): string {
  const safe = basename(value).replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim();
  return safe === "" || safe === "." || safe === ".." ? "artifact" : safe;
}

function assertBlobIdentity(expected: BlobRef, actual: ArtifactRecord): void {
  if (
    expected.sha256.toLowerCase() !== actual.sha256.toLowerCase() ||
    expected.byteLength !== actual.byteLength ||
    expected.mimeType !== actual.mimeType
  ) {
    throw new Error("Blob reference does not match the registered artifact metadata.");
  }
}
