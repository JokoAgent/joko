import { createHash, randomUUID } from "node:crypto";
import { open, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { posix, win32, type PlatformPath } from "node:path";
import { create as createTarArchive } from "tar";

import {
  isWorkspaceDirectoryArchiveName,
  reviewImageMimeType,
  WORKSPACE_DIRECTORY_ARCHIVE_MAXIMUM_ENTRIES,
  workspaceDirectoryArchiveNameKey,
  workspaceEntryAbsentRevision
} from "@joko/contracts";
import { DEVICE_PEER_RUNTIME_EXECUTABLES } from "@joko/device-peer";
import type {
  RemoteDirectoryEntry,
  RemoteFileStat,
  RemoteFileTransportPort,
  RemoteProcessHandle,
  RemoteProcessTransportPort
} from "@joko/remote-ssh";

import type { RemoteExecutionRouter } from "./remote-execution-router.js";
import { workspaceGitArguments } from "./workspace-git-process.js";
import { readReviewPatch } from "./git-patch-paths.js";
import { RemoteFileVersionCache, type RemoteFileCacheIdentity } from "./remote-file-version-cache.js";
import {
  WORKSPACE_GIT_COMMIT_MESSAGE_MAXIMUM_BYTES,
  WORKSPACE_GIT_IMAGE_MAXIMUM_BYTES,
  WORKSPACE_TEXT_FILE_MAXIMUM_BYTES,
  WorkspaceEntryMutationError,
  WorkspaceFilePreviewError,
  WorkspaceGitReviewError,
  WorkspaceScanError,
  WorkspaceSearchError,
  WorkspaceTextFileWriteError,
  compareDocumentTreeNames,
  documentTreeEntryExcluded,
  fileHash,
  gitRemoteUrlContainsCredentials,
  isSafeGitRevision,
  isUnmergedGitStatus,
  readConfiguredGitUpstream,
  readDefaultGitPushTarget,
  readRemoteReviewAheadBehind,
  readRemoteReviewRefOid,
  recordReviewPushUpstream,
  selectDiffFilePatch,
  selectDiffHunkPatch,
  validateGitRemoteName,
  validateGitRemoteRef,
  workspacePreviewRegistrationIdentity,
  type GitState,
  type RemoteWorkspaceDelegate,
  type ReviewGitRunner,
  type WorkspaceDirectoryArchiveIngest,
  type WorkspaceDirectoryArchiveRequest,
  type WorkspaceEntryListingOptions,
  type WorkspaceEntryMutationResult,
  type WorkspaceEntryRecord,
  type WorkspaceFileIndex,
  type WorkspaceFilePreview,
  type WorkspaceFileRequestAuthority,
  type WorkspacePreviewAuthority,
  type WorkspaceGitCommitResult,
  type WorkspaceGitDiff,
  type WorkspaceGitHunkMutation,
  type WorkspaceGitImagePreview,
  type WorkspaceGitImageSide,
  type WorkspaceGitMutation,
  type WorkspaceGitPushResult,
  type WorkspaceGitBranchBaseCandidate,
  type WorkspaceGitReviewCommit,
  type WorkspaceGitReviewDiffInput,
  type WorkspaceGitReviewSources,
  type WorkspaceGitReviewSourcesInput,
  type WorkspaceRegistration,
  type WorkspaceSearchOptions,
  type WorkspaceSearchPage,
  type WorkspaceSearchResult,
  type WorkspaceSearchStreamEvent,
  type WorkspaceTextFileWriteInput,
  type WorkspaceTextFileWriteResult
} from "./workspace-service.js";
import { assertReviewSelection } from "./workspace-review-patch.js";
import type { WorkspaceFileChangeRecord, WorkspaceFileChangeScope } from "./workspace-change-stream.js";
import {
  decodeWorkspaceTextPreview,
  isWorkspaceTextMediaType as isTextMediaType,
  workspaceMediaTypeForPath as inferRemoteMediaType
} from "./workspace-file-media.js";

const MAXIMUM_PROCESS_OUTPUT = 16 * 1024 * 1024;
const MAXIMUM_TREE_ENTRIES = 100_000;
const MAXIMUM_COPY_BYTES = 256 * 1024 * 1024;
const MAXIMUM_DOWNLOAD_FILE_BYTES = 64 * 1024 * 1024;
const GIT_METHODS = new Set([
  "gitHead", "gitState", "gitDiff", "gitReviewDiff", "gitReviewSources", "readGitDiffFile", "readGitReviewFile", "readGitDiffImage",
  "applyGitDiffHunk", "applyGitDiff", "commitGitReview", "pushGitReview"
]);
const MUTATION_METHODS = new Set([
  "writeTextFile", "createEntry", "moveEntry", "deleteEntry", "copyEntry",
  "applyGitDiffHunk", "applyGitDiff", "commitGitReview", "pushGitReview"
]);
const REMOTE_WORKSPACE_WATCH = String.raw`
const fs = require('node:fs'), path = require('node:path');
if (Number(process.versions.node.split('.')[0]) < 22) process.exit(1);
const root = process.argv[1];
if (fs.realpathSync(root) !== root || !fs.lstatSync(root).isDirectory()) process.exit(1);
let timer;
const watcher = fs.watch(root, { recursive: true }, (_kind, name) => {
  const parts = name == null ? [] : String(name).split(path.sep);
  if (parts.includes('.git') || parts.includes('..')) return;
  if (!timer) timer = setTimeout(() => { timer = undefined; process.stdout.write('change\n'); }, 50);
});
const stop = () => { clearTimeout(timer); watcher.close(); };
watcher.on('error', () => { stop(); process.exitCode = 1; process.stdin.destroy(); });
process.stdin.resume(); process.stdin.once('end', stop);
process.stdout.write('ready\n');
`;

/** Private registered-workspace authority shared by Skill source and runtime owners. */
export interface RemoteSkillSourceAuthority {
  readonly registration: WorkspaceRegistration;
  readonly rootRegistrationId: string;
  readonly files: RemoteFileTransportPort;
  readonly processes: RemoteProcessTransportPort;
  readonly executionIdentity: string;
  readonly authorityIdentity: string;
  readonly forwarding?: import("@joko/remote-ssh").RemoteForwardingTransportPort;
  readonly assertCurrent: () => void;
  readonly assertFilesCurrent: () => void;
  readonly assertForwardingCurrent: () => void;
}

export class RemoteWorkspaceService implements RemoteWorkspaceDelegate {
  readonly #remoteExecution: RemoteExecutionRouter;
  readonly #cache: RemoteFileVersionCache | undefined;
  readonly #registrations = new Map<string, WorkspaceRegistration>();
  readonly #skillSourceRegistrations = new Map<string, WorkspaceRegistration>();
  readonly #mutations = new Map<string, Set<RemoteMutationLease>>();
  #closed = false;

  constructor(remoteExecution: RemoteExecutionRouter, options: { readonly cache?: RemoteFileVersionCache } = {}) {
    this.#remoteExecution = remoteExecution;
    this.#cache = options.cache;
  }

  async register(input: WorkspaceRegistration): Promise<WorkspaceRegistration> {
    this.#assertOpen();
    const remote = input.remote;
    if (remote === undefined || remote.binding.workspaceRoot !== input.root) {
      throw new Error("Remote workspace registration is incomplete.");
    }
    const registration = Object.freeze({ ...input });
    this.#registrations.set(input.id, registration);
    this.#skillSourceRegistrations.set(input.id, registration);
    return registration;
  }

  changeDisplayName(previous: WorkspaceRegistration, displayName: string): WorkspaceRegistration {
    this.#assertOpen();
    if (previous.remote?.binding.kind !== "ssh" || this.#registrations.get(previous.id) !== previous) {
      throw new WorkspaceEntryMutationError("The registered remote workspace changed.", "stale");
    }
    const registration = Object.freeze({ ...previous, displayName });
    this.#registrations.set(previous.id, registration);
    return registration;
  }

  changeTrust<T>(previous: WorkspaceRegistration, trusted: boolean, commit: () => T): {
    readonly registration: WorkspaceRegistration;
    readonly result: T;
  } {
    this.#assertOpen();
    if (this.#registrations.get(previous.id) !== previous) {
      throw new WorkspaceEntryMutationError("The registered remote workspace changed.", "stale");
    }
    const result = commit();
    const registration = Object.freeze({ ...previous, trusted });
    this.#registrations.set(previous.id, registration);
    this.#skillSourceRegistrations.set(previous.id, registration);
    return { registration, result };
  }

  unregister(id: string): void {
    this.#registrations.delete(id);
    this.#skillSourceRegistrations.delete(id);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#registrations.clear();
    this.#skillSourceRegistrations.clear();
    await Promise.allSettled([...this.#mutations.values()].flatMap(leases => [...leases].map(lease => lease.completion)));
  }

  async captureSkillSourceAuthority(workspaceId: string, signal?: AbortSignal): Promise<RemoteSkillSourceAuthority> {
    signal?.throwIfAborted();
    this.#assertOpen();
    const registration = this.#require(workspaceId);
    const skillSourceRegistration = this.#skillSourceRegistrations.get(workspaceId);
    const binding = registration.remote?.binding;
    if (!registration.trusted || binding?.kind !== "ssh" || binding.workspaceRoot !== registration.root) {
      throw new Error("Skill sources require a registered trusted SSH workspace.");
    }
    const authority = await this.#remoteExecution.workspace(binding, signal);
    signal?.throwIfAborted();
    if (authority.kind !== "ssh" || authority.pathStyle !== "posix") throw new Error("Skill source transport is unavailable.");
    await validateCapturedWorkspaceRoot(registration, authority.files, authority.assertFilesCurrent, signal);
    signal?.throwIfAborted();
    const assertRegistration = (): void => {
      this.#assertOpen();
      if (skillSourceRegistration === undefined || this.#skillSourceRegistrations.get(workspaceId) !== skillSourceRegistration) {
        throw new Error("The registered Skill workspace changed.");
      }
    };
    const assertCurrent = (): void => { assertRegistration(); authority.assertCurrent(); authority.assertFilesCurrent(); };
    const assertFilesCurrent = (): void => { assertRegistration(); authority.assertFilesCurrent(); };
    assertCurrent();
    return Object.freeze({
      registration,
      rootRegistrationId: `sha256:${createHash("sha256").update(JSON.stringify([
        registration.id, registration.remote!.targetId, registration.root, binding, authority.executionIdentity
      ])).digest("hex")}`,
      files: authority.files, processes: authority.processes,
      executionIdentity: authority.executionIdentity, authorityIdentity: authority.authorityIdentity,
      ...(authority.forwarding === undefined ? {} : { forwarding: authority.forwarding }),
      assertCurrent, assertFilesCurrent,
      assertForwardingCurrent: () => { assertRegistration(); authority.assertForwardingCurrent(); }
    });
  }

  async capturePreviewAuthority(workspaceId: string, signal?: AbortSignal): Promise<WorkspacePreviewAuthority> {
    signal?.throwIfAborted();
    this.#assertOpen();
    const registration = this.#require(workspaceId);
    const remote = registration.remote!;
    const authority = await this.#remoteExecution.files(remote.binding, signal);
    signal?.throwIfAborted();
    await validateCapturedWorkspaceRoot(registration, authority.files, authority.assertCurrent, signal);
    const assertCurrent = (): void => {
      signal?.throwIfAborted(); this.#assertOpen(); authority.assertCurrent();
      if (this.#registrations.get(workspaceId) !== registration) throw new WorkspaceFilePreviewError("The remote workspace read authority changed. Open the source again.", "stale");
    };
    assertCurrent();
    const files = authority.files;
    const identity = createHash("sha256").update(JSON.stringify([
      workspacePreviewRegistrationIdentity(registration), authority.authorityIdentity
    ])).digest("hex");
    return { identity, assertCurrent, preview: async (path, maximumBytes = WORKSPACE_TEXT_FILE_MAXIMUM_BYTES, maximumFileBytes, readSignal, purpose) => {
      const currentSignal = signal === undefined ? readSignal : readSignal === undefined ? signal : AbortSignal.any([signal, readSignal]);
      assertCurrent(); currentSignal?.throwIfAborted();
      const result = await this.#preview(registration, files, path, maximumBytes, maximumFileBytes, currentSignal, assertCurrent, purpose);
      assertCurrent(); currentSignal?.throwIfAborted();
      return result;
    } };
  }

  async invoke<Result>(workspaceId: string, method: string, args: readonly unknown[], request?: WorkspaceFileRequestAuthority): Promise<Result> {
    this.#assertOpen();
    const registration = this.#require(workspaceId);
    const transports = await this.#transports(registration, request?.signal, request?.assertCurrent);
    const execute = async (): Promise<Result> => {
      transports.assertCurrent();
      if (GIT_METHODS.has(method) && !await requireRemoteGitRoot(registration, transports, method === "gitState" || method === "gitHead", request?.signal)) {
        if (method === "gitHead") return { repository: false } as Result;
        if (method !== "gitState") throw new WorkspaceGitReviewError("Remote workspace is not a Git repository.", "unsupported");
        return { repository: false, detachedHead: false, operationInProgress: false, unmerged: false, dirty: false, changes: [] } as Result;
      }
      let result: unknown;
      switch (method) {
        case "list": result = await this.#list(registration, transports.files, args[0] as string, args[1] as WorkspaceEntryListingOptions | undefined, request?.signal); break;
        case "preview": result = await this.#preview(registration, transports.files, args[0] as string, args[1] as number, args[2] as number | undefined, request?.signal, transports.assertCurrent); break;
        case "materializeFile": result = await this.#materialize(registration, transports.files, args, transports.assertCurrent); break;
        case "materializeDirectory": result = await this.#materializeDirectory(registration, transports.files,
          args[0] as WorkspaceDirectoryArchiveRequest, args[1] as WorkspaceDirectoryArchiveIngest<unknown>, transports.assertCurrent, request?.signal); break;
        case "listFiles": result = await this.#listFiles(registration, transports.files); break;
        case "writeTextFile": result = await this.#writeTextFile(registration, transports.files, args[0] as WorkspaceTextFileWriteInput, request?.signal); break;
        case "createEntry": result = await this.#createEntry(registration, transports.files, args[0] as { path: string; kind: "file" | "directory"; expectedRevision: string }); break;
        case "moveEntry": result = await this.#moveEntry(registration, transports.files, args[0] as { sourcePath: string; destinationPath: string; expectedRevision: string }); break;
        case "deleteEntry": result = await this.#deleteEntry(registration, transports.files, args[0] as { path: string; expectedRevision: string; confirmRecursive: boolean }, request?.signal); break;
        case "copyEntry": result = await this.#copyEntry(registration, transports.files, args[0] as { sourcePath: string; destinationPath: string; expectedRevision: string }); break;
        case "search": result = (await this.#searchPage(registration, transports, args[0] as string, args[1] as WorkspaceSearchOptions | undefined)).matches; break;
        case "searchPage": result = await this.#searchPage(registration, transports, args[0] as string, args[1] as WorkspaceSearchOptions | undefined, request?.signal); break;
        case "gitHead": result = await this.#gitHead(registration, transports, request?.signal); break;
        case "gitState": result = await this.#gitState(registration, transports); break;
        case "gitDiff": result = await this.#gitDiff(registration, transports, args[0] as readonly string[], args[1] as Record<string, unknown>); break;
        case "gitReviewDiff": result = await this.#gitReviewDiff(registration, transports, args[0] as WorkspaceGitReviewDiffInput, "review"); break;
        case "gitReviewSources": result = await this.#gitReviewSources(registration, transports, args[0] as WorkspaceGitReviewSourcesInput); break;
        case "readGitDiffFile": result = await this.#readGitDiffFile(registration, transports, args[0] as RemoteGitDiffFileInput); break;
        case "readGitReviewFile": result = await this.#readGitReviewFile(registration, transports, args[0] as RemoteGitReviewFileInput); break;
        case "readGitDiffImage": result = await this.#readGitDiffImage(registration, transports, args[0] as RemoteGitImageInput); break;
        case "applyGitDiffHunk": result = await this.#applyGitDiffHunk(registration, transports, args[0] as WorkspaceGitHunkMutation); break;
        case "applyGitDiff": result = await this.#applyGitDiff(registration, transports, args[0] as WorkspaceGitMutation); break;
        case "commitGitReview": result = await this.#commit(registration, transports, args[0] as { message: string; expectedRepositoryRevision: string; includeUnstaged?: boolean }); break;
        case "pushGitReview": result = await this.#push(registration, transports, args[0] as RemoteGitPushInput); break;
        default: throw new Error("Remote workspace operation is unavailable.");
      }
      transports.assertCurrent();
      return result as Result;
    };
    return MUTATION_METHODS.has(method) ? this.#serializeMutation(transports.mutationScope, execute) : execute();
  }

  async *stream<Result>(workspaceId: string, method: string, args: readonly unknown[]): AsyncGenerator<Result> {
    if (method !== "searchStream") throw new Error("Remote workspace stream is unavailable.");
    const signal = args[2] as AbortSignal | undefined;
    signal?.throwIfAborted();
    const options: WorkspaceSearchOptions = { caseSensitive: args[1] as boolean };
    const registration = this.#require(workspaceId), transports = await this.#transports(registration, signal);
    const page = await this.#searchPage(registration, transports, args[0] as string, options, signal);
    for (const match of page.matches) { signal?.throwIfAborted(); transports.assertCurrent(); yield { kind: "match", match } as Result; }
    signal?.throwIfAborted(); transports.assertCurrent();
    yield {
      kind: "end",
      truncated: page.truncated,
      totalResults: page.totalResults,
      totalFiles: page.totalFiles,
      revision: page.revision
    } as Result;
  }

  async *watchChanges(scope: WorkspaceFileChangeScope, signal?: AbortSignal): AsyncGenerator<WorkspaceFileChangeRecord> {
    if (scope.kind !== "workspace") throw new Error("Remote workspace owner-wide watch is unavailable.");
    signal?.throwIfAborted();
    const registration = this.#require(scope.workspaceId), transports = await this.#transports(registration);
    const child = await transports.processes.open({
      executable: registration.remote!.binding.kind === "device_peer" ? DEVICE_PEER_RUNTIME_EXECUTABLES.node : "node",
      args: ["-e", REMOTE_WORKSPACE_WATCH, registration.root], cwd: registration.root,
      ...(signal === undefined ? {} : { signal })
    });
    let sequence = 0n; const streamId = randomUUID();
    let buffer = "", ready = false;
    const stop = () => { child.stdin.end(); child.kill(); child.stdout.destroy(); };
    const timer = setInterval(() => { try { transports.assertCurrent(); } catch (error) { child.stdout.destroy(error as Error); child.kill(); } }, 2_000);
    timer.unref?.(); signal?.addEventListener("abort", stop, { once: true });
    child.stdin.on("error", () => undefined);
    child.stderr.resume();
    const onError = (error: Error) => child.stdout.destroy(error);
    child.on("error", onError);
    try {
      if (isAborted(signal)) { stop(); return; }
      for await (const chunk of child.stdout) {
        signal?.throwIfAborted(); transports.assertCurrent();
        buffer += Buffer.from(chunk).toString("utf8");
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const frame = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
          if (frame === "ready" && !ready) ready = true;
          else if (!ready || frame !== "change") throw new Error("Remote workspace watch returned an invalid frame.");
          sequence += 1n;
          yield { workspaceId: scope.workspaceId, kind: "resync", observedAt: Date.now(), sequence, streamRevision: hashText(`${streamId}:${sequence}`) };
        }
        if (buffer.length > 4_096) throw new WorkspaceScanError("Remote workspace watch returned an invalid frame.", "limit");
      }
      if (!isAborted(signal) && !this.#closed) throw new Error(ready ? "Remote workspace watch stopped. Reopen the file browser to reconnect."
        : "Remote workspace watch could not start. SSH file watching requires Node.js 22 or newer in the remote account PATH.");
    } catch (error) {
      if (!isAborted(signal) && !this.#closed) throw error;
    } finally {
      clearInterval(timer); signal?.removeEventListener("abort", stop); stop();
    }
  }

  async #list(
    registration: WorkspaceRegistration,
    files: RemoteFileTransportPort,
    directory = "",
    options?: WorkspaceEntryListingOptions,
    signal?: AbortSignal
  ): Promise<readonly WorkspaceEntryRecord[]> {
    const start = remoteWorkspacePath(registration, directory, true);
    const pathStyle = registrationPathStyle(registration);
    const parent = canonicalRelative(directory, true, pathStyle);
    const showIgnored = options?.listingPolicy === "document_tree_show_ignored";
    const documentTree = showIgnored || options?.listingPolicy === "document_tree";
    // The Files tree uses built-in presentation rules, not VCS ignores. Restored
    // expanded paths are requested independently, even after hiding their parent.
    if (documentTree && parent.split("/").some((part) => documentTreeEntryExcluded(part, true, showIgnored))) return [];
    const maximum = Math.min(Math.max(options?.maximumEntries ?? 10_000, 1), MAXIMUM_TREE_ENTRIES);
    const output: WorkspaceEntryRecord[] = [];
    const visit = async (absolute: string, prefix: string, depth: number): Promise<void> => {
      if (depth > 128) throw new WorkspaceScanError("Remote workspace tree is too deep.", "limit");
      if (await files.realpath(absolute, signal) !== absolute || (await files.stat(absolute, signal)).kind !== "directory") throw new WorkspaceScanError("Remote listing requires a canonical directory.", "scan_failed");
      const entries = [...await files.list(absolute, signal)].sort((left, right) => compareRemoteEntries(left, right, documentTree));
      for (const entry of entries) {
        if (!safeEntryName(entry.name, pathStyle) || entry.kind === "symbolic_link" || entry.kind === "other") continue;
        if (entry.name === ".git") continue;
        if (documentTree && documentTreeEntryExcluded(entry.name, entry.kind === "directory", showIgnored)) continue;
        const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        const path = pathApi(registration).join(absolute, entry.name);
        const info = await files.stat(path, signal);
        if (info.kind !== "file" && info.kind !== "directory") continue;
        if (documentTree && info.kind !== entry.kind) continue;
        if (await files.realpath(path, signal) !== path) continue;
        if (output.length >= maximum) throw new WorkspaceScanError("Remote workspace listing exceeded its limit.", "limit");
        output.push(remoteEntry(relativePath, info));
        if (info.kind === "directory" && options?.recursive === true) await visit(path, relativePath, depth + 1);
      }
    };
    await visit(start, parent, 0);
    return output;
  }

  async #preview(
    registration: WorkspaceRegistration,
    files: RemoteFileTransportPort,
    relativePath: string,
    maximumBytes: number,
    maximumFileBytes: number | undefined,
    signal: AbortSignal | undefined,
    sourceIsCurrent: () => void,
    purpose?: "html-source"
  ): Promise<WorkspaceFilePreview> {
    const assertCurrent = this.#fileGuard(registration, sourceIsCurrent, signal);
    const path = remoteWorkspacePath(registration, relativePath, false);
    assertCurrent();
    if (await files.realpath(path, signal) !== path) throw new WorkspaceFilePreviewError("Remote preview path is not canonical.", "invalid");
    signal?.throwIfAborted();
    const before = await files.stat(path, signal);
    signal?.throwIfAborted();
    if (before.kind !== "file") throw new WorkspaceFilePreviewError("Remote preview requires a regular file.", "unsupported");
    if (maximumFileBytes !== undefined && (!Number.isSafeInteger(maximumFileBytes) || maximumFileBytes < 1 || before.size > maximumFileBytes)) {
      throw new WorkspaceFilePreviewError("The file exceeds the complete preview budget.", "unsupported");
    }
    const limit = Math.min(Math.max(maximumBytes, 1), 32 * 1024 * 1024);
    const mediaType = inferRemoteMediaType(relativePath);
    const pathStyle = registrationPathStyle(registration);
    // SFTP v3 has second-resolution timestamps. A prefix cannot distinguish
    // edits to a later page that leave both the file size and timestamp intact.
    if (purpose === "html-source" && !hasFileVersion(before) && before.size !== 0) {
      if (mediaType !== "text/html" && mediaType !== "application/xhtml+xml"
        || !Number.isSafeInteger(before.size) || before.size < 0 || before.size > MAXIMUM_DOWNLOAD_FILE_BYTES) {
        throw new WorkspaceFilePreviewError("The remote HTML source requires a bounded regular file.", "unsupported");
      }
      assertCurrent();
      let digest: string;
      if (files.readDigest) {
        digest = await files.readDigest(path, { root: registration.root, expected: before, assertCurrent }, signal);
        assertCurrent();
        if (!/^[a-f0-9]{64}$/u.test(digest) || remoteRevision(await files.stat(path, signal)) !== remoteRevision(before)
          || await files.realpath(path, signal) !== path) {
          throw new WorkspaceFilePreviewError("The remote HTML source changed during verification.", "stale");
        }
      } else {
        const { bytes } = await this.#readFileBytes(registration, files, path, before, before.size, false, assertCurrent, signal);
        if (bytes.length !== before.size) throw new WorkspaceFilePreviewError("The remote HTML source was incomplete.", "stale");
        digest = fileHash(bytes);
      }
      assertCurrent();
      return {
        entry: remoteEntry(canonicalRelative(relativePath, false, pathStyle), before, `sha256:${digest}:${before.size}`),
        observedRevision: remoteRevision(before), mediaType, truncated: true
      };
    }
    if (!isTextMediaType(mediaType) && before.size > limit) {
      const after = await files.stat(path, signal);
      signal?.throwIfAborted();
      if (remoteRevision(before) !== remoteRevision(after)) {
        throw new WorkspaceFilePreviewError("Remote file changed while it was read.", "stale");
      }
      assertCurrent();
      return {
        entry: remoteEntry(canonicalRelative(relativePath, false, pathStyle), after),
        observedRevision: remoteRevision(after),
        mediaType,
        truncated: false
      };
    }
    const { bytes, after } = await this.#readFileBytes(registration, files, path, before, limit, true, assertCurrent, signal);
    const observedRevision = remoteRevision(after);
    const truncated = after.size > bytes.byteLength;
    const entry = remoteEntry(canonicalRelative(relativePath, false, pathStyle), after,
      truncated ? observedRevision : contentRevision(bytes));
    if (isTextMediaType(mediaType)) {
      if (bytes.includes(0)) throw new WorkspaceFilePreviewError("Remote file is not valid text.", "unsupported");
      let text: string;
      try { text = decodeWorkspaceTextPreview(bytes, truncated); }
      catch { throw new WorkspaceFilePreviewError("Remote file is not valid UTF-8 text.", "unsupported"); }
      return { entry, observedRevision, mediaType, text, truncated };
    }
    return { entry, observedRevision, mediaType, bytes, truncated };
  }

  async #materialize(
    registration: WorkspaceRegistration,
    files: RemoteFileTransportPort,
    args: readonly unknown[],
    sourceIsCurrent: () => void
  ): Promise<unknown> {
    const [relativePath, expectedRevision, ingest, signal] = args as [
      string,
      string,
      (handle: Awaited<ReturnType<typeof open>>, options: {
        expectedSize: number;
        signal?: AbortSignal;
        beforeFinalize: (snapshot: { sha256: string; byteLength: number }) => Promise<void>;
      }) => Promise<unknown>,
      AbortSignal | undefined
    ];
    const assertCurrent = this.#fileGuard(registration, sourceIsCurrent, signal);
    assertCurrent();
    const path = remoteWorkspacePath(registration, relativePath, false);
    if (await files.realpath(path, signal) !== path) throw new WorkspaceFilePreviewError("Remote download path is not canonical.", "invalid");
    const before = await files.stat(path, signal);
    if (before.kind !== "file" || before.size > MAXIMUM_DOWNLOAD_FILE_BYTES) {
      throw new WorkspaceFilePreviewError("Remote download requires a bounded regular file.", "unsupported");
    }
    const { bytes: content } = await this.#readFileBytes(registration, files, path, before,
      Math.max(before.size, 1), false, assertCurrent, signal);
    const revision = contentRevision(content);
    if (expectedRevision !== revision && expectedRevision !== remoteRevision(before)) {
      throw new WorkspaceFilePreviewError("Remote file changed before download.", "stale");
    }
    const directory = await mkdtemp(pathModuleJoin(tmpdir(), "joko-remote-workspace-"));
    const staged = pathModuleJoin(directory, "artifact");
    await writeFile(staged, content, { mode: 0o600 });
    const handle = await open(staged, "r");
    try {
      return await ingest(handle, {
        expectedSize: content.byteLength,
        ...(signal === undefined ? {} : { signal }),
        beforeFinalize: async (snapshot) => {
          assertCurrent();
          const current = await files.stat(path, signal);
          if (remoteRevision(current) !== remoteRevision(before) || snapshot.sha256 !== fileHash(content)
            || await files.realpath(path, signal) !== path) {
            throw new WorkspaceFilePreviewError("Remote file changed while it was downloaded.", "stale");
          }
          assertCurrent();
        }
      });
    } finally {
      await handle.close().catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  }

  async #materializeDirectory(
    registration: WorkspaceRegistration,
    files: RemoteFileTransportPort,
    request: WorkspaceDirectoryArchiveRequest,
    ingest: WorkspaceDirectoryArchiveIngest<unknown>,
    assertCurrent: () => void,
    signal?: AbortSignal
  ): Promise<unknown> {
    const segments = request.relativePath.split("/");
    if (!registration.trusted) throw new WorkspaceFilePreviewError("Directory download requires a trusted remote workspace.", "unsupported");
    if (!segments.every(isWorkspaceDirectoryArchiveName) || request.relativePath.length > 4_096) {
      throw new WorkspaceFilePreviewError("The remote download directory path is invalid.", "invalid");
    }
    const directoryName = segments[segments.length - 1]!;
    const source = remoteWorkspacePath(registration, request.relativePath, false);
    assertCurrent();
    if (await files.realpath(source, signal) !== source) {
      throw new WorkspaceFilePreviewError("Remote download requires a canonical directory.", "unsupported");
    }
    const before = await files.stat(source, signal);
    if (before.kind !== "directory") {
      throw new WorkspaceFilePreviewError("Remote download requires a canonical directory.", "unsupported");
    }
    if (request.expectedRevision !== "" && request.expectedRevision !== remoteRevision(before)) {
      throw new WorkspaceFilePreviewError("The remote directory changed before download.", "stale");
    }
    const listing = { recursive: true, maximumEntries: WORKSPACE_DIRECTORY_ARCHIVE_MAXIMUM_ENTRIES };
    const entries = await this.#list(registration, files, request.relativePath, listing, signal);
    let byteLength = 0;
    const relativePaths = new Set<string>();
    for (const entry of entries) {
      if (!isWorkspaceDirectoryArchiveName(entry.name)) {
        throw new WorkspaceFilePreviewError("The remote directory contains a name that cannot be downloaded safely.", "unsupported");
      }
      const nameKey = workspaceDirectoryArchiveNameKey(entry.path);
      if (relativePaths.has(nameKey)) {
        throw new WorkspaceFilePreviewError("The remote directory contains names that would overwrite each other.", "unsupported");
      }
      relativePaths.add(nameKey);
      if (entry.kind === "directory") continue;
      byteLength += entry.size;
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > MAXIMUM_DOWNLOAD_FILE_BYTES
        || byteLength > request.maximumBytes) {
        throw new WorkspaceFilePreviewError("The remote directory exceeds the configured download size.", "unsupported");
      }
    }
    const snapshotStillCurrent = async (): Promise<void> => {
      assertCurrent();
      const current = await files.stat(source, signal);
      if (remoteRevision(before) !== remoteRevision(current) || await files.realpath(source, signal) !== source) {
        throw new WorkspaceFilePreviewError("The remote directory changed during download.", "stale");
      }
      const latest = await this.#list(registration, files, request.relativePath, listing, signal);
      if (latest.length !== entries.length || latest.some((entry, index) =>
        entry.path !== entries[index]?.path || entry.revision !== entries[index]?.revision)) {
        throw new WorkspaceFilePreviewError("The remote directory changed during download.", "stale");
      }
      assertCurrent();
    };

    const staging = await mkdtemp(path.join(tmpdir(), "joko-workspace-download-"));
    const content = path.join(staging, "content");
    const archive = path.join(staging, "workspace.tar.gz");
    try {
      await mkdir(content, { mode: 0o700 });
      await mkdir(path.join(content, directoryName), { mode: 0o700 });
      for (const entry of entries) {
        assertCurrent();
        const destination = path.join(content, ...entry.path.split("/").slice(segments.length - 1));
        if (entry.kind === "directory") {
          await mkdir(destination, { mode: 0o700 });
          continue;
        }
        const candidate = remoteWorkspacePath(registration, entry.path, false);
        if (await files.realpath(candidate, signal) !== candidate) {
          throw new WorkspaceFilePreviewError("A remote file changed before download.", "stale");
        }
        const observed = await files.stat(candidate, signal);
        if (observed.kind !== "file" || remoteRevision(observed) !== entry.revision) {
          throw new WorkspaceFilePreviewError("A remote file changed before download.", "stale");
        }
        const { bytes } = await this.#readFileBytes(registration, files, candidate, observed, Math.max(entry.size, 1), false, assertCurrent, signal);
        if (bytes.length !== entry.size) throw new WorkspaceFilePreviewError("The remote file download was incomplete.", "stale");
        await writeFile(destination, bytes, { flag: "wx", mode: 0o600, signal });
      }
      assertCurrent();
      await createTarArchive({ cwd: content, file: archive, portable: true, gzip: true, strict: true, follow: false,
        onWriteEntry: () => assertCurrent() }, [`./${directoryName}`]);
      const handle = await open(archive, "r");
      try {
        const { size } = await handle.stat();
        if (size > request.maximumBytes) throw new WorkspaceFilePreviewError("The directory archive exceeds the configured download size.", "unsupported");
        return await ingest(handle, { directoryName, expectedSize: size, beforeFinalize: snapshotStillCurrent });
      } finally {
        await handle.close();
      }
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  #fileGuard(registration: WorkspaceRegistration, sourceIsCurrent: () => void, signal?: AbortSignal): () => void {
    return () => {
      signal?.throwIfAborted(); this.#assertOpen(); sourceIsCurrent();
      if (this.#registrations.get(registration.id) !== registration) {
        throw new WorkspaceFilePreviewError("The remote workspace read authority changed. Open the source again.", "stale");
      }
    };
  }

  async #readFileBytes(
    registration: WorkspaceRegistration,
    files: RemoteFileTransportPort,
    path: string,
    before: RemoteFileStat,
    maximumBytes: number,
    allowTruncated: boolean,
    assertCurrent: () => void,
    signal?: AbortSignal
  ): Promise<{ readonly bytes: Buffer; readonly after: RemoteFileStat }> {
    assertCurrent();
    const identity: RemoteFileCacheIdentity | undefined = hasFileVersion(before)
      ? { source: createHash("sha256").update(JSON.stringify([
          "remote-workspace-file-v1", registration.id, registration.root, registration.remote?.targetId,
          registration.remote?.binding, path
        ])).digest("hex"), version: before.version, size: before.size } : undefined;
    let cached: Buffer | undefined;
    if (identity && this.#cache) {
      try { cached = await this.#cache.read(identity, maximumBytes, assertCurrent); }
      catch { assertCurrent(); }
    }
    assertCurrent();
    const bytes = cached ?? Buffer.from(await files.read({ path,
      maximumBytes: Math.min(Math.max(before.size, 1), maximumBytes), allowTruncated,
      ...(identity === undefined ? {} : { expectedVersion: identity.version }),
      ...(signal === undefined ? {} : { signal }) }));
    const after = await files.stat(path, signal);
    if (remoteRevision(before) !== remoteRevision(after) || await files.realpath(path, signal) !== path) {
      throw new WorkspaceFilePreviewError("Remote file changed while it was read.", "stale");
    }
    assertCurrent();
    if (cached === undefined && identity && this.#cache && bytes.byteLength === before.size) {
      try { await this.#cache.write(identity, bytes, assertCurrent); }
      catch { assertCurrent(); }
    }
    assertCurrent();
    return { bytes, after };
  }

  async #listFiles(registration: WorkspaceRegistration, files: RemoteFileTransportPort): Promise<WorkspaceFileIndex> {
    const entries = await this.#list(registration, files, "", { recursive: true, maximumEntries: MAXIMUM_TREE_ENTRIES });
    const paths = entries.filter((entry) => entry.kind === "file").map((entry) => entry.path).sort();
    return { paths, truncated: false, revision: hashText(paths.join("\0")) };
  }

  async #writeTextFile(
    registration: WorkspaceRegistration,
    files: RemoteFileTransportPort,
    input: WorkspaceTextFileWriteInput,
    signal?: AbortSignal
  ): Promise<WorkspaceTextFileWriteResult> {
    const path = remoteWorkspacePath(registration, input.path, false);
    await assertRemoteMutationPath(registration, files, path, true);
    const beforeInfo = await files.stat(path);
    if (beforeInfo.kind !== "file") throw new WorkspaceTextFileWriteError("Remote text save requires a regular file.", "unsupported");
    if (beforeInfo.size > WORKSPACE_TEXT_FILE_MAXIMUM_BYTES) throw new WorkspaceTextFileWriteError("Existing remote text exceeds the save limit.", "too_large");
    const before = Buffer.from(await files.read({ path, maximumBytes: Math.max(beforeInfo.size, 1),
      ...(signal === undefined ? {} : { signal }),
      ...(beforeInfo.version === undefined ? {} : { expectedVersion: beforeInfo.version }) }));
    const beforeRevision = contentRevision(before);
    if (input.expectedRevision !== beforeRevision && input.expectedRevision !== remoteRevision(beforeInfo)) {
      throw new WorkspaceTextFileWriteError("Remote file changed; read it again before saving.", "stale");
    }
    const content = Buffer.from(input.text, "utf8");
    if (content.byteLength > WORKSPACE_TEXT_FILE_MAXIMUM_BYTES || input.text.includes("\0")) {
      throw new WorkspaceTextFileWriteError("Remote text exceeds the save limit.", "too_large");
    }
    const current = await files.stat(path);
    if (remoteRevision(current) !== remoteRevision(beforeInfo)) {
      throw new WorkspaceTextFileWriteError("Remote file changed; read it again before saving.", "stale");
    }
    await assertRemoteMutationPath(registration, files, path, true);
    await files.write({ path, content, mode: beforeInfo.mode & 0o777, atomic: true, ...(signal === undefined ? {} : { signal }) });
    const after = await files.stat(path);
    const readback = Buffer.from(await files.read({ path, maximumBytes: WORKSPACE_TEXT_FILE_MAXIMUM_BYTES,
      ...(signal === undefined ? {} : { signal }),
      ...(after.version === undefined ? {} : { expectedVersion: after.version }) }));
    if (!readback.equals(content) || remoteRevision(await files.stat(path)) !== remoteRevision(after)) {
      throw new WorkspaceTextFileWriteError("Remote file changed while the save was committed. Read it again before retrying.", "stale");
    }
    const revision = contentRevision(content);
    return {
      entry: remoteEntry(canonicalRelative(input.path, false, registrationPathStyle(registration)), after, revision),
      mediaType: inferRemoteMediaType(input.path),
      previousRevision: beforeRevision,
      revision
    };
  }

  async #createEntry(
    registration: WorkspaceRegistration,
    files: RemoteFileTransportPort,
    input: { path: string; kind: "file" | "directory"; expectedRevision: string }
  ): Promise<WorkspaceEntryMutationResult> {
    if (input.expectedRevision !== workspaceEntryAbsentRevision) {
      throw new WorkspaceEntryMutationError("Remote creation requires an absent revision fence.", "invalid");
    }
    const path = remoteWorkspacePath(registration, input.path, false);
    await expectMissing(files, path);
    await assertRemoteMutationPath(registration, files, path, false);
    if (input.kind === "directory") await files.mkdir(path, { recursive: false, mode: 0o755 });
    else await files.write({ path, content: new Uint8Array(), mode: 0o644, createOnly: true });
    return { entry: remoteEntry(canonicalRelative(input.path, false, registrationPathStyle(registration)), await files.stat(path)) };
  }

  async #moveEntry(
    registration: WorkspaceRegistration,
    files: RemoteFileTransportPort,
    input: { sourcePath: string; destinationPath: string; expectedRevision: string }
  ): Promise<WorkspaceEntryMutationResult> {
    const source = remoteWorkspacePath(registration, input.sourcePath, false);
    const destination = remoteWorkspacePath(registration, input.destinationPath, false);
    assertSeparateRemoteDestination(registration, source, destination);
    await assertRemoteMutationPath(registration, files, source, true);
    const before = await files.stat(source);
    assertRemoteRevision(before, input.expectedRevision);
    await expectMissing(files, destination);
    await assertRemoteMutationPath(registration, files, destination, false);
    await assertRemoteMutationPath(registration, files, source, true);
    assertRemoteRevision(await files.stat(source), input.expectedRevision);
    await files.rename(source, destination);
    return { entry: remoteEntry(canonicalRelative(input.destinationPath, false, registrationPathStyle(registration)), await files.stat(destination)) };
  }

  async #deleteEntry(
    registration: WorkspaceRegistration,
    files: RemoteFileTransportPort,
    input: { path: string; expectedRevision: string; confirmRecursive: boolean },
    signal?: AbortSignal
  ): Promise<void> {
    const path = remoteWorkspacePath(registration, input.path, false);
    await assertRemoteMutationPath(registration, files, path, true);
    const before = await files.stat(path);
    assertRemoteRevision(before, input.expectedRevision);
    if (before.kind === "directory" && !input.confirmRecursive) {
      throw new WorkspaceEntryMutationError("Recursive remote deletion requires confirmation.", "unsafe");
    }
    await assertRemoteMutationPath(registration, files, path, true);
    assertRemoteRevision(await files.stat(path), input.expectedRevision);
    await files.remove(path, { recursive: before.kind === "directory", ...(signal === undefined ? {} : { signal }) });
  }

  async #copyEntry(
    registration: WorkspaceRegistration,
    files: RemoteFileTransportPort,
    input: { sourcePath: string; destinationPath: string; expectedRevision: string }
  ): Promise<WorkspaceEntryMutationResult> {
    const source = remoteWorkspacePath(registration, input.sourcePath, false);
    const destination = remoteWorkspacePath(registration, input.destinationPath, false);
    assertSeparateRemoteDestination(registration, source, destination);
    await assertRemoteMutationPath(registration, files, source, true);
    const before = await files.stat(source);
    assertRemoteRevision(before, input.expectedRevision);
    await expectMissing(files, destination);
    const budget = { entries: 0, bytes: 0, effectStarted: false };
    try {
      await copyRemoteTree(registration, files, source, destination, budget);
      const current = await files.stat(source);
      if (remoteRevision(current) !== remoteRevision(before)) throw new WorkspaceEntryMutationError("Remote source changed while it was copied.", "stale");
      return { entry: remoteEntry(canonicalRelative(input.destinationPath, false, registrationPathStyle(registration)), await files.stat(destination)) };
    } catch (error) {
      if (!budget.effectStarted) throw error;
      throw new WorkspaceEntryMutationError("Remote copy did not finish. Inspect its destination before retrying.", "effect_failed", { stateMayHaveChanged: true, cause: error });
    }
  }

  async #searchPage(
    registration: WorkspaceRegistration,
    transports: RemoteTransports,
    query: string,
    options?: WorkspaceSearchOptions,
    signal?: AbortSignal
  ): Promise<WorkspaceSearchPage> {
    signal?.throwIfAborted(); transports.assertCurrent();
    const value = query.trim();
    if (value === "") return { matches: [], totalResults: 0, totalFiles: 0, truncated: false, revision: hashText("") };
    const maximum = options?.maximumResults ?? 1_000, requestedOffset = options?.offset ?? 0;
    if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 5_000 || !Number.isSafeInteger(requestedOffset) || requestedOffset < 0 || requestedOffset > 100_000) {
      throw new WorkspaceSearchError("Remote search page size or offset is invalid.", "invalid");
    }
    // Read one bounded complete result set. A per-file cap or page-sized parse
    // silently loses the sentinel and makes every page look complete.
    const args = ["--json", "--crlf", "--hidden", "--sort", "path", "--no-require-git"];
    if (options?.caseSensitive !== true) args.push("--ignore-case");
    if (options?.regularExpression !== true) args.push("--fixed-strings");
    if (options?.glob !== undefined) args.push("--glob", options.glob);
    args.push("--glob", "!.git/**", "--glob", "!**/.git/**");
    args.push("--", value, ".");
    let output: string;
    try {
      output = (await runRemote(transports.processes, "rg", args, registration.root, 60_000, MAXIMUM_PROCESS_OUTPUT, undefined, new Set([0, 1]), signal)).stdout;
    } catch {
      signal?.throwIfAborted(); transports.assertCurrent();
      throw new WorkspaceSearchError("Remote workspace search failed.", "search_failed");
    }
    signal?.throwIfAborted(); transports.assertCurrent();
    const matches = parseRipgrepJson(output, transports.pathStyle);
    const offset = Math.min(requestedOffset, matches.length);
    const selected = matches.slice(offset, offset + maximum);
    const files = new Set(matches.map((match) => match.path));
    const revision = hashText(JSON.stringify(matches));
    return {
      matches: options?.includeEntryRevisions === true ? await this.#searchEntryRevisions(registration, transports, selected, signal) : selected,
      totalResults: matches.length,
      totalFiles: files.size,
      truncated: offset + selected.length < matches.length,
      ...(offset + selected.length < matches.length ? { nextOffset: offset + selected.length } : {}),
      revision
    };
  }

  async #searchEntryRevisions(registration: WorkspaceRegistration, transports: RemoteTransports, matches: readonly WorkspaceSearchResult[], signal?: AbortSignal): Promise<WorkspaceSearchResult[]> {
    const files = transports.files;
    const paths = [...new Set(matches.map(match => match.path))];
    const entries = new Map<string, WorkspaceEntryRecord>();
    const batchSize = 8;
    try {
      for (let offset = 0; offset < paths.length; offset += batchSize) {
        const batch = await Promise.all(paths.slice(offset, offset + batchSize).map(async relativePath => {
          const path = remoteWorkspacePath(registration, relativePath, false);
          if (await files.realpath(path, signal) !== path) throw new Error("Remote search path is not canonical.");
          const info = await files.stat(path, signal);
          if (info.kind !== "file" || await files.realpath(path, signal) !== path) throw new Error("Remote search result is no longer a canonical file.");
          return remoteEntry(relativePath, info);
        }));
        signal?.throwIfAborted(); transports.assertCurrent();
        for (const entry of batch) entries.set(entry.path, entry);
      }
    } catch {
      signal?.throwIfAborted(); transports.assertCurrent();
      throw new WorkspaceSearchError("Remote workspace search results changed while resolving their entries.", "result_changed");
    }
    return matches.map(match => ({ ...match, entryRevision: entries.get(match.path)! }));
  }

  async #gitState(registration: WorkspaceRegistration, transports: RemoteTransports): Promise<GitState> {
    const processes = transports.processes;
    const result = await runRemote(processes, "git", ["status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all"], registration.root, 20_000, 4 * 1024 * 1024);
    const records = result.stdout.split("\0").filter(Boolean);
    const branchLine = records.shift() ?? "";
    const changes: GitState["changes"][number][] = [];
    const pathStyle = registrationPathStyle(registration);
    for (let index = 0; index < records.length; index++) {
      const record = records[index]!, change = parseGitStatus(record, pathStyle);
      if (change === undefined) continue;
      if (record[0] === "R" || record[0] === "C" || record[1] === "R" || record[1] === "C") {
        const originalPath = records[++index];
        if (originalPath === undefined) throw new WorkspaceGitReviewError("Remote Git rename status is incomplete.", "stale");
        changes.push({ ...change, originalPath: canonicalRelative(originalPath, false, pathStyle) });
      } else changes.push(change);
    }
    const branchMatch = /^## (.+?)(?:\.\.\.|$)/u.exec(branchLine)?.[1];
    const head = await gitOptional(processes, registration.root, ["rev-parse", "HEAD"]);
    const operationInProgress = await gitOperationInProgress(
      processes,
      transports.files,
      pathApi(registration),
      registration.root
    );
    return {
      repository: true,
      ...(branchMatch === undefined || branchMatch === "HEAD (no branch)" ? {} : { branch: branchMatch }),
      ...(head === undefined ? {} : { head }),
      detachedHead: branchLine.startsWith("## HEAD (no branch)"),
      operationInProgress,
      unmerged: changes.some((change) => change.index === "U" || change.worktree === "U"),
      dirty: changes.length > 0,
      changes
    };
  }

  async #gitHead(
    registration: WorkspaceRegistration,
    transports: RemoteTransports,
    signal?: AbortSignal
  ): Promise<{ readonly repository: boolean; readonly branch?: string; readonly head?: string }> {
    const [branch, head] = await Promise.all([
      gitOptional(transports.processes, registration.root, ["symbolic-ref", "--quiet", "--short", "HEAD"], signal),
      gitOptional(transports.processes, registration.root, ["rev-parse", "HEAD"], signal)
    ]);
    return {
      repository: true,
      ...(branch === undefined ? {} : { branch }),
      ...(head === undefined ? {} : { head })
    };
  }

  async #gitDiff(
    registration: WorkspaceRegistration,
    transports: RemoteTransports,
    paths: readonly string[] = [],
    options: { baseRevision?: unknown; headRevision?: unknown; ignoreWhitespace?: unknown } = {}
  ): Promise<WorkspaceGitDiff> {
    const processes = transports.processes;
    const revision = await repositoryRevision(registration, transports);
    const pathStyle = registrationPathStyle(registration);
    const readPatch = (args: string[]) => readReviewPatch(args, paths, path => literalGitPathspec(path, pathStyle), async command =>
      (await runRemote(processes, "git", command, registration.root, 30_000, MAXIMUM_PROCESS_OUTPUT)).stdout);
    const whitespace = options.ignoreWhitespace === true ? ["--ignore-all-space"] : [];
    const tracked = await readPatch(["diff", "--no-ext-diff", "--find-renames", ...whitespace]);
    const untracked = await this.#readUntrackedDiff(registration, transports, paths, options.ignoreWhitespace === true);
    let truncated = untracked.truncated;
    let workingTree = tracked;
    if (Buffer.byteLength(tracked) + Buffer.byteLength(untracked.patch) <= MAXIMUM_PROCESS_OUTPUT) {
      workingTree = tracked + untracked.patch;
    } else {
      truncated = true;
    }
    const index = await readPatch(["diff", "--cached", "--no-ext-diff", "--find-renames", ...whitespace]);
    const base = typeof options.baseRevision === "string" && options.baseRevision !== "" ? validateRemoteGitRevision(options.baseRevision, "base") : undefined;
    const head = typeof options.headRevision === "string" && options.headRevision !== "" ? validateRemoteGitRevision(options.headRevision, "head") : undefined;
    const comparison = base === undefined
      ? ""
      : await readPatch(["diff", "--no-ext-diff", "--no-textconv", "--find-renames", ...whitespace, "--end-of-options", base, head ?? "HEAD"]);
    const headRevision = head ?? await gitOptional(processes, registration.root, ["rev-parse", "--verify", "HEAD^{commit}"]);
    if (await repositoryRevision(registration, transports) !== revision) throw new WorkspaceGitReviewError("Remote Review changed while it was read.", "stale");
    return {
      index,
      workingTree,
      comparison,
      ...(truncated ? { truncated: true } : {}),
      repositoryRevision: revision,
      ...(base === undefined ? {} : { baseRevision: base }),
      ...(headRevision === undefined ? {} : { headRevision })
    };
  }

  async #gitReviewDiff(
    registration: WorkspaceRegistration,
    transports: RemoteTransports,
    input: WorkspaceGitReviewDiffInput,
    entry: "review" | "preview" = "preview"
  ): Promise<WorkspaceGitDiff> {
    const requested = input.sourceRevision?.trim() ?? "";
    const initialTrustedReview = entry === "review" && registration.trusted === true
      && input.expectedRepositoryRevision === undefined && input.expectedMergeBaseRevision === undefined;
    const isImmutable = requested !== "" && immutableRevision(requested);
    const pinHead = input.source === "commit" && requested === "HEAD";
    const pinCommitRef = input.source === "commit" && !isImmutable && !pinHead && requested !== "" && isSafeGitRevision(requested, false);
    const resolveBranchRef = input.source === "branch" && !isImmutable && (requested === "" || isSafeGitRevision(requested, false));
    if ((input.source === "commit" || input.source === "branch") && !isImmutable) {
      // Only the initial trusted review may resolve symbolic refs or the default branch base.
      // Follow-up fenced reads, previews, and untrusted workspaces must supply the immutable OID.
      if (!initialTrustedReview || (!pinHead && !pinCommitRef && !resolveBranchRef)) {
        throw new WorkspaceGitReviewError("Remote Review requires an immutable source revision.", "invalid");
      }
    }
    const processes = transports.processes;
    const diff = await this.#gitDiff(registration, transports, input.paths, { ignoreWhitespace: input.ignoreWhitespace });
    if (input.expectedRepositoryRevision !== undefined && input.expectedRepositoryRevision !== diff.repositoryRevision) {
      throw new WorkspaceGitReviewError("Remote Review is stale.", "stale");
    }
    const pushTarget = registration.remote?.binding.kind === "ssh"
      ? await readDefaultGitPushTarget(remoteReviewGit(registration, transports))
      : undefined;
    const current = pushTarget === undefined ? diff : { ...diff, pushTarget };
    if (input.source === "unstaged") return { ...current, index: "", comparison: "" };
    if (input.source === "staged") return { ...current, workingTree: "", comparison: "" };
    const pathStyle = registrationPathStyle(registration);
    const readPatch = (args: string[]) => readReviewPatch(args, input.paths ?? [], path => literalGitPathspec(path, pathStyle), async command =>
      (await runRemote(processes, "git", command, registration.root, 30_000, MAXIMUM_PROCESS_OUTPUT)).stdout);
    if (input.source === "commit") {
      let source: string | undefined;
      if (isImmutable) source = requested;
      else if (pinHead) source = diff.headRevision;
      else if (pinCommitRef) {
        source = await gitOptional(processes, registration.root, ["rev-parse", "--verify", "--end-of-options", `${requested}^{commit}`]);
      }
      if (source === undefined || !immutableRevision(source)) {
        throw new WorkspaceGitReviewError("Remote Review source is invalid.", "invalid");
      }
      if (pinHead) await assertPinnedReviewHead(registration, transports, source);
      const parents = (await runRemote(processes, "git", ["rev-list", "--parents", "-n", "1", source], registration.root, 20_000, 1024 * 1024)).stdout.trim().split(/\s+/u);
      const [commit, base] = parents;
      if (commit === undefined || !immutableRevision(commit) || (base !== undefined && !immutableRevision(base))
        || ((pinHead || pinCommitRef) && (commit !== source || (base !== undefined && base.length !== source.length)))) {
        throw new WorkspaceGitReviewError("Remote Review commit or first parent is invalid.", "unsupported");
      }
      const patchOptions = ["--no-ext-diff", "--no-textconv", "--find-renames", ...(input.ignoreWhitespace ? ["--ignore-all-space"] : [])];
      const args = base === undefined
        ? ["diff-tree", "--root", "--no-commit-id", "-r", "-p", ...patchOptions, commit]
        : ["diff", ...patchOptions, base, commit];
      const comparison = await readPatch(args);
      if (pinHead) await assertPinnedReviewHead(registration, transports, source);
      else if (pinCommitRef) {
        const after = await gitOptional(processes, registration.root, ["rev-parse", "--verify", "--end-of-options", `${requested}^{commit}`]);
        if (after !== source) throw new WorkspaceGitReviewError("Remote Review source changed during Review.", "stale");
      }
      return { ...current, index: "", workingTree: "", comparison, headRevision: source, ...(base === undefined ? {} : { baseRevision: base }), source: "commit", sourceRevision: source };
    }
    let baseOid: string;
    let resolvedBaseRef: string | undefined;
    let branchBaseWarning: WorkspaceGitDiff["branchBaseWarning"];
    if (isImmutable) {
      baseOid = requested;
    } else {
      const resolved = await this.#resolveRemoteBranchBase(registration, transports, requested);
      baseOid = resolved.oid;
      resolvedBaseRef = resolved.ref;
      branchBaseWarning = resolved.warning;
    }
    const head = (await runRemote(processes, "git", ["rev-parse", "--verify", "HEAD^{commit}"], registration.root, 20_000, 1024 * 1024)).stdout.trim();
    if (!immutableRevision(head)) throw new WorkspaceGitReviewError("Remote HEAD is not a full commit ID.", "unsupported");
    const mergeBase = (await runRemote(processes, "git", ["merge-base", head, baseOid], registration.root, 20_000, 1024 * 1024)).stdout.trim();
    const comparison = await readPatch(["diff", "--no-ext-diff", "--no-textconv", "--find-renames", ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []), mergeBase, head]);
    if (!isImmutable) {
      const afterHead = await gitOptional(processes, registration.root, ["rev-parse", "--verify", "HEAD^{commit}"]);
      if (afterHead !== head) throw new WorkspaceGitReviewError("Remote HEAD changed during Review.", "stale");
    }
    return {
      ...current,
      index: "",
      workingTree: "",
      comparison,
      baseRevision: baseOid,
      headRevision: head,
      mergeBaseRevision: mergeBase,
      source: "branch",
      sourceRevision: baseOid,
      ...(requested !== "" && !isImmutable ? { requestedBaseRef: requested } : {}),
      ...(resolvedBaseRef === undefined ? {} : { resolvedBaseRef }),
      ...(branchBaseWarning === undefined ? {} : { branchBaseWarning })
    };
  }

  async #resolveRemoteBranchBase(
    registration: WorkspaceRegistration,
    transports: RemoteTransports,
    requested: string
  ): Promise<{
    readonly ref: string;
    readonly oid: string;
    readonly warning?: { readonly kind: "requested_base_missing"; readonly requestedBaseRef: string; readonly resolvedBaseRef: string };
  }> {
    const processes = transports.processes;
    const cwd = registration.root;
    const [currentResult, upstreamResult, remoteDefaultResult, configuredDefaultResult, refsResult] = await Promise.all([
      runRemote(processes, "git", ["symbolic-ref", "--quiet", "--short", "HEAD"], cwd, 10_000, 1024 * 1024, undefined, new Set([0, 1, 128])),
      runRemote(processes, "git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], cwd, 10_000, 1024 * 1024, undefined, new Set([0, 1, 128])),
      runRemote(processes, "git", ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], cwd, 10_000, 1024 * 1024, undefined, new Set([0, 1, 128])),
      runRemote(processes, "git", ["config", "--get", "init.defaultBranch"], cwd, 10_000, 1024 * 1024, undefined, new Set([0, 1, 128])),
      runRemote(processes, "git", ["for-each-ref", "--format=%(refname)%1f%(refname:short)%1f%(objectname)%00", "refs/heads", "refs/remotes"], cwd, 20_000, MAXIMUM_PROCESS_OUTPUT)
    ]);
    transports.assertCurrent();
    const normalizeRef = (raw: string): string | undefined => {
      const value = raw.trim().replace(/^refs\/(?:heads|remotes)\//u, "");
      return value !== "" && isSafeGitRevision(value, false) ? value : undefined;
    };
    const currentBranch = currentResult.exitCode === 0 ? currentResult.stdout.trim() : "";
    const configuredDefault = configuredDefaultResult.exitCode === 0 ? normalizeRef(configuredDefaultResult.stdout) : undefined;
    const customDefault = configuredDefault === "main" || configuredDefault === "master" ? undefined : configuredDefault;
    const remoteDefaultFullRef = remoteDefaultResult.exitCode === 0 ? remoteDefaultResult.stdout.trim() : "";
    const remoteDefaultRef = normalizeRef(remoteDefaultFullRef);
    const upstreamRef = upstreamResult.exitCode === 0 ? normalizeRef(upstreamResult.stdout) : undefined;
    type Candidate = { readonly ref: string; readonly oid: string; readonly kind: "remote-default" | "upstream" | "local" | "remote" };
    const byRef = new Map<string, Candidate>();
    const add = (candidate: Candidate) => {
      if (candidate.ref === "" || !isSafeGitRevision(candidate.ref, false) || byRef.has(candidate.ref)) return;
      byRef.set(candidate.ref, candidate);
    };
    if (remoteDefaultRef !== undefined && remoteDefaultFullRef !== "") {
      const oid = await gitOptional(processes, cwd, ["rev-parse", "--verify", "--end-of-options", `${remoteDefaultFullRef}^{commit}`]);
      if (oid !== undefined && immutableRevision(oid)) add({ ref: remoteDefaultRef, oid, kind: "remote-default" });
    }
    for (const record of refsResult.stdout.split("\0").map(item => item.trim()).filter(Boolean)) {
      const [fullRef = "", fallbackRef = "", oid = ""] = record.split("\x1f");
      const local = fullRef.startsWith("refs/heads/");
      const remote = fullRef.startsWith("refs/remotes/");
      if ((!local && !remote) || fullRef.endsWith("/HEAD") || !immutableRevision(oid)) continue;
      const ref = local ? fullRef.slice("refs/heads/".length) : remote ? fullRef.slice("refs/remotes/".length) : fallbackRef;
      if (local && ref === currentBranch) continue;
      add({ ref, oid, kind: local ? "local" : "remote" });
    }
    const defaultRefs = new Set([remoteDefaultRef, "origin/main", "origin/master", customDefault ? `origin/${customDefault}` : undefined, "main", "master", customDefault].filter((v): v is string => v !== undefined));
    if (upstreamRef !== undefined && !defaultRefs.has(upstreamRef)) {
      const existing = byRef.get(upstreamRef);
      if (existing !== undefined) byRef.set(upstreamRef, { ...existing, kind: "upstream" });
    }
    const priority = (candidate: Candidate): number => {
      if (candidate.kind === "remote-default") return 0;
      if (candidate.ref === "origin/main") return 1;
      if (candidate.ref === "origin/master") return 2;
      if (customDefault !== undefined && candidate.ref === `origin/${customDefault}`) return 3;
      if (candidate.ref === "main") return 4;
      if (candidate.ref === "master") return 5;
      if (customDefault !== undefined && candidate.ref === customDefault) return 6;
      if (candidate.kind === "upstream") return 7;
      if (candidate.kind === "local") return 8;
      return 9;
    };
    const sorted = [...byRef.values()].sort((left, right) => priority(left) - priority(right) || left.ref.localeCompare(right.ref));
    const pickDefault = () => {
      const candidate = sorted.find(item => item.kind !== "upstream");
      if (candidate !== undefined) return candidate;
      throw new WorkspaceGitReviewError("No safe default branch base is configured. Select an explicit base ref.", "unsupported");
    };
    if (requested === "") return pickDefault();
    const matched = sorted.find(candidate => candidate.ref === requested);
    if (matched !== undefined) return matched;
    const directOid = await gitOptional(processes, cwd, ["rev-parse", "--verify", "--end-of-options", `${requested}^{commit}`]);
    if (directOid !== undefined && immutableRevision(directOid)) {
      return { ref: requested, oid: directOid };
    }
    const fallback = pickDefault();
    return {
      ...fallback,
      warning: {
        kind: "requested_base_missing",
        requestedBaseRef: requested,
        resolvedBaseRef: fallback.ref
      }
    };
  }

  async #gitReviewSources(
    registration: WorkspaceRegistration,
    transports: RemoteTransports,
    input: WorkspaceGitReviewSourcesInput = {}
  ): Promise<WorkspaceGitReviewSources> {
    const processes = transports.processes;
    const cwd = registration.root;
    const requested = input.baseRef?.trim() ?? "";
    if (requested !== "" && !isSafeGitRevision(requested, false)) {
      throw new WorkspaceGitReviewError("Branch base ref is invalid.", "invalid");
    }
    const commitLimit = Math.max(1, Math.min(Math.trunc(input.commitLimit ?? 50) || 50, 200));
    const [currentResult, upstreamResult, remoteDefaultResult, configuredDefaultResult, refsResult] = await Promise.all([
      runRemote(processes, "git", ["symbolic-ref", "--quiet", "--short", "HEAD"], cwd, 10_000, 1024 * 1024, undefined, new Set([0, 1, 128])),
      runRemote(processes, "git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], cwd, 10_000, 1024 * 1024, undefined, new Set([0, 1, 128])),
      runRemote(processes, "git", ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], cwd, 10_000, 1024 * 1024, undefined, new Set([0, 1, 128])),
      runRemote(processes, "git", ["config", "--get", "init.defaultBranch"], cwd, 10_000, 1024 * 1024, undefined, new Set([0, 1, 128])),
      runRemote(processes, "git", ["for-each-ref", "--format=%(refname)%1f%(refname:short)%1f%(objectname)%00", "refs/heads", "refs/remotes"], cwd, 20_000, MAXIMUM_PROCESS_OUTPUT)
    ]);
    transports.assertCurrent();
    const normalizeRef = (raw: string): string | undefined => {
      const value = raw.trim().replace(/^refs\/(?:heads|remotes)\//u, "");
      return value !== "" && isSafeGitRevision(value, false) ? value : undefined;
    };
    const remoteOf = (ref: string): string | undefined => {
      const slash = ref.indexOf("/");
      return slash > 0 ? ref.slice(0, slash) : undefined;
    };
    const currentBranch = currentResult.exitCode === 0 ? currentResult.stdout.trim() : "";
    const configuredDefault = configuredDefaultResult.exitCode === 0 ? normalizeRef(configuredDefaultResult.stdout) : undefined;
    const customDefault = configuredDefault === "main" || configuredDefault === "master" ? undefined : configuredDefault;
    const remoteDefaultFullRef = remoteDefaultResult.exitCode === 0 ? remoteDefaultResult.stdout.trim() : "";
    const remoteDefaultRef = normalizeRef(remoteDefaultFullRef);
    const upstreamRef = upstreamResult.exitCode === 0 ? normalizeRef(upstreamResult.stdout) : undefined;
    const byRef = new Map<string, WorkspaceGitBranchBaseCandidate>();
    const add = (candidate: WorkspaceGitBranchBaseCandidate) => {
      if (candidate.ref === "" || !isSafeGitRevision(candidate.ref, false) || byRef.has(candidate.ref)) return;
      byRef.set(candidate.ref, candidate);
    };
    if (remoteDefaultRef !== undefined && remoteDefaultFullRef !== "") {
      const oid = await gitOptional(processes, cwd, ["rev-parse", "--verify", "--end-of-options", `${remoteDefaultFullRef}^{commit}`]);
      if (oid !== undefined && immutableRevision(oid)) {
        const remote = remoteOf(remoteDefaultRef);
        add({ ref: remoteDefaultRef, oid, kind: "remote-default", ...(remote === undefined ? {} : { remote }) });
      }
    }
    for (const record of refsResult.stdout.split("\0").map(item => item.trim()).filter(Boolean)) {
      const [fullRef = "", fallbackRef = "", oid = ""] = record.split("\x1f");
      const local = fullRef.startsWith("refs/heads/");
      const remote = fullRef.startsWith("refs/remotes/");
      if ((!local && !remote) || fullRef.endsWith("/HEAD") || !immutableRevision(oid)) continue;
      const ref = local ? fullRef.slice("refs/heads/".length) : remote ? fullRef.slice("refs/remotes/".length) : fallbackRef;
      if (local && ref === currentBranch) continue;
      const remoteName = local ? undefined : remoteOf(ref);
      add({ ref, oid, kind: local ? "local" : "remote", ...(remoteName === undefined ? {} : { remote: remoteName }) });
    }
    const defaultRefs = new Set([remoteDefaultRef, "origin/main", "origin/master", customDefault ? `origin/${customDefault}` : undefined, "main", "master", customDefault].filter((v): v is string => v !== undefined));
    if (upstreamRef !== undefined && !defaultRefs.has(upstreamRef)) {
      const existing = byRef.get(upstreamRef);
      if (existing !== undefined) byRef.set(upstreamRef, { ...existing, kind: "upstream" });
    }
    const priority = (candidate: WorkspaceGitBranchBaseCandidate): number => {
      if (candidate.kind === "remote-default") return 0;
      if (candidate.ref === "origin/main") return 1;
      if (candidate.ref === "origin/master") return 2;
      if (customDefault !== undefined && candidate.ref === `origin/${customDefault}`) return 3;
      if (candidate.ref === "main") return 4;
      if (candidate.ref === "master") return 5;
      if (customDefault !== undefined && candidate.ref === customDefault) return 6;
      if (candidate.kind === "upstream") return 7;
      if (candidate.kind === "local") return 8;
      return 9;
    };
    const sorted = [...byRef.values()].sort((left, right) => priority(left) - priority(right) || left.ref.localeCompare(right.ref));
    const branchCandidates: WorkspaceGitBranchBaseCandidate[] = [];
    for (const candidate of sorted) {
      if (candidate.kind !== "local") {
        branchCandidates.push(candidate);
        continue;
      }
      const remote = byRef.get(`origin/${candidate.ref}`);
      if (remote === undefined || remote.oid === candidate.oid) {
        branchCandidates.push(candidate);
        continue;
      }
      const ancestor = await runRemote(processes, "git", ["merge-base", "--is-ancestor", candidate.oid, remote.oid], cwd, 10_000, 1024, undefined, new Set([0, 1, 128])).catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
      branchCandidates.push(ancestor.exitCode === 0 ? { ...candidate, isStaleRisk: true } : candidate);
    }
    transports.assertCurrent();
    const defaultCandidate = branchCandidates.find(item => item.kind !== "upstream");
    let resolvedBase: WorkspaceGitBranchBaseCandidate | undefined;
    let branchBaseWarning: WorkspaceGitDiff["branchBaseWarning"];
    if (requested !== "") {
      const matched = branchCandidates.find(candidate => candidate.ref === requested || (immutableRevision(requested) && candidate.oid === requested));
      if (matched !== undefined) {
        resolvedBase = matched;
      } else {
        const directOid = await gitOptional(processes, cwd, ["rev-parse", "--verify", "--end-of-options", `${requested}^{commit}`]);
        if (directOid !== undefined && immutableRevision(directOid)) {
          resolvedBase = { ref: requested, oid: directOid, kind: "local" };
        } else if (defaultCandidate !== undefined) {
          resolvedBase = defaultCandidate;
          branchBaseWarning = { kind: "requested_base_missing", requestedBaseRef: requested, resolvedBaseRef: defaultCandidate.ref };
        }
      }
    } else {
      resolvedBase = defaultCandidate;
    }
    const headOid = await gitOptional(processes, cwd, ["rev-parse", "--verify", "HEAD^{commit}"]);
    transports.assertCurrent();
    if (headOid === undefined || !immutableRevision(headOid)) {
      return {
        workspaceId: registration.id,
        branchCandidates,
        branchCommits: [],
        recentCommits: [],
        ...(resolvedBase === undefined ? {} : { resolvedBaseRef: resolvedBase.ref, resolvedBaseOid: resolvedBase.oid }),
        ...(branchBaseWarning === undefined ? {} : { branchBaseWarning }),
        warning: "unborn"
      };
    }
    const parseLog = (stdout: string): WorkspaceGitReviewCommit[] => {
      const commits: WorkspaceGitReviewCommit[] = [];
      for (const record of stdout.split(/\r?\n/u)) {
        const trimmed = record.trim();
        if (trimmed === "") continue;
        const firstSep = trimmed.indexOf("\0");
        const secondSep = firstSep === -1 ? -1 : trimmed.indexOf("\0", firstSep + 1);
        if (firstSep === -1 || secondSep === -1) continue;
        const oid = trimmed.slice(0, firstSep).trim();
        if (!immutableRevision(oid)) continue;
        const rawTime = Number(trimmed.slice(firstSep + 1, secondSep).trim());
        commits.push({
          oid,
          shortOid: oid.slice(0, 7),
          title: trimmed.slice(secondSep + 1),
          authorTimeSeconds: Number.isSafeInteger(rawTime) && rawTime >= 0 ? rawTime : 0
        });
      }
      return commits;
    };
    const recentResult = await runRemote(processes, "git", ["log", "--no-decorate", `--max-count=${commitLimit}`, "--format=%H%x00%ct%x00%s", headOid], cwd, 20_000, MAXIMUM_PROCESS_OUTPUT, undefined, new Set([0, 128]));
    const recentCommits = recentResult.exitCode === 0 ? parseLog(recentResult.stdout) : [];
    let mergeBaseOid: string | undefined;
    let branchCommits: WorkspaceGitReviewCommit[] = [];
    if (resolvedBase !== undefined) {
      const mbResult = await runRemote(processes, "git", ["merge-base", resolvedBase.oid, headOid], cwd, 10_000, 1024, undefined, new Set([0, 1, 128]));
      const candidateMergeBase = mbResult.exitCode === 0 ? mbResult.stdout.trim() : "";
      if (immutableRevision(candidateMergeBase)) {
        mergeBaseOid = candidateMergeBase;
        const branchLog = await runRemote(processes, "git", ["log", "--no-decorate", `--max-count=${commitLimit}`, "--format=%H%x00%ct%x00%s", `${candidateMergeBase}..${headOid}`], cwd, 20_000, MAXIMUM_PROCESS_OUTPUT, undefined, new Set([0, 128]));
        branchCommits = branchLog.exitCode === 0 ? parseLog(branchLog.stdout) : [];
      }
    }
    transports.assertCurrent();
    return {
      workspaceId: registration.id,
      branchCandidates,
      branchCommits,
      recentCommits,
      ...(resolvedBase === undefined ? {} : { resolvedBaseRef: resolvedBase.ref, resolvedBaseOid: resolvedBase.oid }),
      headOid,
      ...(mergeBaseOid === undefined ? {} : { mergeBaseOid }),
      ...(branchBaseWarning === undefined ? {} : { branchBaseWarning }),
      ...(branchCandidates.length === 0 ? { warning: "no_base_candidates" as const } : {})
    };
  }

  async #readUntrackedDiff(
    registration: WorkspaceRegistration,
    transports: RemoteTransports,
    paths: readonly string[],
    ignoreWhitespace: boolean
  ): Promise<{ readonly patch: string; readonly truncated: boolean }> {
    const pathStyle = registrationPathStyle(registration);
    const listed = await runRemote(transports.processes, "git", ["ls-files", "--others", "--exclude-standard", "-z", "--", ...paths.map(path => literalGitPathspec(path, pathStyle))],
      registration.root, 20_000, MAXIMUM_PROCESS_OUTPUT);
    const patches: string[] = [];
    let bytes = 0;
    let truncated = false;
    for (const entry of listed.stdout.split("\0").filter((item) => item !== "" && !item.endsWith("/"))) {
      const relativePath = canonicalRelative(entry, false, pathStyle), absolute = remoteWorkspacePath(registration, relativePath, false);
      const info = await transports.files.stat(absolute);
      let patch: string;
      const oldPath = JSON.stringify(`a/${relativePath}`), newPath = JSON.stringify(`b/${relativePath}`);
      const placeholder = `diff --git ${oldPath} ${newPath}\nnew file mode ${info.kind === "symbolic_link" ? "120000" : "100644"}\nBinary files /dev/null and ${newPath} differ\n`;
      if (truncated || info.kind !== "file" || info.size > WORKSPACE_TEXT_FILE_MAXIMUM_BYTES) {
        patch = placeholder;
      } else {
        await assertRemoteMutationPath(registration, transports.files, absolute, true);
        patch = (await runRemote(transports.processes, "git", ["diff", "--no-index", "--no-color", "--src-prefix=a/", "--dst-prefix=b/",
          ...(ignoreWhitespace ? ["--ignore-all-space"] : []), "--", "/dev/null", relativePath], registration.root, 30_000, MAXIMUM_PROCESS_OUTPUT, undefined, new Set([0, 1]))).stdout;
      }
      const nextBytes = Buffer.byteLength(patch);
      if (bytes + nextBytes > MAXIMUM_PROCESS_OUTPUT) {
        truncated = true;
        const placeholderBytes = Buffer.byteLength(placeholder);
        if (bytes + placeholderBytes <= MAXIMUM_PROCESS_OUTPUT) {
          bytes += placeholderBytes;
          patches.push(placeholder);
        }
        continue;
      }
      bytes += nextBytes;
      patches.push(patch.endsWith("\n") ? patch : `${patch}\n`);
    }
    return { patch: patches.join(""), truncated };
  }

  async #readGitDiffFile(
    registration: WorkspaceRegistration,
    transports: RemoteTransports,
    input: RemoteGitDiffFileInput
  ): Promise<{ text: string; truncated: boolean; repositoryRevision: string }> {
    const current = await repositoryRevision(registration, transports);
    if (current !== input.expectedRepositoryRevision) throw new WorkspaceGitReviewError("Remote Review is stale.", "stale");
    const path = canonicalRelative(input.path, false, registrationPathStyle(registration));
    let bytes: Buffer;
    if (input.source === "workingTree") {
      const absolute = remoteWorkspacePath(registration, path, false);
      await assertRemoteMutationPath(registration, transports.files, absolute, true);
      const info = await transports.files.stat(absolute);
      bytes = Buffer.from(await transports.files.read({
        path: absolute,
        maximumBytes: Math.min(Math.max(info.size, 1), (input.maximumBytes ?? WORKSPACE_TEXT_FILE_MAXIMUM_BYTES) + 1),
        allowTruncated: true
      }));
    } else {
      const head = input.headRevision === undefined ? "HEAD" : validateRemoteGitRevision(input.headRevision, "head");
      const object = input.source === "index" ? `:${path}` : `${head}:${path}`;
      bytes = Buffer.from((await runRemote(transports.processes, "git", ["show", "--end-of-options", object], registration.root, 20_000, (input.maximumBytes ?? WORKSPACE_TEXT_FILE_MAXIMUM_BYTES) + 1)).stdout, "utf8");
    }
    if (bytes.includes(0)) throw new WorkspaceGitReviewError("Remote Review file is binary.", "unsupported");
    const maximum = input.maximumBytes ?? WORKSPACE_TEXT_FILE_MAXIMUM_BYTES;
    return { text: bytes.subarray(0, maximum).toString("utf8"), truncated: bytes.byteLength > maximum, repositoryRevision: current };
  }

  async #readGitReviewFile(
    registration: WorkspaceRegistration,
    transports: RemoteTransports,
    input: RemoteGitReviewFileInput
  ): Promise<{ text: string; truncated: boolean; repositoryRevision: string; mergeBaseRevision?: string }> {
    const before = await this.#gitReviewDiff(registration, transports, input);
    if (before.repositoryRevision !== input.expectedRepositoryRevision || before.mergeBaseRevision !== input.expectedMergeBaseRevision) throw new WorkspaceGitReviewError("Remote Review is stale.", "stale");
    const source = input.source === "unstaged" ? "workingTree" : input.source === "staged" ? "index" : "comparison";
    const file = await this.#readGitDiffFile(registration, transports, {
      path: input.path,
      source,
      expectedRepositoryRevision: input.expectedRepositoryRevision,
      ...(before.headRevision === undefined ? {} : { headRevision: before.headRevision }),
      ...(input.maximumBytes === undefined ? {} : { maximumBytes: input.maximumBytes })
    });
    const after = await this.#gitReviewDiff(registration, transports, input);
    if (after.repositoryRevision !== before.repositoryRevision || after.headRevision !== before.headRevision || after.mergeBaseRevision !== before.mergeBaseRevision) throw new WorkspaceGitReviewError("Remote Review changed while it was read.", "stale");
    return { ...file, ...(after.mergeBaseRevision === undefined ? {} : { mergeBaseRevision: after.mergeBaseRevision }) };
  }

  async #readGitDiffImage(
    registration: WorkspaceRegistration,
    transports: RemoteTransports,
    input: RemoteGitImageInput
  ): Promise<WorkspaceGitImagePreview> {
    const pathStyle = registrationPathStyle(registration);
    const path = canonicalRelative(input.path, false, pathStyle), oldPath = input.oldPath ? canonicalRelative(input.oldPath, false, pathStyle) : path;
    if (!reviewImageMimeType(path) && !reviewImageMimeType(oldPath)) throw new WorkspaceGitReviewError("Only approved raster image formats can be previewed.", "unsupported");
    const before = await this.#gitReviewDiff(registration, transports, input);
    if (before.repositoryRevision !== input.expectedRepositoryRevision || before.mergeBaseRevision !== input.expectedMergeBaseRevision) {
      throw new WorkspaceGitReviewError("Remote Review is stale.", "stale");
    }
    const missing = (path: string): WorkspaceGitImageSide => ({ present: false, tooLarge: false, path });
    const side = (path: string, size: number, bytes?: Buffer): WorkspaceGitImageSide => ({ present: true,
      tooLarge: size > WORKSPACE_GIT_IMAGE_MAXIMUM_BYTES, path, mediaType: reviewImageMimeType(path), ...(bytes === undefined ? {} : { bytes }) });
    const read = async (tree: string | undefined, path: string): Promise<WorkspaceGitImageSide> => {
      if (tree === undefined) return missing(path);
      const objectPath = `${tree}:${path}`;
      const sizeResult = await runRemote(transports.processes, "git", ["cat-file", "-s", objectPath], registration.root, 20_000, 1024, undefined, new Set([0, 128]));
      if (sizeResult.exitCode !== 0) return missing(path);
      const size = Number(sizeResult.stdout.trim());
      if (!Number.isSafeInteger(size) || size < 0) throw new WorkspaceGitReviewError("Remote image size is invalid.", "invalid");
      if (size > WORKSPACE_GIT_IMAGE_MAXIMUM_BYTES) return side(path, size);
      const result = await runRemote(transports.processes, "git", ["show", objectPath], registration.root, 20_000, WORKSPACE_GIT_IMAGE_MAXIMUM_BYTES);
      return side(path, size, result.stdoutBytes);
    };
    let oldImage: WorkspaceGitImageSide;
    let newImage: WorkspaceGitImageSide;
    if (input.source === "unstaged") {
      oldImage = await read("", oldPath);
      const absolute = remoteWorkspacePath(registration, path, false);
      let info: RemoteFileStat | undefined;
      try { info = await transports.files.stat(absolute); } catch { transports.assertCurrent(); }
      if (info === undefined) newImage = missing(path);
      else {
        await assertRemoteMutationPath(registration, transports.files, absolute, true);
        if (info.kind !== "file") throw new WorkspaceGitReviewError("Remote image must be a regular file.", "unsupported");
        const bytes = info.size > WORKSPACE_GIT_IMAGE_MAXIMUM_BYTES ? undefined : Buffer.from(await transports.files.read({ path: absolute, maximumBytes: Math.max(info.size, 1) }));
        newImage = side(path, info.size, bytes);
      }
    } else if (input.source === "staged") {
      oldImage = await read(before.headRevision, oldPath); newImage = await read("", path);
    } else {
      oldImage = await read(input.source === "commit" ? before.baseRevision : before.mergeBaseRevision, oldPath);
      newImage = await read(before.headRevision, path);
    }
    const after = await this.#gitReviewDiff(registration, transports, input);
    if (after.repositoryRevision !== before.repositoryRevision || after.headRevision !== before.headRevision || after.baseRevision !== before.baseRevision || after.mergeBaseRevision !== before.mergeBaseRevision) {
      throw new WorkspaceGitReviewError("Remote Review changed while the images were read.", "stale");
    }
    return { oldImage, newImage, repositoryRevision: after.repositoryRevision, ...(after.mergeBaseRevision === undefined ? {} : { mergeBaseRevision: after.mergeBaseRevision }) };
  }

  async #applyGitDiffHunk(registration: WorkspaceRegistration, transports: RemoteTransports, input: WorkspaceGitHunkMutation): Promise<string> {
    return this.#applyGitDiff(registration, transports, {
      ...input,
      source: mutableGitSource(input.source),
      target: "hunk"
    });
  }

  async #applyGitDiff(registration: WorkspaceRegistration, transports: RemoteTransports, input: WorkspaceGitMutation): Promise<string> {
    assertReviewSelection(input.target, input.lines, input.hunkIndex);
    if (input.target === "lines") throw new WorkspaceGitReviewError("Line actions require a local workspace.", "unsupported");
    const processes = transports.processes;
    if (input.action === "revert" && input.confirmRevert !== true) throw new WorkspaceGitReviewError("Remote revert requires confirmation.", "invalid");
    if (input.source !== (input.action === "unstage" ? "staged" : "unstaged")) {
      throw new WorkspaceGitReviewError("The remote Git action does not match its Review source.", "invalid");
    }
    const current = await repositoryRevision(registration, transports);
    if (current !== input.expectedRepositoryRevision) throw new WorkspaceGitReviewError("Remote Review is stale.", "stale");
    const pathStyle = registrationPathStyle(registration);
    const path = canonicalRelative(input.path, false, pathStyle);
    const paths = [...new Set([input.oldPath, path].filter((value): value is string => value !== undefined && value !== "").map(value => canonicalRelative(value, false, pathStyle)))];
    let raw = (await runRemote(processes, "git", ["diff", "--binary", "--no-color", "--find-renames", ...(input.source === "staged" ? ["--cached"] : []),
      ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []), "--", ...paths.map(value => literalGitPathspec(value, pathStyle))], registration.root, 20_000, MAXIMUM_PROCESS_OUTPUT)).stdout;
    if (raw === "" && input.target === "file") {
      await this.#applyUntrackedFileMutation(registration, transports, input, path, current);
    } else {
      if (raw === "" && input.source === "unstaged") {
        raw = (await this.#readUntrackedDiff(registration, transports, [path], input.ignoreWhitespace === true)).patch;
      }
      const filePatch = selectDiffFilePatch(raw);
      const reverse = input.action !== "stage";
      const patch = input.target === "file" ? filePatch : selectDiffHunkPatch(filePatch, input.hunkIndex ?? -1, reverse);
      const args = ["apply", "--whitespace=nowarn"];
      if (input.action !== "revert") args.push("--cached");
      if (reverse) args.push("--reverse");
      if (input.ignoreWhitespace) args.push("--ignore-space-change");
      if (await repositoryRevision(registration, transports) !== current) throw new WorkspaceGitReviewError("Remote Review is stale.", "stale");
      await requireRemoteGitRoot(registration, transports);
      await runRemote(processes, "git", [...args, "-"], registration.root, 20_000, 4 * 1024 * 1024, patch);
    }
    return repositoryRevision(registration, transports);
  }

  async #applyUntrackedFileMutation(registration: WorkspaceRegistration, transports: RemoteTransports,
    input: WorkspaceGitMutation, path: string, revision: string): Promise<void> {
    if (input.action === "unstage") throw new WorkspaceGitReviewError("The selected remote staged diff is stale.", "stale");
    const status = await runRemote(transports.processes, "git", ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", literalGitPathspec(path)],
      registration.root, 20_000, MAXIMUM_PROCESS_OUTPUT);
    if (status.stdout !== `?? ${path}\0`) throw new WorkspaceGitReviewError("The selected remote file is no longer untracked.", "stale");
    const absolute = remoteWorkspacePath(registration, path, false);
    await assertRemoteMutationPath(registration, transports.files, absolute, true);
    const before = await transports.files.stat(absolute);
    if (before.kind !== "file") throw new WorkspaceGitReviewError("Remote Review file actions require a regular file.", "unsupported");
    if (await repositoryRevision(registration, transports) !== revision) throw new WorkspaceGitReviewError("Remote Review is stale.", "stale");
    await requireRemoteGitRoot(registration, transports);
    await assertRemoteMutationPath(registration, transports.files, absolute, true);
    if (remoteRevision(await transports.files.stat(absolute)) !== remoteRevision(before)) throw new WorkspaceGitReviewError("The selected remote file changed.", "stale");
    if (input.action === "stage") await runRemote(transports.processes, "git", ["add", "--", literalGitPathspec(path)], registration.root, 20_000, 4 * 1024 * 1024);
    else await transports.files.remove(absolute, { recursive: false });
  }

  async #commit(registration: WorkspaceRegistration, transports: RemoteTransports, input: { message: string; expectedRepositoryRevision: string; includeUnstaged?: boolean }): Promise<WorkspaceGitCommitResult> {
    const processes = transports.processes;
    if (input.message.trim() === "" || Buffer.byteLength(input.message) > WORKSPACE_GIT_COMMIT_MESSAGE_MAXIMUM_BYTES || input.message.includes("\0")) {
      throw new WorkspaceGitReviewError("Remote commit message is invalid.", "invalid");
    }
    const before = await repositoryRevision(registration, transports);
    if (before !== input.expectedRepositoryRevision) throw new WorkspaceGitReviewError("Remote Review is stale.", "stale");
    const assertIdle = async () => {
      if (await gitOperationInProgress(processes, transports.files, pathApi(registration), registration.root)) {
        throw new WorkspaceGitReviewError("Git Review cannot commit while another Git operation is in progress.", "unsupported");
      }
    };
    await requireRemoteGitRoot(registration, transports);
    if (input.includeUnstaged === true) {
      await assertIdle();
      await runRemote(processes, "git", ["add", "-A", "--", ":/"], registration.root, 120_000, 4 * 1024 * 1024);
    }
    await requireRemoteGitRoot(registration, transports);
    await assertIdle();
    await runRemote(processes, "git", ["commit", "-F", "-"], registration.root, 120_000, 4 * 1024 * 1024, input.message);
    const headRevision = (await runRemote(processes, "git", ["rev-parse", "HEAD"], registration.root, 20_000, 1024 * 1024)).stdout.trim();
    return { previousRepositoryRevision: before, repositoryRevision: await repositoryRevision(registration, transports), headRevision };
  }

  async #push(
    registration: WorkspaceRegistration,
    transports: RemoteTransports,
    input: RemoteGitPushInput
  ): Promise<WorkspaceGitPushResult> {
    const ssh = registration.remote?.binding.kind === "ssh";
    const git = remoteReviewGit(registration, transports);
    const { remote, remoteRef } = input;
    if (ssh) validateGitRemoteName(remote);
    else if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(remote)) throw new WorkspaceGitReviewError("Remote name is invalid.", "invalid");
    await validateGitRemoteRef(git, remoteRef);
    const before = await repositoryRevision(registration, transports);
    const head = (await git(["rev-parse", "HEAD"], 20_000, 1024 * 1024)).stdout.trim();
    if (before !== input.expectedRepositoryRevision || head !== input.expectedHeadRevision) throw new WorkspaceGitReviewError("Remote branch is stale.", "stale");
    const destinations = await readReviewRemoteDestinations(git, remote, true);
    const force = input.confirmForceWithLease === true;
    const expectedRemoteOid = input.expectedRemoteOid ?? "";
    if (force && !immutableRevision(expectedRemoteOid)) throw new WorkspaceGitReviewError("Remote lease is invalid.", "invalid");
    if (ssh && !force && expectedRemoteOid !== "") {
      throw new WorkspaceGitReviewError("A remote lease revision is only valid with force-with-lease confirmation.", "invalid");
    }

    let branch: string | undefined;
    let setUpstream = false;
    const readLease = async (expected?: string): Promise<{ readonly remoteOid: string; readonly ahead: number; readonly behind: number }> => {
      if (destinations.length !== 1) throw new WorkspaceGitReviewError("Review needs one push destination for force-with-lease.", "unsupported");
      await readReviewRemoteDestinations(git, remote, false);
      let remoteOid: string;
      try { remoteOid = await readRemoteReviewRefOid(git, remote, remoteRef); }
      catch (error) {
        if (expected !== undefined && error instanceof WorkspaceGitReviewError && error.kind === "invalid") {
          throw new WorkspaceGitReviewError("The remote branch changed after confirmation; refresh and retry.", "lease_expired");
        }
        throw error;
      }
      if (expected !== undefined && expected !== remoteOid) {
        throw new WorkspaceGitReviewError("The remote branch changed after confirmation; refresh and retry.", "lease_expired");
      }
      const counts = await readRemoteReviewAheadBehind(git, remote, remoteRef, head, remoteOid, false);
      if (counts.ahead === 0) throw new WorkspaceGitReviewError("The local branch has no new commits to push.", "invalid");
      return { remoteOid, ahead: counts.ahead, behind: Math.max(counts.behind, 1) };
    };
    if (ssh) {
      const currentBranch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], 10_000, 1024 * 1024, new Set([0, 1, 128]));
      branch = currentBranch.stdout.trim();
      if (currentBranch.exitCode !== 0 || branch === "") {
        throw new WorkspaceGitReviewError("Review push requires a current local branch.", "unsupported");
      }
      if (force) await readLease(expectedRemoteOid);
      else setUpstream = await readConfiguredGitUpstream(git, branch) === undefined;
      const currentDestinations = await readReviewRemoteDestinations(git, remote, true);
      if (currentDestinations.length !== destinations.length || currentDestinations.some((destination, index) => destination !== destinations[index])) {
        throw new WorkspaceGitReviewError("The configured push destination changed; refresh and retry.", "stale");
      }
      if (await repositoryRevision(registration, transports) !== before) {
        throw new WorkspaceGitReviewError("Remote branch is stale.", "stale");
      }
    }

    const args = ["push", ...(ssh ? ["--porcelain", "--no-follow-tags"] : [])];
    if (force) args.push(`--force-with-lease=${remoteRef}:${expectedRemoteOid}`);
    const result = await git([...args, remote, `${head}:${remoteRef}`], 120_000, 4 * 1024 * 1024,
      ssh ? new Set([0, 1, 128]) : undefined);
    if (result.exitCode !== 0) {
      const reason = result.stdout.split(/\r?\n/u).map(line => line.split("\t")).find(
        ([flag, refspec]) => flag === "!" && refspec?.split(":").at(-1) === remoteRef
      )?.[2];
      if (force && reason === "[rejected] (stale info)") {
        throw new WorkspaceGitReviewError("The remote branch changed after confirmation; refresh and retry.", "lease_expired");
      }
      if (force || (reason !== "[rejected] (fetch first)" && reason !== "[rejected] (non-fast-forward)")) {
        throw new WorkspaceGitReviewError("Git push failed.", "apply_failed");
      }
      const lease = await readLease();
      if (await repositoryRevision(registration, transports) !== before) {
        throw new WorkspaceGitReviewError("Remote branch is stale.", "stale");
      }
      return { kind: "needs_force", repositoryRevision: before, headRevision: head, remote, remoteRef, ...lease };
    }
    if (branch !== undefined && setUpstream) await recordReviewPushUpstream(git, branch, head, remote, remoteRef);
    return { kind: "pushed", repositoryRevision: await repositoryRevision(registration, transports), headRevision: head, remote, remoteRef };
  }

  #require(id: string): WorkspaceRegistration {
    const registration = this.#registrations.get(id);
    if (registration === undefined) throw new Error("Remote workspace is not registered.");
    return registration;
  }

  async #transports(registration: WorkspaceRegistration, signal?: AbortSignal, assertRequestCurrent?: () => void): Promise<RemoteTransports> {
    const remote = registration.remote!;
    assertRequestCurrent?.();
    signal?.throwIfAborted();
    const authority = await this.#remoteExecution.workspace(remote.binding, signal);
    const assertAuthority = (): void => { assertRequestCurrent?.(); authority.assertCurrent(); };
    await validateCapturedWorkspaceRoot(registration, authority.files, assertAuthority, signal);
    const assertCurrent = () => {
      signal?.throwIfAborted(); this.#assertOpen(); assertAuthority();
      if (this.#registrations.get(registration.id) !== registration) throw new WorkspaceEntryMutationError("The registered remote workspace changed.", "stale");
    };
    const guarded = async <T>(operation: () => Promise<T>): Promise<T> => { assertCurrent(); const value = await operation(); assertCurrent(); return value; };
    assertCurrent();
    return {
      files: {
        realpath: (...args) => guarded(() => authority.files.realpath(...args)),
        stat: (...args) => guarded(() => authority.files.stat(...args)),
        list: (...args) => guarded(() => authority.files.list(...args)),
        read: (...args) => guarded(() => authority.files.read(...args)),
        write: (...args) => guarded(() => authority.files.write(...args)),
        mkdir: (...args) => guarded(() => authority.files.mkdir(...args)),
        rename: (...args) => guarded(() => authority.files.rename(...args)),
        remove: (...args) => guarded(() => authority.files.remove(...args))
      },
      processes: { open: async request => {
        assertCurrent(); const child = await authority.processes.open(request);
        try { assertCurrent(); } catch (error) { child.kill(); throw error; } return child;
      } },
      assertCurrent,
      mutationScope: { executionIdentity: authority.mutationIdentity ?? authority.executionIdentity, pathStyle: authority.pathStyle,
        root: authority.pathStyle === "win32" ? win32.normalize(registration.root).toLowerCase() : posix.normalize(registration.root) },
      pathStyle: authority.pathStyle
    };
  }

  async #serializeMutation<Result>(scope: RemoteMutationScope, execute: () => Promise<Result>): Promise<Result> {
    const identity = JSON.stringify([scope.executionIdentity, scope.pathStyle]);
    const leases = this.#mutations.get(identity) ?? new Set<RemoteMutationLease>();
    const paths = scope.pathStyle === "win32" ? win32 : posix;
    const overlaps = (otherRoot: string): boolean => {
      const contains = (parent: string, candidate: string): boolean => {
        const suffix = paths.relative(parent, candidate);
        return suffix === "" || suffix !== ".." && !suffix.startsWith(`..${paths.sep}`) && !paths.isAbsolute(suffix);
      };
      return contains(scope.root, otherRoot) || contains(otherRoot, scope.root);
    };
    // A project can legally register both /repo and /repo/sub. Their absolute
    // files overlap even though their workspace IDs and roots are different.
    const previous = [...leases].filter(lease => overlaps(lease.root)).map(lease => lease.completion);
    let release!: () => void;
    const current: RemoteMutationLease = { root: scope.root, completion: new Promise<void>(resolve => { release = resolve; }) };
    leases.add(current); this.#mutations.set(identity, leases);
    await Promise.all(previous);
    try { return await execute(); }
    finally { release(); leases.delete(current); if (leases.size === 0 && this.#mutations.get(identity) === leases) this.#mutations.delete(identity); }
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Remote workspace service is closed.");
  }
}

