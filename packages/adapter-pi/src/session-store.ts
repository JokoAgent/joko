import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, type Stats } from "node:fs";
import { link, lstat, mkdir, open, opendir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ImportPortableNativeSessionResult, NativeSessionBinding, PortableNativeMessageIdentity, RemoteWorkspaceBinding } from "@joko/core";
import { recoverNativeHistoryPublish } from "@joko/core/native-history-publish";
import { asPiError, piError, redactedDiagnostic } from "./errors.js";
import { MAX_SAFE_PI_JSONL_RECORD_BYTES, StrictJsonLineDecoder } from "./jsonl.js";
import { isRecord } from "./protocol.js";

export interface PiNativeSessionInfo {
  readonly path: string;
  readonly id?: string;
  readonly cwd?: string;
  readonly name?: string;
  readonly parentSession?: string;
  readonly createdAt: number;
  readonly modifiedAt: number;
  readonly messageCount: number;
  readonly firstMessage?: string;
  readonly state: "ready" | "error";
  readonly error?: string;
}

export interface PiExternalSessionSource {
  /** Adapter-opaque reference. It intentionally contains no source path. */
  readonly reference: string;
  /** Canonical, read-only discovery root. Never exposed through product contracts. */
  readonly root: string;
  /** Canonical source file. It is revalidated before any bytes are copied. */
  readonly path: string;
  readonly workspaceRoot: string;
  readonly targetId: string;
  readonly nativeSessionId: string;
  readonly sha256: string;
  readonly identity: {
    readonly dev: number;
    readonly ino: number;
    readonly size: number;
    readonly mtimeMs: number;
    readonly ctimeMs: number;
  };
}

export interface PiExternalNativeSessionInfo extends PiNativeSessionInfo {
  readonly source: PiExternalSessionSource;
}

export interface PiPortableNativeSession {
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly nativeSessionId: string;
}

export interface PiPortableSessionImportOptions {
  readonly workspaceRoot: string;
  readonly generation: number;
  readonly nativeSessionId?: string;
  readonly maximumBytes?: number;
  readonly messageIdentities?: readonly PortableNativeMessageIdentity[];
  readonly activeEntryId?: string | null;
  readonly reportImportedEntryIds?: boolean;
  readonly assertCurrent?: () => void;
}

export interface PiDetachedForkMaterialization {
  readonly binding: NativeSessionBinding;
  readonly parentSession: string;
  readonly entries: readonly unknown[];
}

const DEFAULT_PORTABLE_SESSION_LIMIT_BYTES = 512 * 1024 * 1024;
interface ExternalScanBudget {
  entriesLeft: number;
  bytesLeft: number;
  truncated: boolean;
}
type PiCustomEntry = Extract<ReturnType<SessionManager["getEntries"]>[number], { type: "custom" }>;

function remoteFreshWorkspaceRoot(workspaceRoot: string, binding: RemoteWorkspaceBinding): string {
  const paths = binding.kind === "device_peer" && /^[A-Za-z]:\\/u.test(binding.workspaceRoot) ? win32 : posix;
  if (workspaceRoot !== binding.workspaceRoot || !paths.isAbsolute(workspaceRoot)
    || paths.normalize(workspaceRoot) !== workspaceRoot || workspaceRoot.includes("\0")) {
    throw piError("PI_SESSION_MATERIALIZATION_WORKSPACE_INVALID", "Remote native Session workspace identity is invalid", "session");
  }
  return workspaceRoot;
}

export class PiSessionStore {
  readonly root: string;
  readonly sessionsRoot: string;
  readonly trashRoot: string;

  constructor(sessionRoot: string) {
    if (!isAbsolute(sessionRoot) || resolve(sessionRoot) !== sessionRoot) {
      throw piError("PI_INVALID_SESSION_ROOT", "Pi Session Root must be a normalized absolute path", "session");
    }
    this.root = sessionRoot;
    this.sessionsRoot = resolve(this.root, "sessions");
    this.trashRoot = resolve(this.root, "trash", "sessions");
  }