interface RemoteTransports {
  readonly mutationScope: RemoteMutationScope;
  readonly files: RemoteFileTransportPort;
  readonly processes: RemoteProcessTransportPort;
  readonly pathStyle: "posix" | "win32";
  readonly assertCurrent: () => void;
}

interface RemoteMutationScope {
  readonly executionIdentity: string;
  readonly pathStyle: "posix" | "win32";
  readonly root: string;
}

interface RemoteMutationLease {
  readonly root: string;
  readonly completion: Promise<void>;
}

async function validateCapturedWorkspaceRoot(
  registration: WorkspaceRegistration,
  files: RemoteFileTransportPort,
  assertCurrent: () => void,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  assertCurrent();
  const canonical = await files.realpath(registration.root, signal);
  signal?.throwIfAborted();
  if (canonical !== registration.root || (await files.stat(canonical, signal)).kind !== "directory") {
    throw new Error("Remote workspace root must be a canonical directory.");
  }
  signal?.throwIfAborted();
  assertCurrent();
}

interface RemoteGitDiffFileInput {
  readonly path: string;
  readonly source: "index" | "workingTree" | "comparison";
  readonly expectedRepositoryRevision: string;
  readonly headRevision?: string;
  readonly maximumBytes?: number;
}

interface RemoteGitReviewFileInput {
  readonly path: string;
  readonly source: "unstaged" | "staged" | "commit" | "branch";
  readonly expectedRepositoryRevision: string;
  readonly sourceRevision?: string;
  readonly expectedMergeBaseRevision?: string;
  readonly maximumBytes?: number;
}

interface RemoteGitImageInput {
  readonly path: string;
  readonly oldPath?: string;
  readonly source: "unstaged" | "staged" | "commit" | "branch";
  readonly expectedRepositoryRevision: string;
  readonly sourceRevision?: string;
  readonly expectedMergeBaseRevision?: string;
}

interface RemoteGitPushInput {
  readonly remote: string;
  readonly remoteRef: string;
  readonly expectedRepositoryRevision: string;
  readonly expectedHeadRevision: string;
  readonly confirmForceWithLease?: boolean;
  readonly expectedRemoteOid?: string;
}

function validateRemoteGitRevision(value: string, label: string): string {
  const trimmed = value.trim();
  if (
    trimmed === "" ||
    trimmed.length > 256 ||
    trimmed.startsWith("-") ||
    /[\0-\x1f\x7f\s~^:?*[\]\\]/u.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("@{")
  ) {
    throw new WorkspaceGitReviewError(`Remote Git ${label} revision is invalid.`, "invalid");
  }
  return trimmed;
}

function canonicalRelative(value: string, allowEmpty = false, pathStyle: "posix" | "win32" = "posix"): string {
  const normalized = value.replace(/^(?:\.\/)+/u, "");
  if (allowEmpty && (normalized === "" || normalized === ".")) return "";
  if (
    normalized === "" || normalized === "." || normalized.startsWith("/") || (pathStyle === "win32" && normalized.includes("\\")) ||
    /[\0-\x1f\x7f]/u.test(normalized) ||
    normalized.split("/").some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git")
  ) throw new Error("Remote workspace path is invalid.");
  return normalized;
}