  async initialize(): Promise<void> {
    try {
      await mkdir(this.root, { recursive: true });
      const rootInfo = await lstat(this.root);
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || !samePath(await realpath(this.root), this.root)) {
        throw piError("PI_SESSION_ROOT_UNSAFE", "Pi Session Root must be a canonical regular directory", "session");
      }
      await Promise.all([mkdir(this.sessionsRoot, { recursive: true }), mkdir(this.trashRoot, { recursive: true })]);
      for (const path of [this.sessionsRoot, this.trashRoot]) {
        const info = await lstat(path);
        if (!info.isDirectory() || info.isSymbolicLink()) {
          throw piError("PI_SESSION_DIRECTORY_UNSAFE", "Managed Pi session storage contains a symlink or non-directory", "session");
        }
        const canonical = await realpath(path);
        assertContained(await realpath(this.root), canonical);
        if (!samePath(canonical, path)) {
          throw piError("PI_SESSION_DIRECTORY_ALIAS_DENIED", "Managed Pi session storage contains a path alias or parent junction", "session");
        }
      }
    } catch (error) {
      throw asPiError(error, {
        code: "PI_SESSION_STORE_INIT_FAILED",
        phase: "session",
        retryable: true,
        recovery: "Ensure the service account can create the managed Pi session and trash directories."
      });
    }
  }

  /** Reserve the identity through the public native manager before the Host
   * records it. Materialization and runtime startup happen after that receipt. */
  reserveFreshSession(workspaceRoot: string, generation: number): NativeSessionBinding {
    const manager = SessionManager.create(workspaceRoot, this.sessionsRoot);
    const opaqueRef = manager.getSessionFile();
    if (opaqueRef === undefined) throw piError("PI_SESSION_IDENTITY_MISSING", "Pi did not reserve a fresh native Session", "session");
    return { opaqueRef, nativeSessionId: manager.getSessionId(), generation };
  }

  async list(workspaceRoot?: string): Promise<readonly PiNativeSessionInfo[]> {
    try {
      await this.initialize();
      const files = await collectSessionFiles(this.sessionsRoot);
      const canonicalWorkspace = workspaceRoot ? await realpath(resolve(workspaceRoot)) : undefined;
      const values: PiNativeSessionInfo[] = [];
      for (const path of files) {
        const parsed = await inspectSessionFile(path);
        if (canonicalWorkspace && parsed.cwd) {
          const canonicalCwd = await realpath(resolve(parsed.cwd)).catch(() => undefined);
          if (!canonicalCwd || !samePath(canonicalCwd, canonicalWorkspace)) continue;
        } else if (canonicalWorkspace) {
          continue;
        }
        values.push(parsed);
      }
      values.sort((left, right) => right.modifiedAt - left.modifiedAt || left.path.localeCompare(right.path));
      return values;
    } catch (error) {
      throw asPiError(error, {
        code: "PI_SESSION_LIST_FAILED",
        phase: "session",
        retryable: true,
        recovery: "Retry after the managed session directory is stable and accessible."
      });
    }
  }

  async binding(path: string, generation: number): Promise<NativeSessionBinding> {
    try {
      const safePath = await this.assertManagedSession(path);
      const info = await inspectSessionFile(safePath);
      if (info.state === "error" || !info.id) {
        throw piError("PI_SESSION_INVALID", `Cannot bind invalid Pi session '${safePath}'`, "session", {
          recovery: "Restore or repair the native JSONL session before resuming it."
        });
      }
      return { opaqueRef: safePath, nativeSessionId: info.id, generation };
    } catch (error) {
      throw asPiError(error, {
        code: "PI_SESSION_BIND_FAILED",
        phase: "session",
        recovery: "Select a valid managed native JSONL session and retry."
      });
    }
  }

  /**
   * Discover upstream Pi JSONL without adopting or mutating its storage root.
   * Only histories whose persisted cwd resolves to the authorized workspace are
   * projected; the returned product reference is opaque and path-free.
   */
  async listExternal(
    roots: readonly string[],
    workspaceRoot: string,
    targetId = workspaceRoot
  ): Promise<{ sessions: PiExternalNativeSessionInfo[]; truncated: boolean }> {
    const canonicalWorkspace = await canonicalWorkspaceRoot(workspaceRoot);
    const budget: ExternalScanBudget = { entriesLeft: 16_384, bytesLeft: 2 * DEFAULT_PORTABLE_SESSION_LIMIT_BYTES, truncated: false };
    const values: PiExternalNativeSessionInfo[] = [];
    const seenRoots = new Set<string>();
    for (const configuredRoot of roots) {
      if (budget.entriesLeft <= 0 || budget.bytesLeft <= 0) { budget.truncated = true; break; }
      const root = await canonicalExternalSessionRoot(configuredRoot);
      if (root === undefined) continue;
      const rootKey = pathKey(root);
      if (seenRoots.has(rootKey)) continue;
      seenRoots.add(rootKey);
      if (pathsOverlap(root, this.root)) {
        throw piError(
          "PI_EXTERNAL_SESSION_ROOT_OVERLAP",
          "External Pi history discovery must not overlap managed Session storage",
          "session",
          { recovery: "Choose a separate read-only upstream Pi sessions directory." }
        );
      }
      const files = await collectSessionFiles(root, budget);
      for (const path of files) {
        if (budget.bytesLeft <= 0) { budget.truncated = true; break; }
        assertContained(root, path);
        const before = await lstat(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (before === undefined || !ownedSessionFile(before, DEFAULT_PORTABLE_SESSION_LIMIT_BYTES)) continue;
        const parsed = await inspectSessionFile(path, { workspaceRoot: canonicalWorkspace, observed: before, budget });
        if (parsed.state !== "ready" || parsed.id === undefined || parsed.sha256 === undefined) continue;
        const source: PiExternalSessionSource = {
          reference: externalSessionReference(root, path, before, targetId, parsed.sha256),
          root,
          path,
          workspaceRoot: canonicalWorkspace,
          targetId,
          nativeSessionId: parsed.id,
          sha256: parsed.sha256,
          identity: externalFileIdentity(before)
        };
        values.push({ ...parsed, source });
      }
    }
    values.sort((left, right) => right.modifiedAt - left.modifiedAt || left.source.reference.localeCompare(right.source.reference));
    return { sessions: values, truncated: budget.truncated };
  }

  externalBindingReference(source: PiExternalSessionSource): string {
    return join(this.sessionsRoot, "shared", `${externalCopyId(source)}.jsonl`);
  }

  /**
   * Revalidate and copy one previously discovered upstream history into the
   * managed store. The source is opened read-only and never becomes a runtime
   * binding; portable import rewrites the header to a new managed identity.
   */
  async importExternalSession(
    source: PiExternalSessionSource,
    options: PiPortableSessionImportOptions & { readonly targetId?: string }
  ): Promise<NativeSessionBinding> {
    const limit = portableSessionLimit(options.maximumBytes);
    const canonicalWorkspace = await canonicalWorkspaceRoot(options.workspaceRoot);
    if (source.targetId !== (options.targetId ?? options.workspaceRoot) || !samePath(source.workspaceRoot, canonicalWorkspace)) {
      throw piError(
        "PI_EXTERNAL_SESSION_WORKSPACE_MISMATCH",
        "The upstream Pi history does not belong to the selected workspace",
        "session",
        { recovery: "Rescan and select the history from its matching Target." }
      );
    }
    const root = await canonicalExternalSessionRoot(source.root, true);
    if (root === undefined || !samePath(root, source.root) || pathsOverlap(root, this.root)) {
      throw piError(
        "PI_EXTERNAL_SESSION_SOURCE_UNAVAILABLE",
        "The upstream Pi history root is no longer available for import",
        "session",
        { retryable: true, recovery: "Restore the same upstream Pi history root and rescan." }
      );
    }
    if (!isAbsolute(source.path) || resolve(source.path) !== source.path) {
      throw piError("PI_EXTERNAL_SESSION_PATH_DENIED", "The upstream Pi history reference is invalid", "session");
    }
    assertContained(root, source.path);
    const pathInfo = await lstat(source.path).catch((error) => {
      throw piError(
        "PI_EXTERNAL_SESSION_SOURCE_UNAVAILABLE",
        "The upstream Pi history is no longer available for import",
        "session",
        { retryable: true, recovery: "Restore the same upstream Pi history file and rescan.", cause: error }
      );
    });
    if (!pathInfo.isFile() || pathInfo.isSymbolicLink()) {
      throw piError("PI_EXTERNAL_SESSION_PATH_DENIED", "The upstream Pi history must be a regular non-symlink file", "session");
    }
    const canonicalPath = await realpath(source.path).catch((error) => {
      throw piError("PI_EXTERNAL_SESSION_PATH_DENIED", "The upstream Pi history path cannot be resolved safely", "session", { cause: error });
    });
    assertContained(root, canonicalPath);
    if (!samePath(canonicalPath, source.path) || !sameExternalIdentity(source.identity, pathInfo)) {
      throw externalSessionChanged();
    }
    if (pathInfo.size > limit) {
      throw piError("PI_EXTERNAL_SESSION_TOO_LARGE", "The upstream Pi history exceeds the import size limit", "session");
    }
    if (!ownedSessionFile(pathInfo, limit)
      || externalSessionReference(root, canonicalPath, pathInfo, source.targetId, source.sha256) !== source.reference) {
      throw externalSessionChanged();
    }
    const snapshot = await inspectSessionFile(canonicalPath, {
      workspaceRoot: canonicalWorkspace, observed: pathInfo, retainBytes: true
    });
    if (snapshot.bytes === undefined || snapshot.sha256 !== source.sha256 || snapshot.id !== source.nativeSessionId) {
      throw externalSessionChanged();
    }
    return this.#materializePortableSession(snapshot.bytes, {
      workspaceRoot: canonicalWorkspace, generation: options.generation, maximumBytes: limit
    }, source);
  }

  async exportPortableSession(
    path: string,
    maximumBytes = DEFAULT_PORTABLE_SESSION_LIMIT_BYTES
  ): Promise<PiPortableNativeSession> {
    const limit = portableSessionLimit(maximumBytes);
    const source = await this.#locateManagedSession(path, true);
    return this.#readPortableSessionFile(source.path, source.info, limit);
  }

  async readStoredPortableSession(binding: NativeSessionBinding): Promise<PiPortableNativeSession | undefined> {
    if (!binding.nativeSessionId) throw piError("PI_SESSION_PORTABLE_BINDING_MISSING", "Portable export requires an exact native Session identity", "session");
    const source = await this.#locateManagedSession(binding.opaqueRef, false);
    if (!samePath(source.path, binding.opaqueRef)) {
      throw piError("PI_SESSION_PATH_DENIED", "Portable export requires the original managed Session path", "session");
    }
    if (source.info === undefined) {
      const latest = await lstat(source.path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (latest === undefined && samePath(await managedRealpath(dirname(source.path)), dirname(source.path))) return undefined;
      throw portableSessionExportChanged();
    }
    const native = await this.#readPortableSessionFile(source.path, source.info, DEFAULT_PORTABLE_SESSION_LIMIT_BYTES);
    if (native.nativeSessionId !== binding.nativeSessionId) {
      throw piError("PI_SESSION_EXPORT_IDENTITY_MISMATCH", "The native Session file no longer matches the task binding", "session");
    }
    return native;
  }

  async #readPortableSessionFile(path: string, observed: Stats, limit: number): Promise<PiPortableNativeSession> {
    const flags = process.platform === "win32" ? "r" : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const handle = await open(path, flags).catch((error) => {
      throw asPiError(error, {
        code: "PI_SESSION_EXPORT_OPEN_FAILED",
        phase: "session",
        retryable: true,
        recovery: "Retry after the native Session file is stable and readable."
      });
    });
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.isSymbolicLink() || before.size > limit) {
        if (before.size > limit) {
          throw piError("PI_SESSION_EXPORT_TOO_LARGE", "Native Session exceeds the portable package limit", "session");
        }
        throw piError("PI_SESSION_EXPORT_UNSAFE", "Native Session export requires a regular non-symlink file", "session");
      }
      if (!sameFileSnapshot(observed, before) || !samePath(await managedRealpath(path), path)) throw portableSessionExportChanged();
      const bytes = await handle.readFile();
      const after = await handle.stat();
      const published = await lstat(path);
      if (!sameFileSnapshot(before, after) || !published.isFile() || published.isSymbolicLink()
        || !sameFileSnapshot(after, published) || !samePath(await managedRealpath(path), path)) throw portableSessionExportChanged();
      const inspected = inspectPortableSessionBytes(bytes, limit);
      return {
        bytes,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        nativeSessionId: inspected.nativeSessionId
      };
    } finally {
      await handle.close();
    }
  }

  async importPortableSession(
    source: Uint8Array,
    options: PiPortableSessionImportOptions
  ): Promise<ImportPortableNativeSessionResult> {
    return this.#materializePortableSession(source, options);
  }

  async #materializePortableSession(
    source: Uint8Array,
    options: PiPortableSessionImportOptions,
    external?: PiExternalSessionSource
  ): Promise<ImportPortableNativeSessionResult> {
    const limit = portableSessionLimit(options.maximumBytes);
    if (!Number.isSafeInteger(options.generation) || options.generation < 1) {
      throw piError("PI_SESSION_IMPORT_GENERATION_INVALID", "Portable Session generation is invalid", "session");
    }
    const canonicalWorkspace = await canonicalWorkspaceRoot(options.workspaceRoot);
    const desiredId = external === undefined ? options.nativeSessionId ?? randomUUID() : externalCopyId(external);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(desiredId)) {
      throw piError("PI_SESSION_IMPORT_ID_INVALID", "Portable native Session ID is invalid", "session");
    }
    const importedEntryIds = options.reportImportedEntryIds ? new Set<string>() : undefined;
    const { bytes: normalized, confirmed } = rewritePortableSessionBytes(source, canonicalWorkspace, desiredId, limit,
      options.messageIdentities, options.activeEntryId, importedEntryIds);
    await this.initialize();
    const sharedRoot = join(this.sessionsRoot, "shared");
    await mkdir(sharedRoot, { recursive: true });
    const directoryInfo = await lstat(sharedRoot);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
      throw piError("PI_SESSION_IMPORT_DIRECTORY_UNSAFE", "Portable Session import directory is unsafe", "session");
    }
    const canonicalSharedRoot = await realpath(sharedRoot);
    assertContained(await realpath(this.sessionsRoot), canonicalSharedRoot);
    if (!samePath(canonicalSharedRoot, sharedRoot)) {
      throw piError("PI_SESSION_IMPORT_DIRECTORY_ALIAS_DENIED", "Portable Session import directory is aliased", "session");
    }
    const digest = createHash("sha256").update(normalized).digest("hex");
    if (external !== undefined) {
      const target = this.externalBindingReference(external);
      await publishExclusiveSessionCopy(target, normalized, digest);
      const binding = await this.binding(target, options.generation);
      if (binding.nativeSessionId !== desiredId) throw externalSessionChanged();
      return binding;
    }
    const target = join(canonicalSharedRoot, importedEntryIds === undefined
      ? `${digest.slice(0, 24)}-${randomUUID()}.jsonl` : `external-import-${desiredId}.jsonl`);
    let published = false;
    try {
      options.assertCurrent?.();
      if (importedEntryIds !== undefined) {
        published = await publishExclusiveSessionCopy(target, normalized, digest, { assertCurrent: options.assertCurrent });
      } else {
        const handle = await open(target, "wx", 0o600);
        published = true;
        try { await handle.writeFile(normalized); }
        finally { await handle.close(); }
      }
      const binding = await this.binding(target, options.generation);
      if (binding.nativeSessionId !== desiredId) {
        throw piError("PI_SESSION_IMPORT_ID_MISMATCH", "Portable native Session identity could not be materialized", "session");
      }
      options.assertCurrent?.();
      return { ...binding, ...(confirmed.length === 0 ? {} : { confirmedMessageIdentities: confirmed }),
        ...(importedEntryIds === undefined ? {} : { importedEntryIds: [...importedEntryIds] }) };
    } catch (error) {
      if (published) await unlink(target).catch(() => undefined);
      throw asPiError(error, {
        code: "PI_SESSION_IMPORT_WRITE_FAILED",
        phase: "session",
        retryable: true,
        recovery: "Retry after the managed Session storage becomes writable."
      });
    }
  }

  /**
   * Some native runtimes expose a fresh Session identity before flushing its
   * first JSONL record. Materialize that exact empty identity so a product
   * Session is resumable even when no user turn has been dispatched yet.
   */
  async materializeFreshSession(input: {
    readonly binding: NativeSessionBinding;
    readonly workspaceRoot: string;
    /** A mirror of an identity already materialized by the remote authority. */
    readonly remoteWorkspace?: RemoteWorkspaceBinding;
  }): Promise<NativeSessionBinding> {
    const nativeSessionId = input.binding.nativeSessionId;
    if (nativeSessionId === undefined) {
      throw piError("PI_SESSION_MATERIALIZATION_ID_MISSING", "Fresh native Session identity is missing", "session");
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(nativeSessionId)) {
      throw piError("PI_SESSION_MATERIALIZATION_ID_INVALID", "Fresh native Session identity is invalid", "session");
    }
    const [target, workspaceRoot] = await Promise.all([
      this.assertManagedSessionReference(input.binding.opaqueRef, { requireExists: false }),
      input.remoteWorkspace === undefined
        ? canonicalWorkspaceRoot(input.workspaceRoot)
        : Promise.resolve(remoteFreshWorkspaceRoot(input.workspaceRoot, input.remoteWorkspace))
    ]);
    const header = `${JSON.stringify({
      type: "session",
      version: CURRENT_SESSION_VERSION,
      id: nativeSessionId,
      timestamp: new Date().toISOString(),
      cwd: workspaceRoot
    })}\n`;
    let created = false;
    try {
      await writeFile(target, header, { flag: "wx", mode: 0o600 });
      created = true;
      return await this.#confirmMaterializedFreshSession(
        target,
        nativeSessionId,
        input.binding.generation,
        workspaceRoot,
        input.remoteWorkspace
      );
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        return this.#confirmMaterializedFreshSession(
          target,
          nativeSessionId,
          input.binding.generation,
          workspaceRoot,
          input.remoteWorkspace
        );
      }
      if (created) await unlink(target).catch(() => undefined);
      throw asPiError(error, {
        code: "PI_SESSION_MATERIALIZATION_FAILED",
        phase: "session",
        retryable: true,
        recovery: "Retry after the managed native Session directory is stable and writable."
      });
    }
  }

  async #confirmMaterializedFreshSession(
    path: string,
    nativeSessionId: string,
    generation: number,
    workspaceRoot: string,
    remoteWorkspace?: RemoteWorkspaceBinding
  ): Promise<NativeSessionBinding> {
    const binding = await this.binding(path, generation);
    const info = await inspectSessionFile(binding.opaqueRef);
    const observedWorkspace = info.cwd === undefined
      ? undefined
      : remoteWorkspace === undefined
        ? await canonicalWorkspaceRoot(info.cwd).catch(() => undefined)
        : remoteFreshWorkspaceRoot(info.cwd, remoteWorkspace);
    if (
      binding.nativeSessionId !== nativeSessionId
      || info.state !== "ready"
      || observedWorkspace === undefined
      || !samePath(observedWorkspace, workspaceRoot)
      || info.parentSession !== undefined
    ) {
      throw piError(
        "PI_SESSION_MATERIALIZATION_CONFLICT",
        "Fresh native Session storage belongs to a different identity or workspace",
        "session",
        { recovery: "Reconcile the exact managed native Session before retrying creation." }
      );
    }
    return binding;
  }

  /** Stage Pi's exact private setup while the process still owns its runtime
   * directory. The caller must stop that process before publishing its JSONL. */
  async prepareRebuiltSession(input: {
    readonly binding: NativeSessionBinding;
    readonly assertCurrent?: () => void;
    readonly workspaceRoot: string;
    readonly artifactDirectory: string;
    readonly fileName: string;
    readonly handoff: string;
    readonly reason: string;
  }): Promise<() => Promise<NativeSessionBinding>> {
    const invalid = () => piError("PI_CONTEXT_REBUILD_RECEIPT_INVALID",
      "Pi did not confirm the requested context rebuild setup", "session");
    const { binding, artifactDirectory, fileName } = input;
    if (!/^joko-context-rebuild-[a-f0-9-]{36}\.txt$/.test(fileName)
      || !samePath(await realpath(artifactDirectory), artifactDirectory)) throw invalid();
    const path = join(artifactDirectory, fileName + ".setup");
    const info = await lstat(path).catch(() => undefined);
    const limit = Math.min(DEFAULT_PORTABLE_SESSION_LIMIT_BYTES, Buffer.byteLength(JSON.stringify(input.handoff)) + 64 * 1024);
    if (!info || !ownedSessionFile(info, limit) || info.nlink !== 1
      || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) throw invalid();
    let setup: unknown;
    try {
      const buffer = Buffer.allocUnsafe(info.size);
      await readOwnedSessionBytes(path, info, (chunk, offset) => { chunk.copy(buffer, offset); });
      setup = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
    } catch { throw invalid(); }
    if (!isRecord(setup) || setup.fileName !== fileName || setup.sessionFile !== binding.opaqueRef
      || !isRecord(setup.header) || !Array.isArray(setup.entries) || !setup.entries.length) throw invalid();
    const { header, entries } = setup;
    if (header.type !== "session" || header.version !== CURRENT_SESSION_VERSION || header.parentSession !== undefined
      || typeof header.id !== "string" || header.id !== binding.nativeSessionId || typeof header.timestamp !== "string"
      || typeof header.cwd !== "string" || !isAbsolute(header.cwd) || resolve(header.cwd) !== header.cwd
      || !samePath(header.cwd, await canonicalWorkspaceRoot(input.workspaceRoot))) throw invalid();
    const reason = input.reason === "context_overflow" || input.reason === "prompt_timeout" || input.reason === "message_rewind"
      ? input.reason : "message_deletion";
    let parent: string | null = null;
    const ids = new Set<string>();
    for (const [index, entry] of entries.entries()) {
      if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id || ids.has(entry.id)
        || entry.parentId !== parent || typeof entry.timestamp !== "string") throw invalid();
      if (index === entries.length - 1) {
        if (entry.type !== "custom_message" || entry.customType !== "joko-context-rebuild-handoff"
          || entry.display !== false || entry.content !== input.handoff
          || !isRecord(entry.details) || entry.details.reason !== reason) throw invalid();
      } else if (entry.type !== "model_change" && entry.type !== "thinking_level_change") throw invalid();
      ids.add(entry.id);
      parent = entry.id;
    }
    const bytes = Buffer.from([header, ...entries].map(record => JSON.stringify(record)).join("\n") + "\n");
    return async () => {
      const target = await this.assertManagedSessionReference(binding.opaqueRef, { requireExists: false });
      if (target !== binding.opaqueRef || !samePath(dirname(target), this.sessionsRoot)
        || !samePath(await realpath(this.sessionsRoot), this.sessionsRoot)) throw invalid();
      let linked: Stats | undefined;
      let observed: Stats | undefined;
      try {
        await publishExclusiveSessionCopy(target, bytes, createHash("sha256").update(bytes).digest("hex"), {
          assertCurrent: input.assertCurrent, onLinked: identity => { linked = identity; }
        });
        observed = await lstat(target);
        if (linked && !sameIdentity(linked, observed)) throw invalid();
        if (!ownedSessionFile(observed, bytes.length) || observed.size !== bytes.length || observed.nlink !== 1) throw invalid();
        await readOwnedSessionBytes(target, observed, (chunk, offset) => {
          if (!chunk.equals(bytes.subarray(offset, offset + chunk.length))) throw invalid();
        });
        input.assertCurrent?.();
      } catch {
        // A retired queue item cannot leave a discoverable handoff. Remove
        // only our own exclusive, unchanged copy, never a pre-existing file.
        if (linked && observed && sameIdentity(linked, observed) && observed.nlink === 1 && observed.size === bytes.length
          && linked.mtimeMs === observed.mtimeMs) {
          const current = await lstat(target).catch(() => undefined);
          if (current && sameFileSnapshot(observed, current)) await unlink(target);
        }
        throw piError("PI_CONTEXT_REBUILD_PUBLICATION_FAILED", "Pi's exact rebuilt Session could not be confirmed on disk", "session");
      }
      return binding;
    };
  }

  async materializeDetachedFork(input: PiDetachedForkMaterialization): Promise<NativeSessionBinding> {
    if (input.binding.nativeSessionId === undefined) {
      throw piError("PI_FORK_MATERIALIZATION_ID_MISSING", "Detached fork has no native Session identity", "session");
    }
    const nativeSessionId = input.binding.nativeSessionId;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(nativeSessionId)) {
      throw piError("PI_FORK_MATERIALIZATION_ID_INVALID", "Detached fork native Session identity is invalid", "session");
    }
    const [target, parentSession] = await Promise.all([
      this.assertManagedSessionReference(input.binding.opaqueRef, { requireExists: false }),
      this.assertManagedSession(input.parentSession)
    ]);
    const parentInfo = await inspectSessionFile(parentSession);
    if (parentInfo.state !== "ready" || typeof parentInfo.cwd !== "string" || parentInfo.cwd.trim() === "" || parentInfo.cwd.includes("\0")) {
      throw piError("PI_FORK_MATERIALIZATION_SOURCE_INVALID", "Detached fork source has no valid native workspace", "session");
    }
    const existing = await lstat(target).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    if (existing) return this.#confirmMaterializedFork(target, nativeSessionId, input.binding.generation);

    if (input.entries.length > 1_000_000) {
      throw piError("PI_FORK_MATERIALIZATION_RECORD_LIMIT", "Detached fork contains too many native records", "session");
    }
    const timestamp = new Date().toISOString();
    const records: Record<string, unknown>[] = [{
      type: "session",
      version: CURRENT_SESSION_VERSION,
      id: nativeSessionId,
      timestamp,
      cwd: parentInfo.cwd,
      parentSession
    }];
    for (const value of input.entries) {
      if (
        !isRecord(value)
        || value.type === "session"
        || typeof value.type !== "string"
        || typeof value.id !== "string"
        || (value.parentId !== null && typeof value.parentId !== "string")
      ) {
        throw piError("PI_FORK_MATERIALIZATION_RECORD_INVALID", "Detached fork contains an invalid native record", "session");
      }
      records.push(value);
    }
    const lines: string[] = [];
    let outputBytes = 0;
    for (const record of records) {
      const line = JSON.stringify(record);
      const recordBytes = Buffer.byteLength(line, "utf8");
      if (recordBytes > MAX_SAFE_PI_JSONL_RECORD_BYTES) {
        throw piError("PI_FORK_MATERIALIZATION_RECORD_TOO_LARGE", "Detached fork contains an oversized native record", "session");
      }
      outputBytes += recordBytes + 1;
      if (!Number.isSafeInteger(outputBytes) || outputBytes > DEFAULT_PORTABLE_SESSION_LIMIT_BYTES) {
        throw piError("PI_FORK_MATERIALIZATION_TOO_LARGE", "Detached fork exceeds the native Session size limit", "session");
      }
      lines.push(line);
    }
    let created = false;
    try {
      await writeFile(target, Buffer.from(`${lines.join("\n")}\n`, "utf8"), { flag: "wx", mode: 0o600 });
      created = true;
      return await this.#confirmMaterializedFork(target, nativeSessionId, input.binding.generation);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        return this.#confirmMaterializedFork(target, nativeSessionId, input.binding.generation);
      }
      if (created) await unlink(target).catch(() => undefined);
      throw asPiError(error, {
        code: "PI_FORK_MATERIALIZATION_FAILED",
        phase: "session",
        retryable: true,
        recovery: "Keep the source Session attached and retry detached fork materialization."
      });
    }
  }

  async #confirmMaterializedFork(path: string, nativeSessionId: string, generation: number): Promise<NativeSessionBinding> {
    const binding = await this.binding(path, generation);
    if (binding.nativeSessionId !== nativeSessionId) {
      throw piError("PI_FORK_MATERIALIZATION_ID_MISMATCH", "Detached fork path belongs to another native Session", "session", {
        recovery: "Reconcile the detached native Session list before retrying the fork."
      });
    }
    return binding;
  }

  /** Bind a remote native deletion to the exact closed mirror or its one keyed
   * recovery file. Neither an unrelated file nor a missing pair is a receipt. */
  async remoteTrashCandidate(binding: NativeSessionBinding, cwd: string, recoveryKey: string) {
    if (!/^[a-f0-9]{64}$/u.test(recoveryKey) || !binding.nativeSessionId) throw portableSessionExportChanged();
    const source = await this.assertManagedSessionReference(binding.opaqueRef, { requireExists: false });
    const trash = await lstat(this.trashRoot);
    if (!samePath(dirname(source), this.sessionsRoot) || !samePath(source, binding.opaqueRef)
      || !trash.isDirectory() || trash.isSymbolicLink() || !samePath(await realpath(this.trashRoot), this.trashRoot)) {
      throw portableSessionExportChanged();
    }
    const fileName = basename(source);
    const destination = join(this.trashRoot, recoveryKey + "-" + fileName);
    const inspect = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    const [active, recovered] = await Promise.all([inspect(source), inspect(destination)]);
    const info = active ?? recovered;
    if (!info || (active && recovered) || !ownedSessionFile(info, DEFAULT_PORTABLE_SESSION_LIMIT_BYTES)
      || info.nlink !== 1) throw portableSessionExportChanged();
    const data = await this.#readPortableSessionFile(active ? source : destination, info, DEFAULT_PORTABLE_SESSION_LIMIT_BYTES);
    const newline = data.bytes.indexOf(10);
    if (newline < 1 || newline > 65536) throw portableSessionExportChanged();
    const header: unknown = JSON.parse(Buffer.from(data.bytes.subarray(0, newline)).toString("utf8"));
    if (!isRecord(header) || header["version"] !== CURRENT_SESSION_VERSION || header["cwd"] !== cwd
      || data.nativeSessionId !== binding.nativeSessionId) throw portableSessionExportChanged();
    return { fileName, nativeSessionId: data.nativeSessionId, sha256: data.sha256, recoveryKey };
  }

  async moveToTrash(path: string, recoveryKey?: string): Promise<string> {
    if (recoveryKey !== undefined && !/^[a-f0-9]{64}$/u.test(recoveryKey)) {
      throw piError("PI_SESSION_TRASH_KEY_INVALID", "Native session trash recovery key is invalid", "session");
    }
    const safePath = recoveryKey === undefined
      ? await this.assertManagedSession(path)
      : await this.assertManagedSessionReference(path, { requireExists: false });
    await mkdir(this.trashRoot, { recursive: true }).catch((error) => {
      throw asPiError(error, {
        code: "PI_SESSION_TRASH_UNAVAILABLE",
        phase: "session",
        retryable: true,
        recovery: "Ensure the service account can write the managed Pi trash directory."
      });
    });
    const trashInfo = await lstat(this.trashRoot);
    if (!trashInfo.isDirectory() || trashInfo.isSymbolicLink()
        || !samePath(await realpath(this.trashRoot), this.trashRoot)) {
      throw piError("PI_SESSION_TRASH_UNSAFE", "Managed Pi trash storage is not a canonical directory", "session");
    }
    const target = join(
      this.trashRoot,
      recoveryKey === undefined
        ? `${Date.now()}-${randomUUID()}-${basename(safePath)}`
        : `${recoveryKey}-${basename(safePath)}`
    );
    if (recoveryKey !== undefined) {
      const [sourceInfo, targetInfo] = await Promise.all([
        lstat(safePath).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        }),
        lstat(target).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        })
      ]);
      if (targetInfo !== undefined) {
        if (!targetInfo.isFile() || targetInfo.isSymbolicLink()
            || !samePath(await realpath(target), target)) {
          throw piError("PI_SESSION_TRASH_RECOVERY_UNSAFE", "Recovered native session trash entry is unsafe", "session");
        }
        if (sourceInfo === undefined) return target;
        throw piError("PI_SESSION_TRASH_RECOVERY_CONFLICT", "Both the native session and its recovered trash entry exist", "session", {
          stateMayHaveChanged: true,
          recovery: "Inspect the exact managed Session and trash entry before retrying deletion."
        });
      }
      if (sourceInfo === undefined) {
        throw piError("PI_SESSION_NOT_FOUND", `Native Pi session '${safePath}' and its recovered trash entry do not exist`, "session", {
          stateMayHaveChanged: true,
          recovery: "Restore the exact native Session or reconcile the recorded remote deletion before retrying."
        });
      }
      await this.assertManagedSession(safePath);
    }
    try {
      await rename(safePath, target);
      return target;
    } catch (error) {
      throw piError("PI_SESSION_DELETE_FAILED", `Failed to move native session '${safePath}' to managed trash`, "session", {
        recovery: "Stop all runtimes using the session and retry; the JSONL file was not intentionally unlinked.",
        cause: error
      });
    }
  }

  /** Read-only proof for one previously dispatched, keyed native trash move. */
  async inspectTrashMove(binding: NativeSessionBinding, recoveryKey: string): Promise<"present" | "absent" | "unknown"> {
    if (!/^[a-f0-9]{64}$/u.test(recoveryKey) || binding.nativeSessionId === undefined) return "unknown";
    const safePath = await this.assertManagedSessionReference(binding.opaqueRef, { requireExists: false });
    const trashInfo = await lstat(this.trashRoot);
    if (!trashInfo.isDirectory() || trashInfo.isSymbolicLink()
      || !samePath(await realpath(this.trashRoot), this.trashRoot)) return "unknown";
    const trashPath = join(this.trashRoot, `${recoveryKey}-${basename(safePath)}`);
    const absentIfMissing = async (path: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> =>
      lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
    const [source, trash] = await Promise.all([absentIfMissing(safePath), absentIfMissing(trashPath)]);
    if (source !== undefined && trash !== undefined) return "unknown";
    if (source !== undefined) {
      const inspected = await this.binding(safePath, binding.generation);
      return inspected.nativeSessionId === binding.nativeSessionId ? "present" : "unknown";
    }
    if (trash === undefined) return "absent";
    if (!trash.isFile() || trash.isSymbolicLink()
      || !samePath(await realpath(trashPath), trashPath)) return "unknown";
    const inspected = await inspectSessionFile(trashPath);
    return inspected.state === "ready" && inspected.id === binding.nativeSessionId ? "absent" : "unknown";
  }

  async assertManagedSession(path: string): Promise<string> {
    return this.assertManagedSessionReference(path, { requireExists: true });
  }

  async assertManagedSessionReference(path: string, options: { readonly requireExists: boolean }): Promise<string> {
    return (await this.#locateManagedSession(path, options.requireExists)).path;
  }

  #locateManagedSession(path: string, requireExists: true): Promise<{ readonly path: string; readonly info: Stats }>;
  #locateManagedSession(path: string, requireExists: boolean): Promise<{ readonly path: string; readonly info?: Stats }>;
  async #locateManagedSession(path: string, requireExists: boolean): Promise<{ readonly path: string; readonly info?: Stats }> {
    if (!isAbsolute(path) || extname(path).toLowerCase() !== ".jsonl") {
      throw piError("PI_SESSION_PATH_DENIED", "Native session reference is not an absolute JSONL path", "session");
    }
    const resolved = resolve(path);
    assertContained(this.sessionsRoot, resolved);
    const info = await lstat(resolved).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" && !requireExists) return undefined;
      throw piError("PI_SESSION_NOT_FOUND", `Native Pi session '${resolved}' does not exist`, "session", {
        recovery: "Select another session or restore the missing native JSONL file.",
        cause: error
      });
    });
    if (!info) {
      const canonicalRoot = await managedRealpath(this.sessionsRoot);
      const canonicalParent = await managedRealpath(dirname(resolved));
      assertContained(canonicalRoot, canonicalParent);
      return { path: resolved };
    }
    if (!info.isFile() || info.isSymbolicLink()) {
      throw piError("PI_SESSION_PATH_DENIED", "Native session reference must be a regular non-symlink file", "session");
    }
    const canonical = await managedRealpath(resolved);
    assertContained(await managedRealpath(this.sessionsRoot), canonical);
    return { path: canonical, info };
  }
}

async function collectSessionFiles(root: string, budget?: ExternalScanBudget): Promise<string[]> {
  const canonicalRoot = await realpath(root);
  if (budget && !samePath(root, canonicalRoot)) throw externalSessionChanged();
  const result: string[] = [];
  const visit = async (directory: string, depth: number): Promise<void> => {
    if (budget && depth > 32) { budget.truncated = true; return; }
    const before = await lstat(directory);
    if (!before.isDirectory() || before.isSymbolicLink()) {
      throw piError("PI_SESSION_DIRECTORY_UNSAFE", "Managed Pi session tree contains a symlink or non-directory", "session");
    }
    const canonicalDirectory = await realpath(directory);
    if (budget && (!ownedByHostUser(before) || !samePath(directory, canonicalDirectory))) return;
    assertContained(canonicalRoot, canonicalDirectory);
    const localFiles: string[] = [];
    for await (const entry of await opendir(directory)) {
      if (budget && budget.entriesLeft-- <= 0) { budget.truncated = true; break; }
      const path = join(directory, entry.name);
      const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!info || info.isSymbolicLink() || budget && !ownedByHostUser(info)) continue;
      const canonical = await realpath(path);
      if (budget && !samePath(path, canonical)) continue;
      assertContained(canonicalRoot, canonical);
      if (info.isDirectory() && entry.isDirectory()) {
        await visit(path, depth + 1);
      } else if (info.isFile() && entry.isFile() && extname(entry.name).toLowerCase() === ".jsonl") {
        localFiles.push(canonical);
      }
    }
    const after = await lstat(directory);
    if (!after.isDirectory() || after.isSymbolicLink() || !sameIdentity(before, after) || after.mtimeMs !== before.mtimeMs) {
      throw piError("PI_SESSION_DIRECTORY_RACE", "Managed Pi session tree changed while it was being listed", "session", {
        retryable: true,
        recovery: "Retry the native session listing after session creation or deletion settles."
      });
    }
    result.push(...localFiles);
  };
  await visit(canonicalRoot, 0);
  return result;
}