function literalGitPathspec(value: string, pathStyle: "posix" | "win32" = "posix"): string {
  const relativePath = canonicalRelative(value, false, pathStyle);
  if (relativePath === "") throw new WorkspaceGitReviewError("Remote Git file paths must be non-empty.", "invalid");
  return `:(top,literal)${relativePath}`;
}

async function assertPinnedReviewHead(registration: WorkspaceRegistration, transports: RemoteTransports, oid: string): Promise<void> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid)) throw new WorkspaceGitReviewError("Remote HEAD is not a full commit ID.", "unsupported");
  await requireRemoteGitRoot(registration, transports);
  // Verify the exact pseudoref, not a tag or branch with the same spelling.
  const head = await gitOptional(transports.processes, registration.root, ["show-ref", "--hash", "--verify", "HEAD"]);
  transports.assertCurrent();
  if (head !== oid) throw new WorkspaceGitReviewError("Remote HEAD changed during Review.", "stale");
}

async function requireRemoteGitRoot(registration: WorkspaceRegistration, transports: RemoteTransports, allowMissing = false, signal?: AbortSignal): Promise<boolean> {
  const probe = await runRemote(transports.processes, "git", ["rev-parse", "--show-toplevel"], registration.root, 20_000, 1024 * 1024, undefined, new Set([0, 128]), signal);
  transports.assertCurrent();
  if (probe.exitCode !== 0) {
    if (allowMissing) return false;
    throw new WorkspaceGitReviewError("Remote workspace is not a Git repository.", "unsupported");
  }
  const paths = pathApi(registration), reported = paths.normalize(probe.stdout.replace(/\r?\n$/u, ""));
  if (!paths.isAbsolute(reported) || await transports.files.realpath(reported) !== registration.root) {
    throw new WorkspaceGitReviewError("Detected remote Git repository extends outside the workspace boundary.", "unsupported");
  }
  transports.assertCurrent();
  return true;
}

function remoteWorkspacePath(registration: WorkspaceRegistration, relativePath: string, allowRoot: boolean): string {
  const root = registration.root;
  const pathStyle = registrationPathStyle(registration);
  const paths = pathApi(registration);
  const relative = canonicalRelative(relativePath, allowRoot, pathStyle);
  if (!allowRoot && relative === "") throw new WorkspaceEntryMutationError("The remote workspace root cannot be mutated as an entry.", "unsafe");
  const value = relative === "" ? root : paths.join(root, ...relative.split("/"));
  const fromRoot = paths.relative(root, value);
  if (fromRoot === ".." || fromRoot.startsWith(`..${paths.sep}`) || paths.isAbsolute(fromRoot)) {
    throw new Error("Remote workspace path escapes its root.");
  }
  return value;
}

function registrationPathStyle(registration: WorkspaceRegistration): "posix" | "win32" {
  const root = registration.remote?.binding.workspaceRoot ?? registration.root;
  return /^[A-Za-z]:[\\/]/u.test(root) || root.startsWith("\\\\") ? "win32" : "posix";
}

function pathApi(registration: WorkspaceRegistration): PlatformPath {
  return registrationPathStyle(registration) === "win32" ? win32 : posix;
}

function safeEntryName(value: string, pathStyle: "posix" | "win32"): boolean {
  return value !== "" && value !== "." && value !== ".." && !/[\/\0-\x1f\x7f]/u.test(value)
    && (pathStyle !== "win32" || !value.includes("\\"));
}