async function inspectSessionFile(
  path: string,
  external?: { readonly workspaceRoot: string; readonly observed: Stats; readonly retainBytes?: boolean; readonly budget?: ExternalScanBudget }
): Promise<PiNativeSessionInfo & { readonly sha256?: string; readonly bytes?: Buffer }> {
  const fileStat = external?.observed ?? await stat(path);
  let id: string | undefined;
  let cwd: string | undefined;
  let name: string | undefined;
  let parentSession: string | undefined;
  let messageCount = 0;
  let firstMessage: string | undefined;
  try {
    const hash = external && createHash("sha256");
    const bytes = external?.retainBytes ? Buffer.allocUnsafe(fileStat.size) : undefined;
    let records = 0;
    const decoder = new StrictJsonLineDecoder({
      maxRecordBytes: Math.min(Math.max(1, fileStat.size), MAX_SAFE_PI_JSONL_RECORD_BYTES),
      onValue(value) {
        if (external !== undefined) {
          records++;
          if (records === 1 && !externalProjectHeader(value, external.workspaceRoot)
            || records > 1 && (!isRecord(value) || value.type === "session")
            || records > 1_000_000) throw externalSessionChanged();
        }
        if (!isRecord(value) || typeof value.type !== "string") return;
        if (value.type === "session") {
          if (typeof value.id === "string") id = value.id;
          if (typeof value.cwd === "string") cwd = value.cwd;
          if (typeof value.parentSession === "string") parentSession = value.parentSession;
          return;
        }
        if (value.type === "session_info" && typeof value.name === "string") name = value.name;
        if (value.type !== "message" || !isRecord(value.message)) return;
        messageCount++;
        if (firstMessage === undefined && value.message.role === "user") {
          firstMessage = extractMessageText(value.message).slice(0, 500) || undefined;
        }
      }
    });
    if (external !== undefined && hash !== undefined) {
      await readOwnedSessionBytes(path, fileStat, (chunk, offset) => {
        if (external.budget) {
          external.budget.bytesLeft -= chunk.length;
          if (external.budget.bytesLeft < 0) {
            external.budget.truncated = true;
            throw piError("PI_EXTERNAL_SCAN_LIMIT", "The Pi history discovery byte limit was reached", "session");
          }
        }
        decoder.push(chunk);
        hash.update(chunk);
        if (bytes !== undefined) chunk.copy(bytes, offset);
      });
    } else {
      for await (const chunk of createReadStream(path, { highWaterMark: 64 * 1024 })) {
        decoder.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk as Buffer);
      }
    }
    decoder.end();
    if (!id) throw piError("PI_SESSION_HEADER_MISSING", "Session JSONL does not contain a valid header", "session");
    return {
      path,
      id,
      cwd,
      name,
      parentSession,
      createdAt: fileStat.birthtimeMs || fileStat.ctimeMs,
      modifiedAt: fileStat.mtimeMs,
      messageCount,
      firstMessage,
      state: "ready",
      ...(hash === undefined ? {} : { sha256: hash.digest("hex") }),
      ...(bytes === undefined ? {} : { bytes })
    };
  } catch (error) {
    return {
      path,
      createdAt: fileStat.birthtimeMs || fileStat.ctimeMs,
      modifiedAt: fileStat.mtimeMs,
      messageCount,
      state: "error",
      error: redactedDiagnostic(error)
    };
  }
}