function hasFileVersion(info: RemoteFileStat): info is RemoteFileStat & { readonly version: string } {
  return typeof info.version === "string" && /^[a-f0-9]{64}$/u.test(info.version);
}

function remoteRevision(info: RemoteFileStat): string {
  return info.version === undefined ? `remote-meta:${info.kind}:${info.mode}:${info.size}:${info.modifiedAt}`
    : `remote-version:${info.version}:${info.kind}:${info.mode}:${info.size}:${info.modifiedAt}`;
}

function contentRevision(content: Uint8Array): string {
  return `sha256:${fileHash(content)}:${content.byteLength}`;
}

function remoteEntry(relativePath: string, info: RemoteFileStat, revision = remoteRevision(info)): WorkspaceEntryRecord {
  return {
    path: relativePath,
    name: relativePath.split("/").at(-1) ?? relativePath,
    kind: info.kind === "directory" ? "directory" : "file",
    size: info.kind === "directory" ? 0 : info.size,
    modifiedAt: info.modifiedAt,
    revision,
    generated: /(^|\/)(dist|build|coverage|generated|\.next|\.vite)(\/|$)/iu.test(relativePath)
  };
}

function compareRemoteEntries(left: RemoteDirectoryEntry, right: RemoteDirectoryEntry, documentTree: boolean): number {
  return Number(right.kind === "directory") - Number(left.kind === "directory")
    || (documentTree ? compareDocumentTreeNames(left.name, right.name) : left.name.localeCompare(right.name));
}

async function expectMissing(files: RemoteFileTransportPort, path: string): Promise<void> {
  try {
    await files.stat(path);
  } catch {
    return;
  }
  throw new WorkspaceEntryMutationError("Remote destination already exists.", "conflict");
}

async function assertRemoteMutationPath(registration: WorkspaceRegistration, files: RemoteFileTransportPort, path: string, existing: boolean): Promise<void> {
  const parent = pathApi(registration).dirname(path);
  if (await files.realpath(registration.root) !== registration.root || await files.realpath(parent) !== parent
    || (await files.stat(parent)).kind !== "directory") {
    throw new WorkspaceEntryMutationError("Remote paths must stay inside the canonical workspace without symbolic links.", "unsafe");
  }
  if (existing) {
    const info = await files.stat(path);
    if (await files.realpath(path) !== path || (info.kind !== "file" && info.kind !== "directory")) {
      throw new WorkspaceEntryMutationError("Remote mutations require a regular file or directory without symbolic links.", "unsafe");
    }
  }
}

function assertSeparateRemoteDestination(registration: WorkspaceRegistration, source: string, destination: string): void {
  const paths = pathApi(registration), relative = paths.relative(source, destination);
  if (relative === "" || relative !== ".." && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative)) {
    throw new WorkspaceEntryMutationError("A remote entry cannot be moved or copied into itself.", "unsafe");
  }
}