function extractMessageText(message: Record<string, unknown>): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((block): block is Record<string, unknown> => isRecord(block) && block.type === "text" && typeof block.text === "string")
    .map((block) => String(block.text))
    .join("\n");
}

function inspectPortableSessionBytes(
  bytes: Uint8Array,
  maximumBytes: number
): { readonly nativeSessionId: string } {
  if (bytes.byteLength === 0 || bytes.byteLength > maximumBytes) {
    throw piError("PI_SESSION_PORTABLE_SIZE_INVALID", "Portable native Session size is invalid", "session");
  }
  let nativeSessionId: string | undefined;
  let records = 0;
  const decoder = new StrictJsonLineDecoder({
    maxRecordBytes: Math.min(bytes.byteLength, maximumBytes, MAX_SAFE_PI_JSONL_RECORD_BYTES),
    onValue(value) {
      records += 1;
      if (records > 1_000_000) {
        throw piError("PI_SESSION_PORTABLE_RECORD_LIMIT", "Portable native Session contains too many records", "session");
      }
      if (records !== 1 || !isRecord(value) || value.type !== "session" || typeof value.id !== "string") {
        if (records === 1) {
          throw piError("PI_SESSION_PORTABLE_HEADER_INVALID", "Portable native Session has no valid leading header", "session");
        }
        return;
      }
      if (value.id.length === 0 || value.id.length > 128 || value.id.includes("\0")) {
        throw piError("PI_SESSION_PORTABLE_ID_INVALID", "Portable native Session identity is invalid", "session");
      }
      nativeSessionId = value.id;
    }
  });
  try {
    decoder.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    decoder.end();
  } catch (error) {
    throw piError("PI_SESSION_PORTABLE_JSONL_INVALID", "Portable native Session JSONL is invalid", "session", {
      recovery: "Choose a complete native Session export with strict JSONL framing.",
      cause: error
    });
  }
  if (!nativeSessionId) {
    throw piError("PI_SESSION_PORTABLE_HEADER_INVALID", "Portable native Session has no valid leading header", "session");
  }
  return { nativeSessionId };
}