function assertRemoteRevision(info: RemoteFileStat, expected: string): void {
  if (remoteRevision(info) !== expected) throw new WorkspaceEntryMutationError("Remote entry changed; refresh and retry.", "stale");
}

async function copyRemoteTree(
  registration: WorkspaceRegistration,
  files: RemoteFileTransportPort,
  source: string,
  destination: string,
  budget: { entries: number; bytes: number; effectStarted: boolean }
): Promise<void> {
  const paths = pathApi(registration);
  await assertRemoteMutationPath(registration, files, source, true);
  await assertRemoteMutationPath(registration, files, destination, false);
  const info = await files.stat(source);
  if (++budget.entries > MAXIMUM_TREE_ENTRIES) throw new WorkspaceEntryMutationError("Remote copy is too large.", "too_large");
  if (info.kind === "symbolic_link" || info.kind === "other") throw new WorkspaceEntryMutationError("Remote symbolic links cannot be copied.", "unsupported");
  if (info.kind === "file") {
    budget.bytes += info.size;
    if (budget.bytes > MAXIMUM_COPY_BYTES) throw new WorkspaceEntryMutationError("Remote copy is too large.", "too_large");
    const content = await files.read({ path: source, maximumBytes: Math.max(info.size, 1) });
    await assertRemoteMutationPath(registration, files, source, true);
    if (remoteRevision(await files.stat(source)) !== remoteRevision(info)) throw new WorkspaceEntryMutationError("Remote source changed while it was copied.", "stale");
    await assertRemoteMutationPath(registration, files, destination, false);
    budget.effectStarted = true;
    await files.write({ path: destination, content, mode: info.mode & 0o777, createOnly: true });
    return;
  }
  budget.effectStarted = true;
  await files.mkdir(destination, { recursive: false, mode: info.mode & 0o777 });
  for (const entry of await files.list(source)) {
    if (!safeEntryName(entry.name, registrationPathStyle(registration))) throw new WorkspaceEntryMutationError("Remote entry name is unsafe.", "unsafe");
    await copyRemoteTree(registration, files, paths.join(source, entry.name), paths.join(destination, entry.name), budget);
  }
}

interface RemoteProcessResult {
  readonly stdout: string;
  readonly stdoutBytes: Buffer;
  readonly stderr: string;
  readonly exitCode: number;
}

function remoteReviewGit(registration: WorkspaceRegistration, transports: RemoteTransports): ReviewGitRunner {
  return async (args, timeoutMs, maximumBytes, accepted) => {
    const writesConfig = args[0] === "config" && args[1] === "--local" && args[2] !== "--get";
    if (args[0] === "push" || args[0] === "fetch" || writesConfig) await requireRemoteGitRoot(registration, transports);
    return runRemote(transports.processes, "git", args, registration.root, timeoutMs, maximumBytes, undefined, accepted);
  };
}

async function readReviewRemoteDestinations(git: ReviewGitRunner, remote: string, push: boolean): Promise<readonly string[]> {
  const result = await git(["remote", "get-url", ...(push ? ["--push"] : []), "--all", remote], 20_000, 2 * 1024 * 1024);
  const destinations = result.stdout.split(/\r?\n/u).map(value => value.trim()).filter(Boolean);
  if (destinations.length === 0) throw new WorkspaceGitReviewError("The selected remote has no destination.", "invalid");
  if (destinations.some(gitRemoteUrlContainsCredentials)) {
    throw new WorkspaceGitReviewError("Credential-bearing remote URLs are not supported by Review push.", "unsupported");
  }
  return destinations;
}

async function runRemote(
  processes: RemoteProcessTransportPort,
  executable: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  maximumBytes: number,
  input?: string,
  accepted = new Set([0]),
  externalSignal?: AbortSignal
): Promise<RemoteProcessResult> {
  const controller = new AbortController();
  const signal = externalSignal === undefined ? controller.signal : AbortSignal.any([controller.signal, externalSignal]);
  signal.throwIfAborted();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const gitArgs = executable === "git" ? workspaceGitArguments(args) : args;
  let process: RemoteProcessHandle;
  try {
    process = await processes.open({ executable, args: gitArgs, cwd, signal,
      ...(executable !== "git" ? {} : { env: { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_EXTERNAL_DIFF: "", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" } }) });
  } catch (error) { clearTimeout(timer); throw error; }
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let bytes = 0;
  return new Promise((resolve, reject) => {
    let settled = false;
    let exited = process.exitCode !== null || process.signalCode !== null;
    let exitCode = process.signalCode === null ? process.exitCode : null;
    let stdoutEnded = process.stdout.readableEnded;
    let stderrEnded = process.stderr.readableEnded;
    const cleanup = (): void => { clearTimeout(timer); signal.removeEventListener("abort", abort); };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true; cleanup();
      try { process.kill("SIGKILL"); } catch { /* The captured process may have already exited. */ }
      reject(error);
    };
    const abort = (): void => fail(signal.reason ?? new DOMException("Remote process cancelled.", "AbortError"));
    const collect = (target: Buffer[]) => (chunk: Buffer | string): void => {
      if (settled) return;
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += value.byteLength;
      if (bytes > maximumBytes) {
        fail(new Error("Remote process output exceeded its limit."));
        return;
      }
      target.push(value);
    };
    process.stdout.on("data", collect(stdout));
    process.stderr.on("data", collect(stderr));
    process.stdout.on("error", fail); process.stderr.on("error", fail);
    process.stdin.on("error", error => { if (input !== undefined) fail(error); });
    process.once("error", fail);
    signal.addEventListener("abort", abort, { once: true });
    const complete = () => {
      if (settled || !exited || !stdoutEnded || !stderrEnded) return;
      settled = true; cleanup();
      const stdoutBytes = Buffer.concat(stdout);
      const result = {
        stdout: stdoutBytes.toString("utf8"),
        stdoutBytes,
        stderr: Buffer.concat(stderr).toString("utf8"),
        exitCode: exitCode ?? -1
      };
      if (!accepted.has(result.exitCode)) reject(new Error("Remote process failed safely."));
      else resolve(result);
    };
    process.stdout.once("end", () => { stdoutEnded = true; complete(); });
    process.stderr.once("end", () => { stderrEnded = true; complete(); });
    process.once("exit", (code, exitSignal) => { exited = true; exitCode = exitSignal === null ? code : null; complete(); });
    if (signal.aborted) abort();
    else {
      if (!exited) {
        if (input === undefined) process.stdin.end();
        else process.stdin.end(input, "utf8");
      } else if (input !== undefined) fail(new Error("The remote process exited before receiving its input."));
      complete();
    }
  });
}

function parseRipgrepJson(output: string, pathStyle: "posix" | "win32"): WorkspaceSearchResult[] {
  const matches: WorkspaceSearchResult[] = [];
  for (const line of output.split("\n")) {
    if (line === "") continue;
    let record: any;
    try { record = JSON.parse(line); } catch { throw new WorkspaceSearchError("Remote search returned malformed output.", "search_failed"); }
    if (record?.type !== "match") continue;
    const rawPath = String(record.data?.path?.text ?? "");
    const path = canonicalRelative(pathStyle === "win32" ? rawPath.replaceAll("\\", "/") : rawPath, false, pathStyle);
    const lineNumber = Number(record.data?.line_number), absoluteOffset = Number(record.data?.absolute_offset);
    const text = String(record.data?.lines?.text ?? "").replace(/\r?\n$/u, "");
    if (!Number.isSafeInteger(lineNumber) || lineNumber < 1 || !Number.isSafeInteger(absoluteOffset) || absoluteOffset < 0) {
      throw new WorkspaceSearchError("Remote search returned an invalid line or byte range.", "search_failed");
    }
    const boundaries = new Map<number, number>([[0, 0]]);
    let byteOffset = 0, utf16Offset = 0;
    for (const character of text) {
      byteOffset += Buffer.byteLength(character, "utf8"); utf16Offset += character.length; boundaries.set(byteOffset, utf16Offset);
    }
    const submatches: WorkspaceSearchResult["submatches"][number][] = [];
    for (const submatch of record.data?.submatches ?? []) {
      const start = Number(submatch.start), end = Number(submatch.end);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || !boundaries.has(start) || !boundaries.has(end)
        || !Number.isSafeInteger(absoluteOffset + end)) throw new WorkspaceSearchError("Remote search returned an invalid UTF-8 submatch.", "search_failed");
      submatches.push({ startByte: start, endByte: end });
    }
    const first = submatches[0];
    if (first === undefined) continue;
    matches.push({ path, line: lineNumber, column: boundaries.get(first.startByte)! + 1, endColumn: boundaries.get(first.endByte)! + 1,
      startByte: absoluteOffset + first.startByte, endByte: absoluteOffset + first.endByte, preview: text, submatches,
      revision: hashText(`${path}\0${lineNumber}\0${text}`) });
  }
  return matches.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
    || left.startByte - right.startByte || left.endByte - right.endByte);
}

function parseGitStatus(value: string, pathStyle: "posix" | "win32" = "posix"): GitState["changes"][number] | undefined {
  if (value.length < 4) return undefined;
  const index = value[0] ?? " ";
  const worktree = value[1] ?? " ";
  const path = value.slice(3);
  if (path === "" || path.includes("\0")) return undefined;
  const unmerged = isUnmergedGitStatus(value.slice(0, 2));
  return { path: canonicalRelative(path, false, pathStyle), index: unmerged ? "U" : index, worktree: unmerged ? "U" : worktree };
}

async function repositoryRevision(registration: WorkspaceRegistration, transports: RemoteTransports): Promise<string> {
  const { files, processes, assertCurrent } = transports, cwd = registration.root;
  const [status, index, workingTree, untracked] = await Promise.all([
    runRemote(processes, "git", ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"], cwd, 20_000, MAXIMUM_PROCESS_OUTPUT),
    runRemote(processes, "git", ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--binary", "--full-index", "--no-color"], cwd, 30_000, MAXIMUM_PROCESS_OUTPUT),
    runRemote(processes, "git", ["diff", "--no-ext-diff", "--no-textconv", "--binary", "--full-index", "--no-color"], cwd, 30_000, MAXIMUM_PROCESS_OUTPUT),
    runRemote(processes, "git", ["ls-files", "--others", "--exclude-standard", "-z"], cwd, 20_000, MAXIMUM_PROCESS_OUTPUT)
  ]);
  const signal = AbortSignal.timeout(30_000);
  const identity = createHash("sha256");
  const pathStyle = registrationPathStyle(registration);
  const paths = untracked.stdout.split("\0").filter((item) => item !== "" && !item.endsWith("/")).map(path => canonicalRelative(path, false, pathStyle));
  const batchSize = 8;
  for (let offset = 0; offset < paths.length; offset += batchSize) {
    signal.throwIfAborted(); assertCurrent();
    const entries = await Promise.all(paths.slice(offset, offset + batchSize).map(async path => {
      const absolute = remoteWorkspacePath(registration, path, false);
      const info = await files.stat(absolute, signal);
      const regular = info.kind === "file" && await files.realpath(absolute, signal) === absolute;
      return { path, absolute, version: remoteRevision(info), regular };
    }));
    signal.throwIfAborted(); assertCurrent();
    const regular = entries.filter(entry => entry.regular);
    if (regular.length > 0) {
      const hashed = await runRemote(processes, "git", ["hash-object", "--no-filters", "--", ...regular.map(entry => entry.path)],
        cwd, 30_000, 1024, undefined, new Set([0]), signal);
      const objects = hashed.stdout.trim().split(/\r?\n/u);
      if (objects.length !== regular.length || objects.some(oid => !immutableRevision(oid))) {
        throw new WorkspaceGitReviewError("Remote untracked file identities could not be verified.", "stale");
      }
      const current = await Promise.all(regular.map(entry => files.stat(entry.absolute, signal)));
      if (current.some((info, index) => remoteRevision(info) !== regular[index]!.version)) {
        throw new WorkspaceGitReviewError("An untracked file changed while Remote Review was read.", "stale");
      }
      identity.update(JSON.stringify(objects));
    }
    identity.update(JSON.stringify(entries.map(({ path, version, regular }) => [path, version, regular])));
  }
  assertCurrent();
  return hashText(JSON.stringify([status.stdout, index.stdout, workingTree.stdout, untracked.stdout, identity.digest("hex")]));
}

async function gitOptional(processes: RemoteProcessTransportPort, cwd: string, args: readonly string[], signal?: AbortSignal): Promise<string | undefined> {
  try {
    const value = (await runRemote(processes, "git", args, cwd, 20_000, 1024 * 1024, undefined, undefined, signal)).stdout.trim();
    return value === "" ? undefined : value;
  } catch { return undefined; }
}

async function gitOperationInProgress(
  processes: RemoteProcessTransportPort,
  files: RemoteFileTransportPort,
  paths: PlatformPath,
  cwd: string
): Promise<boolean> {
  const gitDirValue = await gitOptional(processes, cwd, ["rev-parse", "--absolute-git-dir"]);
  const gitDir = gitDirValue === undefined
    ? undefined
    : paths.isAbsolute(gitDirValue) ? paths.normalize(gitDirValue) : paths.resolve(cwd, gitDirValue);
  if (gitDir === undefined) return false;
  for (const marker of ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD"] as const) {
    try {
      await files.stat(paths.join(gitDir, marker));
      return true;
    } catch {
      // Missing markers are the ordinary idle state. The enclosing Git probe
      // remains authoritative and avoids host-shell quoting entirely.
    }
  }
  return false;
}

function immutableRevision(value: string): boolean { return /^[0-9a-f]{40,64}$/iu.test(value); }
function hashText(value: string): string { return `sha256:${createHash("sha256").update(value).digest("hex")}`; }
function pathModuleJoin(...values: string[]): string { return path.join(...values); }
function isAborted(signal: AbortSignal | undefined): boolean { return signal?.aborted === true; }

function mutableGitSource(source: WorkspaceGitHunkMutation["source"]): "unstaged" | "staged" {
  if (source === "index" || source === "staged") return "staged";
  if (source === "workingTree" || source === "unstaged") return "unstaged";
  throw new WorkspaceGitReviewError("Only staged or unstaged remote diffs can be changed.", "invalid");
}