function rewritePortableSessionBytes(
  source: Uint8Array,
  workspaceRoot: string,
  nativeSessionId: string,
  maximumBytes: number,
  messageIdentities: readonly PortableNativeMessageIdentity[] = [],
  activeEntryId?: string | null,
  importedEntryIds?: Set<string>
): { readonly bytes: Buffer; readonly confirmed: readonly PortableNativeMessageIdentity[] } {
  inspectPortableSessionBytes(source, maximumBytes);
  const requested = new Map(messageIdentities.map(identity => [identity.entryId, identity]));
  const seen = new Set<string>();
  const confirmed = new Map<string, PortableNativeMessageIdentity>();
  const positionIds = activeEntryId === undefined ? undefined : new Set<string>();
  const lines: string[] = [];
  let recordIndex = 0;
  let outputBytes = 0;
  let lastEntryId: string | null = null;
  let selectedEntryCount = 0;
  const appendRecord = (entry: Record<string, unknown> | PiCustomEntry) => {
    const line = JSON.stringify(entry);
    outputBytes += Buffer.byteLength(line, "utf8") + 1;
    if (!Number.isSafeInteger(outputBytes) || outputBytes > maximumBytes) {
      throw piError("PI_SESSION_PORTABLE_SIZE_INVALID", "Rewritten portable native Session exceeds the size limit", "session");
    }
    lines.push(line);
  };
  const decoder = new StrictJsonLineDecoder({
    maxRecordBytes: Math.min(source.byteLength, maximumBytes, MAX_SAFE_PI_JSONL_RECORD_BYTES),
    onValue(value) {
      recordIndex += 1;
      if (!isRecord(value)) {
        throw piError("PI_SESSION_PORTABLE_RECORD_INVALID", "Portable native Session contains a non-object record", "session");
      }
      let next: Record<string, unknown> = value;
      if (recordIndex === 1) {
        next = { ...value, id: nativeSessionId, cwd: workspaceRoot };
        delete next.parentSession;
      } else if (value.type === "session") {
        throw piError("PI_SESSION_PORTABLE_HEADER_DUPLICATED", "Portable native Session contains a duplicate header", "session");
      }
      if (recordIndex > 1 && typeof value.id === "string") {
        importedEntryIds?.add(value.id);
        positionIds?.add(value.id);
        lastEntryId = value.id;
        if (value.id === activeEntryId) selectedEntryCount += 1;
        const expected = requested.get(value.id);
        if (expected !== undefined) {
          if (seen.has(value.id)) confirmed.delete(value.id);
          else if (value.type === "message" && isRecord(value.message) && value.message.role === expected.role) {
            confirmed.set(value.id, expected);
          }
          seen.add(value.id);
        }
      }
      appendRecord(next);
    }
  });
  try {
    decoder.push(Buffer.from(source.buffer, source.byteOffset, source.byteLength));
    decoder.end();
  } catch (error) {
    throw piError("PI_SESSION_PORTABLE_REWRITE_FAILED", "Portable native Session could not be safely rewritten", "session", {
      recovery: "Choose a complete native Session export and a canonical destination workspace.",
      cause: error
    });
  }
  if (activeEntryId !== undefined && activeEntryId !== null && selectedEntryCount !== 1) {
    throw piError("PI_SESSION_PORTABLE_POSITION_INVALID", "The exported native history position is absent or ambiguous.", "session");
  }
  if (activeEntryId !== undefined && activeEntryId !== lastEntryId) {
    // Pi reopens at the last serialized entry. A custom entry retains the
    // selected parent without putting another message into model context.
    let id = randomUUID();
    while (positionIds?.has(id)) id = randomUUID();
    appendRecord({
      type: "custom", id, parentId: activeEntryId, timestamp: new Date().toISOString(), customType: "joko.portable_position"
    } satisfies PiCustomEntry);
  }
  return { bytes: Buffer.from(`${lines.join("\n")}\n`, "utf8"), confirmed: [...confirmed.values()] };
}

async function canonicalWorkspaceRoot(workspaceRoot: string): Promise<string> {
  if (!isAbsolute(workspaceRoot) || resolve(workspaceRoot) !== workspaceRoot) {
    throw piError("PI_SESSION_IMPORT_WORKSPACE_INVALID", "Portable Session workspace must be a normalized absolute path", "session");
  }
  try {
    const info = await lstat(workspaceRoot);
    const canonical = await realpath(workspaceRoot);
    if (!info.isDirectory() || info.isSymbolicLink() || !samePath(canonical, workspaceRoot)) {
      throw piError("PI_SESSION_IMPORT_WORKSPACE_UNSAFE", "Portable Session workspace must be a canonical regular directory", "session");
    }
    return canonical;
  } catch (error) {
    throw asPiError(error, {
      code: "PI_SESSION_IMPORT_WORKSPACE_UNAVAILABLE",
      phase: "session",
      recovery: "Select an existing canonical workspace on the service node."
    });
  }
}

function portableSessionLimit(value: number | undefined): number {
  const limit = value ?? DEFAULT_PORTABLE_SESSION_LIMIT_BYTES;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEFAULT_PORTABLE_SESSION_LIMIT_BYTES) {
    throw piError("PI_SESSION_PORTABLE_LIMIT_INVALID", "Portable Session byte limit is invalid", "session");
  }
  return limit;
}

function assertContained(root: string, candidate: string): void {
  const suffix = relative(resolve(root), resolve(candidate));
  if (suffix !== "" && (suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix))) {
    throw piError("PI_SESSION_PATH_ESCAPE", "Native session path escapes the managed session root", "session");
  }
}

function sameIdentity(left: { dev: number; ino: number }, right: { dev: number; ino: number }): boolean {
  return left.dev === right.dev && (left.ino === 0 || right.ino === 0 || left.ino === right.ino);
}

function externalFileIdentity(value: {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}): PiExternalSessionSource["identity"] {
  return {
    dev: value.dev,
    ino: value.ino,
    size: value.size,
    mtimeMs: value.mtimeMs,
    ctimeMs: value.ctimeMs
  };
}

function sameExternalIdentity(
  expected: PiExternalSessionSource["identity"],
  actual: { readonly dev: number; readonly ino: number; readonly size: number; readonly mtimeMs: number; readonly ctimeMs: number }
): boolean {
  return sameIdentity(expected, actual) &&
    expected.size === actual.size &&
    expected.mtimeMs === actual.mtimeMs &&
    expected.ctimeMs === actual.ctimeMs;
}

function sameFileSnapshot(
  left: { readonly dev: number; readonly ino: number; readonly size: number; readonly mtimeMs: number; readonly ctimeMs: number },
  right: { readonly dev: number; readonly ino: number; readonly size: number; readonly mtimeMs: number; readonly ctimeMs: number }
): boolean {
  return sameIdentity(left, right) &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs;
}

function portableSessionExportChanged(): ReturnType<typeof piError> {
  return piError("PI_SESSION_EXPORT_RACE", "Native Session changed while it was being exported", "session", {
    retryable: true,
    recovery: "Retry after the active turn and native Session write settle."
  });
}

function ownedByHostUser(info: Stats): boolean {
  const uid = process.geteuid?.() ?? process.getuid?.();
  return uid === undefined || info.uid === uid;
}

function ownedSessionFile(info: Stats, limit: number): boolean {
  return info.isFile() && !info.isSymbolicLink() && ownedByHostUser(info)
    && Number.isSafeInteger(info.size) && info.size > 0 && info.size <= limit;
}

function externalProjectHeader(value: unknown, workspace: string): boolean {
  if (!isRecord(value) || value.type !== "session" || typeof value.id !== "string"
    || !value.id || value.id.length > 128 || value.id.includes("\0")
    || typeof value.cwd !== "string" || !isAbsolute(value.cwd) || value.cwd.split(sep === "/" ? "/" : /[\\/]/u).includes("..")
    || !samePath(value.cwd, workspace)) return false;
  const version = value.version ?? 1;
  return typeof version === "number" && Number.isInteger(version) && version >= 1 && version <= CURRENT_SESSION_VERSION;
}

async function readOwnedSessionBytes(
  path: string, observed: Stats, consume: (chunk: Buffer, offset: number) => void
): Promise<void> {
  const flags = process.platform === "win32" ? "r" : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(path, flags);
  try {
    const before = await handle.stat();
    if (!ownedSessionFile(before, DEFAULT_PORTABLE_SESSION_LIMIT_BYTES) || !sameFileSnapshot(observed, before)
      || !samePath(await realpath(path), path)) throw externalSessionChanged();
    let offset = 0;
    while (offset < before.size) {
      // The decoder may retain a slice until the next LF. Give each read its own buffer.
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, before.size - offset));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (bytesRead === 0) throw externalSessionChanged();
      consume(chunk.subarray(0, bytesRead), offset);
      offset += bytesRead;
    }
    const published = await lstat(path);
    if (!sameFileSnapshot(before, await handle.stat()) || !ownedSessionFile(published, before.size)
      || !sameFileSnapshot(before, published) || !samePath(await realpath(path), path)) throw externalSessionChanged();
  } finally {
    await handle.close();
  }
}

function externalCopyId(source: PiExternalSessionSource): string {
  const identity = JSON.stringify([source.targetId, pathKey(source.workspaceRoot), source.nativeSessionId]);
  return "pi-import-" + createHash("sha256").update(identity).digest("hex");
}

const PI_COPY_STAGING_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/u;

async function publishExclusiveSessionCopy(target: string, bytes: Buffer, digest: string,
  verifiedCopy?: { readonly assertCurrent?: () => void; readonly onLinked?: (identity: Stats) => void }): Promise<boolean> {
  const temp = join(dirname(target), randomUUID() + ".tmp");
  const handle = await open(temp, "wx", 0o600);
  let staged: Stats | undefined;
  try {
    try {
      await handle.writeFile(bytes);
      if (verifiedCopy) await handle.sync();
      if (verifiedCopy?.onLinked) staged = await handle.stat();
    } finally { await handle.close(); }
    verifiedCopy?.assertCurrent?.();
    try {
      // Publish a complete copy once, including across simultaneous accepts.
      await link(temp, target);
      if (staged) verifiedCopy?.onLinked?.(staged);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw piError("PI_EXTERNAL_SESSION_PUBLISH_FAILED", "The managed Pi history could not be published", "session", {
          cause: error, recovery: "Check write permissions and hard-link support in managed session storage."
        });
      }
      const conflict = () => piError("PI_EXTERNAL_SESSION_COPY_CONFLICT", "The managed copy has different history", "session", {
        recovery: "Open the existing managed Pi session for this project."
      });
      if (verifiedCopy) await recoverNativeHistoryPublish(target, bytes, PI_COPY_STAGING_NAME, verifiedCopy.assertCurrent);
      const observed = await lstat(target);
      if (!ownedSessionFile(observed, bytes.length) || observed.size !== bytes.length || verifiedCopy && observed.nlink !== 1) throw conflict();
      const existing = createHash("sha256");
      await readOwnedSessionBytes(target, observed, chunk => { existing.update(chunk); });
      if (existing.digest("hex") !== digest) throw conflict();
      return false;
    }
  } finally {
    await unlink(temp).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
  }
}

function externalSessionReference(
  root: string,
  path: string,
  identity: { readonly dev: number; readonly ino: number; readonly size: number; readonly mtimeMs: number; readonly ctimeMs: number },
  targetId: string,
  sha256: string
): string {
  const digest = createHash("sha256")
    .update("joko-pi-external-session-v2\0")
    .update(JSON.stringify([targetId, sha256]))
    .update("\0")
    .update(root)
    .update("\0")
    .update(path)
    .update("\0")
    .update(JSON.stringify(externalFileIdentity(identity)))
    .digest("hex");
  return `pi-external-session:${digest}`;
}

let windowsRootOwner: { path: string; observed: Stats; expiresAt: number; owned: Promise<boolean> } | undefined;

function windowsUserOwnsRoot(path: string, observed: Stats, fresh: boolean): Promise<boolean> {
  if (!fresh && windowsRootOwner?.path === path && windowsRootOwner.expiresAt > Date.now()
    && sameFileSnapshot(windowsRootOwner.observed, observed)) return windowsRootOwner.owned;
  const systemRoot = process.env["SystemRoot"];
  if (!systemRoot || !win32.isAbsolute(systemRoot)) return Promise.resolve(false);
  const command = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$acl = [IO.Directory]::GetAccessControl($env:JOKO_PI_HISTORY_ROOT)",
    "$sid = $acl.GetOwner([Security.Principal.SecurityIdentifier])",
    "if (!$sid.Equals([Security.Principal.WindowsIdentity]::GetCurrent().User)) { exit 1 }"
  ].join("; ");
  const owned = new Promise<boolean>(done => {
    execFile(command, ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { SystemRoot: systemRoot, JOKO_PI_HISTORY_ROOT: path },
      windowsHide: true, timeout: 5000, maxBuffer: 4096
    }, error => done(error === null));
  });
  windowsRootOwner = { path, observed, expiresAt: Date.now() + 60_000, owned };
  return owned;
}

async function canonicalExternalSessionRoot(path: string, freshOwner = false): Promise<string | undefined> {
  if (process.platform === "win32" && path.startsWith("\\\\")) return undefined;
  if (!isAbsolute(path) || resolve(path) !== path) {
    throw piError("PI_EXTERNAL_SESSION_ROOT_INVALID", "External Pi history root must be a normalized absolute path", "session");
  }
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw piError(
      "PI_EXTERNAL_SESSION_ROOT_UNAVAILABLE",
      "External Pi history root could not be inspected",
      "session",
      { retryable: true, cause: error }
    );
  });
  if (info === undefined || !ownedByHostUser(info)) return undefined;
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw piError("PI_EXTERNAL_SESSION_ROOT_UNSAFE", "External Pi history root must be a regular non-symlink directory", "session");
  }
  const canonical = await realpath(path).catch((error) => {
    throw piError("PI_EXTERNAL_SESSION_ROOT_UNSAFE", "External Pi history root cannot be resolved safely", "session", { cause: error });
  });
  if (!samePath(canonical, path)) {
    throw piError("PI_EXTERNAL_SESSION_ROOT_UNSAFE", "External Pi history root must be canonical and unaliased", "session");
  }
  if (process.platform === "win32" && (!await windowsUserOwnsRoot(canonical, info, freshOwner)
    || !sameFileSnapshot(info, await lstat(canonical)))) return undefined;
  return canonical;
}

function pathsOverlap(left: string, right: string): boolean {
  return pathIsContained(left, right) || pathIsContained(right, left);
}

function pathIsContained(root: string, candidate: string): boolean {
  const suffix = relative(resolve(root), resolve(candidate));
  return suffix === "" || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`));
}

function pathKey(path: string): string {
  const normalized = resolve(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function externalSessionChanged(): ReturnType<typeof piError> {
  return piError(
    "PI_EXTERNAL_SESSION_CHANGED",
    "The upstream Pi history changed after discovery",
    "session",
    { retryable: true, recovery: "Rescan and select the latest stable history snapshot." }
  );
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = resolve(left);
  const normalizedRight = resolve(right);
  return process.platform === "win32" ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase() : normalizedLeft === normalizedRight;
}

async function managedRealpath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    throw asPiError(error, {
      code: "PI_SESSION_PATH_RESOLUTION_FAILED",
      phase: "session",
      retryable: true,
      recovery: "Restore the managed session path and retry with its canonical location."
    });
  }
}
