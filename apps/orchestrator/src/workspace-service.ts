import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import type { Stats } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { WORKSPACE_PDF_PREVIEW_MAXIMUM_BYTES, reviewImageRasterMimeByExtension, workspaceEntryAbsentRevision, workspaceFileMetadataRevision as metadataFileRevision } from "@joko/contracts";
import { JokoError, type RemoteWorkspaceBinding } from "@joko/core";
import { workspaceGitArguments, workspaceGitEnvironment } from "./workspace-git-process.js";
import { reviewLocalMerge, WorktreeServiceError, type LocalMergePreview } from "@joko/worktree";
import { discardReviewedFile } from "./workspace-review-discard.js";
import { gitTypeChangePath, readReviewPatch } from "./git-patch-paths.js";
import {
  assertReviewFileIdentity, assertReviewSelection, selectedReviewPatch, WorkspaceGitReviewError, type ReviewLineSelection
} from "./workspace-review-patch.js";
export { WorkspaceGitReviewError } from "./workspace-review-patch.js";
import { isWithin } from "@joko/core/policy";
import createIgnore from "ignore";
import { isSensitiveCredentialPath } from "./hosted-agent-credential-paths.js";
import {
  decodeWorkspaceTextPreview,
  isWorkspaceTextMediaType as isTextMediaType,
  workspaceMediaTypeForPath as inferMediaType,
  workspaceRasterMediaTypes
} from "./workspace-file-media.js";

import {
  InMemoryWorkspaceChangeJournal,
  NodeWorkspaceWatcherProvider,
  WorkspaceChangeStream,
  type WorkspaceChangeJournal,
  type WorkspaceFileChangeRecord,
  type WorkspaceFileChangeScope,
  type WorkspaceWatcherProvider
} from "./workspace-change-stream.js";
import {
  hasReservedGitSegment,
  isWorkspaceRipgrepMatch,
  runWorkspaceFileIndex,
  streamWorkspaceTextSearch,
  WORKSPACE_GIT_EXCLUSION,
  type WorkspaceRipgrepMatch
} from "./workspace-search.js";

export const WORKSPACE_TEXT_FILE_MAXIMUM_BYTES = 2 * 1024 * 1024;
export const WORKSPACE_RASTER_PREVIEW_MAXIMUM_BYTES = 16 * 1024 * 1024;
export { WORKSPACE_PDF_PREVIEW_MAXIMUM_BYTES };
export const WORKSPACE_MEDIA_PREVIEW_TOTAL_MAXIMUM_BYTES = 32 * 1024 * 1024;
export const WORKSPACE_GIT_IMAGE_MAXIMUM_BYTES = 4 * 1024 * 1024;
export const WORKSPACE_GIT_COMMIT_MESSAGE_MAXIMUM_BYTES = 64 * 1024;
const WORKSPACE_IGNORE_FILE_MAXIMUM_BYTES = 1024 * 1024;
const WORKSPACE_SEARCH_DEFAULT_PAGE_SIZE = 500;
const WORKSPACE_SEARCH_MAXIMUM_PAGE_SIZE = 5_000;
const WORKSPACE_SEARCH_MAXIMUM_OFFSET = 100_000;
const WORKSPACE_ENTRY_MUTATION_MAXIMUM_ENTRIES = 100_000;
const WORKSPACE_ENTRY_COPY_MAXIMUM_BYTES = 256 * 1024 * 1024;
const DOCUMENT_TREE_EXCLUDED_DIRECTORY_NAMES = new Set([".git", ".svn", ".hg"]);
const DOCUMENT_TREE_IGNORED_DIRECTORY_NAMES = new Set([
  "node_modules",
  "__pycache__",
  "vendor",
  ".venv",
  ".cache",
  ".vs",
  ".idea",
  ".vscode-test",
  "dist",
  "build",
  "out",
  ".next",
  "target",
  "bin",
  "obj",
  "library",
  "temp",
  "logs",
  "usersettings",
  "assetdepotoutput",
  "chuangxiangeditorcache"
]);
const DOCUMENT_TREE_EXCLUDED_FILE_NAMES = new Set([".ds_store", "thumbs.db"]);

export interface WorkspaceRegistration {
  readonly id: string;
  readonly root: string;
  readonly displayName: string;
  readonly trusted: boolean;
  readonly remote?: {
    readonly targetId: string;
    readonly binding: RemoteWorkspaceBinding;
  };
}

async function canonicalWorkspaceRoot(path: string): Promise<string> {
  const root = await realpath(path);
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Workspace root must be a real directory.");
  return root;
}

export interface RemoteWorkspaceDelegate {
  capturePreviewAuthority(workspaceId: string, signal?: AbortSignal): Promise<WorkspacePreviewAuthority>;
  register(input: WorkspaceRegistration): Promise<WorkspaceRegistration>;
  changeDisplayName?(previous: WorkspaceRegistration, displayName: string): WorkspaceRegistration;
  changeTrust<T>(previous: WorkspaceRegistration, trusted: boolean, commit: () => T): {
    readonly registration: WorkspaceRegistration;
    readonly result: T;
  };
  unregister(id: string): void;
  watchChanges(scope: WorkspaceFileChangeScope, signal?: AbortSignal): AsyncGenerator<WorkspaceFileChangeRecord>;
  invoke<Result>(workspaceId: string, method: string, args: readonly unknown[], request?: WorkspaceFileRequestAuthority): Promise<Result>;
  stream<Result>(workspaceId: string, method: string, args: readonly unknown[]): AsyncGenerator<Result>;
  close(): Promise<void>;
}

export interface WorkspaceEntryRecord {
  readonly path: string;
  readonly name: string;
  readonly kind: "file" | "directory";
  readonly size: number;
  readonly modifiedAt: number;
  readonly revision: string;
  readonly generated: boolean;
}

export type WorkspaceEntryListingPolicy = "default" | "document_tree" | "document_tree_show_ignored";

export interface WorkspaceEntryListingOptions {
  readonly recursive?: boolean;
  readonly maximumEntries?: number;
  readonly listingPolicy?: WorkspaceEntryListingPolicy;
}

export interface WorkspaceFilePreview {
  readonly entry: WorkspaceEntryRecord;
  /** Metadata fence observed for the stable source read, even when entry.revision is upgraded to a content digest. */
  readonly observedRevision?: string;
  readonly mediaType: string;
  readonly text?: string;
  /**
   * Complete, revision-fenced bytes for a bounded binary preview. Ordinary
   * callers still receive bytes only for the media types owned by preview UI;
   * an authority caller may opt into another complete binary with its explicit
   * maximumFileBytes bound.
   * Absolute workspace paths never cross this service boundary.
   */
  readonly bytes?: Buffer;
  readonly truncated: boolean;
}

export interface WorkspacePreviewAuthority {
  readonly identity: string;
  readonly assertCurrent: () => void;
  readonly preview: (path: string, maximumBytes?: number, maximumFileBytes?: number, signal?: AbortSignal,
    purpose?: "html-source") => Promise<WorkspaceFilePreview>;
}

export interface WorkspaceFileRequestAuthority {
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
}

export interface WorkspaceDirectoryArchiveRequest {
  readonly relativePath: string;
  readonly expectedRevision: string;
  readonly maximumBytes: number;
}

export type WorkspaceDirectoryArchiveIngest<Result> = (handle: FileHandle, options: {
  readonly directoryName: string;
  readonly expectedSize: number;
  readonly beforeFinalize: () => Promise<void>;
}) => Promise<Result>;

export type WorkspaceFilePreviewErrorCode =
  | "WORKSPACE_FILE_PREVIEW_INVALID"
  | "WORKSPACE_FILE_PREVIEW_STALE"
  | "WORKSPACE_FILE_PREVIEW_UNSUPPORTED"
  | "WORKSPACE_FILE_PREVIEW_READ_FAILED";

export class WorkspaceFilePreviewError extends Error {
  readonly code: WorkspaceFilePreviewErrorCode;

  constructor(
    message: string,
    readonly kind: "invalid" | "stale" | "unsupported" | "read_failed"
  ) {
    super(message);
    this.name = "WorkspaceFilePreviewError";
    this.code = workspaceFilePreviewErrorCode(kind);
  }
}

export interface WorkspaceSearchResult {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly endColumn: number;
  readonly startByte: number;
  readonly endByte: number;
  readonly preview: string;
  /** Every authoritative rg UTF-8 byte range, relative to the preview line. */
  readonly submatches: readonly WorkspaceSearchSubmatch[];
  /** Search-specific revision, including the original text digest for replacement. */
  readonly revision: string;
  readonly entryRevision?: WorkspaceEntryRecord;
}

export interface WorkspaceSearchSubmatch {
  readonly startByte: number;
  readonly endByte: number;
}

export interface WorkspaceSearchOptions {
  readonly glob?: string;
  readonly maximumResults?: number;
  readonly offset?: number;
  /** Defaults to false, matching the public Workspace search request. */
  readonly caseSensitive?: boolean;
  /** Defaults to false so untrusted user input is always a literal string. */
  readonly regularExpression?: boolean;
  readonly includeEntryRevisions?: boolean;
}

export interface WorkspaceSearchPage {
  readonly matches: readonly WorkspaceSearchResult[];
  readonly totalResults: number;
  readonly totalFiles: number;
  readonly truncated: boolean;
  readonly nextOffset?: number;
  /** Content-derived fence for the complete sorted result set across pages. */
  readonly revision: string;
}

export interface WorkspaceFileIndex {
  readonly paths: readonly string[];
  readonly truncated: boolean;
  /** Content-derived fence for the exact ordered index snapshot. */
  readonly revision: string;
}

export type WorkspaceSearchStreamEvent =
  | { readonly kind: "match"; readonly match: WorkspaceSearchResult }
  | {
      readonly kind: "end";
      readonly truncated: boolean;
      readonly totalResults: number;
      readonly totalFiles: number;
      /** Content-derived fence for every match emitted before this event. */
      readonly revision: string;
    }
  | {
      readonly kind: "error";
      readonly code: WorkspaceSearchErrorCode;
      readonly message: string;
    };

export class WorkspaceScanError extends Error {
  constructor(
    message: string,
    readonly kind: "scan_failed" | "limit" | "stale"
  ) {
    super(message);
    this.name = "WorkspaceScanError";
  }
}

export class WorkspaceSearchError extends Error {
  readonly code: WorkspaceSearchErrorCode;

  constructor(
    message: string,
    readonly kind: "invalid" | "search_failed" | "result_changed",
    code?: WorkspaceSearchErrorCode
  ) {
    super(message);
    this.name = "WorkspaceSearchError";
    this.code = code ?? workspaceSearchErrorCode(kind);
  }
}

export type WorkspaceSearchErrorCode =
  | "WORKSPACE_SEARCH_INVALID"
  | "WORKSPACE_SEARCH_FAILED"
  | "WORKSPACE_SEARCH_RESULT_CHANGED"
  | "RG_UNAVAILABLE";

export interface GitState {
  readonly repository: boolean;
  readonly branch?: string;
  readonly head?: string;
  readonly detachedHead: boolean;
  readonly operationInProgress: boolean;
  readonly unmerged: boolean;
  readonly dirty: boolean;
  readonly changes: readonly { path: string; index: string; worktree: string; originalPath?: string }[];
}

type WorkspaceGitWriteDisabledReason = "detached" | "unborn" | "unmerged" | "in-progress";

interface WorkspaceGitWriteState {
  readonly branch?: string;
  readonly head?: string;
  readonly detachedHead: boolean;
  readonly unborn: boolean;
  readonly unmerged: boolean;
  readonly operationInProgress: boolean;
  readonly disabledReasons: readonly WorkspaceGitWriteDisabledReason[];
}

export interface WorkspaceTextFileWriteInput {
  readonly path: string;
  readonly text: string;
  readonly expectedRevision: string;
}

export interface WorkspaceTextFileWriteResult {
  readonly entry: WorkspaceEntryRecord;
  readonly mediaType: string;
  readonly previousRevision: string;
  readonly revision: string;
}

export type WorkspaceEntryMutationErrorKind =
  | "invalid"
  | "stale"
  | "not_found"
  | "conflict"
  | "unsupported"
  | "unsafe"
  | "too_large"
  | "effect_failed";

export class WorkspaceEntryMutationError extends JokoError {
  readonly code: string;

  constructor(
    message: string,
    readonly kind: WorkspaceEntryMutationErrorKind,
    options?: { readonly stateMayHaveChanged?: boolean; readonly cause?: unknown }
  ) {
    const code = workspaceEntryMutationErrorCode(kind);
    super({
      code,
      message,
      phase: "workspace_entry_mutation",
      retryable: kind === "stale" || kind === "effect_failed",
      stateMayHaveChanged: options?.stateMayHaveChanged ?? false,
      recovery: workspaceEntryMutationRecovery(kind)
    }, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "WorkspaceEntryMutationError";
    this.code = code;
  }
}

export type WorkspaceEntryCreateKind = "file" | "directory";

export interface WorkspaceEntryMutationResult {
  readonly entry: WorkspaceEntryRecord;
}

export type WorkspaceTextFileWriteErrorCode =
  | "WORKSPACE_TEXT_FILE_INVALID"
  | "WORKSPACE_TEXT_FILE_STALE"
  | "WORKSPACE_TEXT_FILE_UNSUPPORTED"
  | "WORKSPACE_TEXT_FILE_TOO_LARGE"
  | "WORKSPACE_TEXT_FILE_WRITE_FAILED";

export class WorkspaceTextFileWriteError extends Error {
  readonly code: WorkspaceTextFileWriteErrorCode;

  constructor(
    message: string,
    readonly kind: "invalid" | "stale" | "unsupported" | "too_large" | "write_failed",
    readonly fileSystemErrorCode?: string
  ) {
    super(message);
    this.name = "WorkspaceTextFileWriteError";
    this.code = workspaceTextFileWriteErrorCode(kind);
  }
}

export interface WorkspaceGitDiff {
  readonly index: string;
  readonly workingTree: string;
  readonly comparison: string;
  readonly truncated?: boolean;
  readonly repositoryRevision: string;
  readonly baseRevision?: string;
  readonly headRevision?: string;
  readonly mergeBaseRevision?: string;
  readonly source?: WorkspaceGitReviewSource;
  readonly sourceRevision?: string;
  readonly requestedBaseRef?: string;
  readonly resolvedBaseRef?: string;
  readonly branchBaseWarning?: {
    readonly kind: "requested_base_missing";
    readonly requestedBaseRef: string;
    readonly resolvedBaseRef: string;
  };
  readonly pushTarget?: WorkspaceGitPushTarget;
}

export interface WorkspaceGitPushTarget {
  readonly remote: string;
  readonly remoteRef: string;
  readonly hasUpstream: boolean;
}

interface WorkspaceGitResolvedBranchBase {
  readonly oid: string;
  readonly ref: string;
  readonly warning?: WorkspaceGitDiff["branchBaseWarning"];
}

export type WorkspaceGitBranchBaseCandidateKind = "remote-default" | "local" | "remote" | "upstream";

export interface WorkspaceGitBranchBaseCandidate extends WorkspaceGitResolvedBranchBase {
  readonly kind: WorkspaceGitBranchBaseCandidateKind;
  readonly isLocalUpstream?: boolean;
  readonly isStaleRisk?: boolean;
  readonly remote?: string;
}

export interface WorkspaceGitReviewCommit {
  readonly oid: string;
  readonly shortOid: string;
  readonly title: string;
  readonly authorTimeSeconds: number;
}

export type WorkspaceGitReviewSourcesWarning = "unborn" | "no_base_candidates";

export interface WorkspaceGitReviewSourcesInput {
  readonly baseRef?: string;
  readonly commitLimit?: number;
}

export interface WorkspaceGitReviewSources {
  readonly workspaceId: string;
  readonly branchCandidates: readonly WorkspaceGitBranchBaseCandidate[];
  readonly branchCommits: readonly WorkspaceGitReviewCommit[];
  readonly recentCommits: readonly WorkspaceGitReviewCommit[];
  readonly resolvedBaseRef?: string;
  readonly resolvedBaseOid?: string;
  readonly headOid?: string;
  readonly mergeBaseOid?: string;
  readonly branchBaseWarning?: WorkspaceGitDiff["branchBaseWarning"];
  readonly warning?: WorkspaceGitReviewSourcesWarning;
}

export type WorkspaceGitDiffSource = "index" | "workingTree" | "comparison";
export type WorkspaceGitReviewSource = "unstaged" | "staged" | "commit" | "branch";
export type WorkspaceGitMutableSource = "unstaged" | "staged";
export type WorkspaceGitDiffAction = "stage" | "unstage" | "revert";
export type WorkspaceGitDiffTarget = "file" | "hunk" | "lines";

export interface WorkspaceGitReviewDiffInput {
  readonly source: WorkspaceGitReviewSource;
  readonly sourceRevision?: string;
  readonly expectedRepositoryRevision?: string;
  readonly expectedMergeBaseRevision?: string;
  readonly paths?: readonly string[];
  readonly ignoreWhitespace?: boolean;
}

export interface WorkspaceGitMutation {
  readonly action: WorkspaceGitDiffAction;
  readonly source: WorkspaceGitMutableSource;
  readonly target: WorkspaceGitDiffTarget;
  readonly path: string;
  readonly oldPath?: string;
  readonly hunkIndex?: number;
  readonly lines?: ReviewLineSelection;
  readonly expectedRepositoryRevision: string;
  readonly ignoreWhitespace?: boolean;
  readonly confirmRevert?: boolean;
}

export interface WorkspaceGitHunkMutation {
  readonly action: WorkspaceGitDiffAction;
  readonly source: WorkspaceGitDiffSource | WorkspaceGitMutableSource;
  readonly path: string;
  readonly oldPath?: string;
  readonly hunkIndex: number;
  readonly expectedRepositoryRevision: string;
  readonly ignoreWhitespace?: boolean;
  readonly confirmRevert?: boolean;
}

export interface WorkspaceGitImageSide {
  readonly present: boolean;
  readonly tooLarge: boolean;
  readonly path?: string;
  readonly mediaType?: string;
  readonly bytes?: Buffer;
}

export interface WorkspaceGitImagePreview {
  readonly oldImage: WorkspaceGitImageSide;
  readonly newImage: WorkspaceGitImageSide;
  readonly repositoryRevision: string;
  readonly mergeBaseRevision?: string;
}

export interface WorkspaceGitCommitResult {
  readonly previousRepositoryRevision: string;
  readonly repositoryRevision: string;
  readonly headRevision: string;
}

export type WorkspaceGitPushResult =
  | {
      readonly kind: "pushed";
      readonly repositoryRevision: string;
      readonly headRevision: string;
      readonly remote: string;
      readonly remoteRef: string;
    }
  | {
      readonly kind: "needs_force";
      readonly repositoryRevision: string;
      readonly headRevision: string;
      readonly remote: string;
      readonly remoteRef: string;
      readonly remoteOid: string;
      readonly ahead: number;
      readonly behind: number;
    };

export type ReviewGitRunner = (args: readonly string[], timeoutMs: number, maximumBytes: number, accepted?: Set<number>) => Promise<ProcessResult>;

async function readGitConfigValue(git: ReviewGitRunner, key: string): Promise<string | undefined> {
  const result = await git(["config", "--get", key], 10_000, 1024 * 1024, new Set([0, 1]));
  return result.exitCode === 0 && result.stdout.trim() !== "" ? result.stdout.trim() : undefined;
}

export async function readConfiguredGitUpstream(git: ReviewGitRunner, branch: string): Promise<{ readonly remote: string; readonly remoteRef: string } | undefined> {
  const [remote, mergeRef] = await Promise.all([
    readGitConfigValue(git, `branch.${branch}.remote`),
    readGitConfigValue(git, `branch.${branch}.merge`)
  ]);
  if (remote === undefined || mergeRef === undefined) return undefined;
  return { remote, remoteRef: mergeRef.startsWith("refs/heads/") ? mergeRef : `refs/heads/${mergeRef}` };
}

export async function recordReviewPushUpstream(git: ReviewGitRunner, branch: string, head: string, remote: string, remoteRef: string): Promise<void> {
  try {
    const current = await git(["rev-parse", "--verify", `refs/heads/${branch}`],
      10_000, 1024 * 1024, new Set([0, 1, 128]));
    if (current.exitCode !== 0 || current.stdout.trim() !== head || await readConfiguredGitUpstream(git, branch) !== undefined) return;

    // Pushing an object ID has no local branch for Git's --set-upstream.
    // The push already succeeded, so local tracking is a follow-up effect.
    const remoteKey = `branch.${branch}.remote`;
    const mergeKey = `branch.${branch}.merge`;
    const previous = await git(["config", "--local", "--get", remoteKey],
      10_000, 1024 * 1024, new Set([0, 1]));
    await git(["config", "--local", "--replace-all", remoteKey, remote], 10_000, 1024 * 1024);
    try {
      await git(["config", "--local", "--replace-all", mergeKey, remoteRef],
        10_000, 1024 * 1024);
    } catch {
      if (await readGitConfigValue(git, mergeKey) === remoteRef || await readGitConfigValue(git, remoteKey) !== remote) return;
      const restore = previous.exitCode === 0 ? ["--replace-all", remoteKey, previous.stdout.trim()] : ["--unset-all", remoteKey];
      await git(["config", "--local", ...restore], 10_000, 1024 * 1024);
      return;
    }
    const rebase = await readGitConfigValue(git, "branch.autoSetupRebase");
    if (rebase === "remote" || rebase === "always") await git(["config", "--local", "--replace-all", `branch.${branch}.rebase`, "true"], 10_000, 1024 * 1024);
  } catch { /* The confirmed remote push receipt is authoritative. */ }
}

export async function readDefaultGitPushTarget(git: ReviewGitRunner): Promise<WorkspaceGitPushTarget | undefined> {
  const branchResult = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], 10_000, 1024 * 1024, new Set([0, 1, 128]));
  const branch = branchResult.stdout.trim();
  if (branchResult.exitCode !== 0 || branch === "") return undefined;
  const [upstream, branchPushRemote, defaultRemote, remotesResult] = await Promise.all([
    readConfiguredGitUpstream(git, branch),
    readGitConfigValue(git, `branch.${branch}.pushRemote`),
    readGitConfigValue(git, "remote.pushDefault"),
    git(["remote"], 10_000, 1024 * 1024)
  ]);
  const remote = upstream?.remote ?? branchPushRemote ?? defaultRemote ?? "origin";
  const remotes = remotesResult.stdout.split(/\r?\n/u).map((value) => value.trim());
  if (remote === "." || !remotes.includes(remote)) return undefined;
  try {
    validateGitRemoteName(remote);
    const remoteRef = await validateGitRemoteRef(git, upstream?.remoteRef ?? `refs/heads/${branch}`);
    return { remote, remoteRef, hasUpstream: upstream !== undefined };
  } catch (error) {
    if (error instanceof WorkspaceGitReviewError && error.kind === "invalid") return undefined;
    throw error;
  }
}

export async function validateGitRemoteRef(git: ReviewGitRunner, value: string): Promise<string> {
  if (
    !value.startsWith("refs/heads/") ||
    value.length > 300 ||
    !isSafeGitRevision(value, false)
  ) {
    throw new WorkspaceGitReviewError("A fully qualified branch destination is required.", "invalid");
  }
  const checked = await git(["check-ref-format", value],
    10_000,
    1024 * 1024,
    new Set([0, 1, 128])
  );
  if (checked.exitCode !== 0) throw new WorkspaceGitReviewError("The push destination ref is invalid.", "invalid");
  return value;
}

export async function readRemoteReviewRefOid(git: ReviewGitRunner, remote: string, remoteRef: string): Promise<string> {
  const result = await git(["ls-remote", "--refs", remote, remoteRef],
    120_000,
    2 * 1024 * 1024,
    new Set([0, 2, 128])
  );
  if (result.exitCode !== 0) throw new WorkspaceGitReviewError("The remote branch could not be read.", "apply_failed");
  const records = result.stdout.trim().split(/\r?\n/u).filter(Boolean);
  if (records.length !== 1) throw new WorkspaceGitReviewError("The remote branch is unavailable.", "invalid");
  const [oid, ref] = records[0]!.split(/\s+/u);
  if (!isImmutableGitObjectId(oid ?? "") || ref !== remoteRef) {
    throw new WorkspaceGitReviewError("The remote branch identity is invalid.", "unsupported");
  }
  return oid!;
}

export async function readRemoteReviewAheadBehind(
  git: ReviewGitRunner,
  remote: string,
  remoteRef: string,
  headRevision: string,
  expectedRemoteOid: string,
  updateTracking = true
): Promise<{ readonly ahead: number; readonly behind: number }> {
  const present = await git(["cat-file", "-e", `${expectedRemoteOid}^{commit}`],
    10_000,
    1024 * 1024,
    new Set([0, 1, 128])
  );
  if (present.exitCode !== 0) {
    const fetchScope = updateTracking ? [] : ["--refmap=", "--no-recurse-submodules", "--no-prune", "--no-prune-tags"];
    const fetched = await git(["fetch", "--no-tags", "--quiet", ...fetchScope, remote, remoteRef],
      120_000,
      4 * 1024 * 1024,
      new Set([0, 1, 128])
    );
    if (fetched.exitCode !== 0) throw new WorkspaceGitReviewError("The remote branch could not be refreshed.", "apply_failed");
    const fetchedOid = await git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"],
      10_000,
      1024 * 1024,
      new Set([0, 128])
    );
    if (fetchedOid.stdout.trim() !== expectedRemoteOid) {
      throw new WorkspaceGitReviewError("The remote branch changed while it was being refreshed.", "lease_expired");
    }
  }
  const counts = await git(["rev-list", "--left-right", "--count", `${headRevision}...${expectedRemoteOid}`],
    20_000,
    1024 * 1024
  );
  const match = /^(\d+)\s+(\d+)$/u.exec(counts.stdout.trim());
  if (match === null) throw new WorkspaceGitReviewError("The remote branch relationship is unavailable.", "unsupported");
  const ahead = Number(match[1]);
  const behind = Number(match[2]);
  if (!Number.isSafeInteger(ahead) || !Number.isSafeInteger(behind)) {
    throw new WorkspaceGitReviewError("The remote branch relationship is invalid.", "unsupported");
  }
  return { ahead, behind };
}

export class WorkspaceService {
  readonly #workspaces = new Map<string, WorkspaceRegistration>();
  readonly #pinnedDirectoryChecks = new Map<string, () => boolean>();
  readonly #changeStream: WorkspaceChangeStream;
  readonly #ripgrepExecutable: string;
  readonly #gitExecutable: string;
  readonly #commitWorkspaceTextFile: (stagedPath: string, destinationPath: string) => Promise<void>;
  readonly #remoteDelegate: RemoteWorkspaceDelegate | undefined;
  readonly #afterWorkspacePreviewRead: ((input: {
    readonly workspaceId: string;
    readonly path: string;
  }) => Promise<void>) | undefined;
  readonly #afterWorkspaceArtifactRead: ((input: {
    readonly workspaceId: string;
    readonly path: string;
  }) => Promise<void>) | undefined;
  readonly #workspaceFileMutationTails = new Map<string, Promise<void>>();
  #gitMutationTail: Promise<void> = Promise.resolve();

  constructor(options?: {
    ripgrepExecutable?: string;
    gitExecutable?: string;
    commitWorkspaceTextFile?: (stagedPath: string, destinationPath: string) => Promise<void>;
    afterWorkspacePreviewRead?: (input: {
      readonly workspaceId: string;
      readonly path: string;
    }) => Promise<void>;
    afterWorkspaceArtifactRead?: (input: {
      readonly workspaceId: string;
      readonly path: string;
    }) => Promise<void>;
    watcherProvider?: WorkspaceWatcherProvider;
    changeJournal?: WorkspaceChangeJournal;
    now?: () => number;
    remoteDelegate?: RemoteWorkspaceDelegate;
  }) {
    this.#ripgrepExecutable = options?.ripgrepExecutable ?? "rg";
    this.#gitExecutable = options?.gitExecutable ?? "git";
    this.#commitWorkspaceTextFile = options?.commitWorkspaceTextFile ?? rename;
    this.#remoteDelegate = options?.remoteDelegate;
    this.#afterWorkspacePreviewRead = options?.afterWorkspacePreviewRead;
    this.#afterWorkspaceArtifactRead = options?.afterWorkspaceArtifactRead;
    this.#changeStream = new WorkspaceChangeStream({
      provider: options?.watcherProvider ?? new NodeWorkspaceWatcherProvider(),
      journal: options?.changeJournal ?? new InMemoryWorkspaceChangeJournal(),
      registrations: () => this.listRegistrations(),
      ...(options?.now === undefined ? {} : { now: options.now })
    });
  }

  /** Publish an untrusted, local project after the import transaction. The
   * directory worker has resolved the canonical root. Do not follow a new
   * symlink in the service process between that check and publication. */
  registerImportedProject(id: string, root: string, displayName: string): void {
    const registration = { id, root, displayName, trusted: false };
    this.#workspaces.set(id, registration);
    void this.#changeStream.workspaceRegistered(registration).catch(() => undefined);
  }

  async register(input: WorkspaceRegistration, pinnedDirectoryCurrent?: () => boolean): Promise<WorkspaceRegistration> {
    const previous = this.#workspaces.get(input.id);
    if (input.remote !== undefined) {
      if (this.#remoteDelegate === undefined) throw new Error("Remote workspace files are unavailable.");
      const registration = await this.#remoteDelegate.register(input);
      if (previous !== undefined && previous.remote === undefined) {
        await this.#changeStream.workspaceUnregistered(input.id);
      }
      this.#pinnedDirectoryChecks.delete(input.id);
      this.#workspaces.set(input.id, registration);
      return registration;
    }
    // The executing service already captured this canonical root. Retain the original path
    // during recovery so a missing directory can come back without adopting a replacement.
    const root = pinnedDirectoryCurrent ? input.root : await canonicalWorkspaceRoot(input.root);
    const registration = { ...input, root };
    if (previous?.remote !== undefined) this.#remoteDelegate?.unregister(input.id);
    if (pinnedDirectoryCurrent) this.#pinnedDirectoryChecks.set(input.id, pinnedDirectoryCurrent);
    else this.#pinnedDirectoryChecks.delete(input.id);
    this.#workspaces.set(input.id, registration);
    if (pinnedDirectoryCurrent?.() !== false) await this.#changeStream.workspaceRegistered(registration);
    return registration;
  }

  changeLocalDisplayName(workspaceId: string, root: string, displayName: string): void {
    const previous = this.#workspaces.get(workspaceId);
    if (!previous || previous.remote || previous.root !== root || previous.displayName === displayName) return;
    this.#workspaces.set(workspaceId, { ...previous, displayName });
  }

  changeRemoteDisplayName(workspaceId: string, displayName: string): void {
    const previous = this.requireWorkspace(workspaceId);
    if (previous.remote?.binding.kind !== "ssh" || this.#remoteDelegate?.changeDisplayName === undefined) {
      throw new WorkspaceEntryMutationError("The remote workspace display name cannot be updated.", "stale");
    }
    const registration = this.#remoteDelegate.changeDisplayName(previous, displayName);
    this.#workspaces.set(workspaceId, registration);
  }

  async prepareTrustChange(previous: WorkspaceRegistration, trusted: boolean): Promise<<T>(commit: () => T) => T> {
    if (previous.remote === undefined && await canonicalWorkspaceRoot(previous.root) !== previous.root) {
      throw new WorkspaceEntryMutationError("The registered workspace root changed.", "stale");
    }
    return <T>(commit: () => T): T => {
      if (this.#workspaces.get(previous.id) !== previous) {
        throw new WorkspaceEntryMutationError("The registered workspace changed.", "stale");
      }
      if (previous.remote !== undefined) {
        if (this.#remoteDelegate === undefined) throw new Error("Remote workspace files are unavailable.");
        const { registration, result } = this.#remoteDelegate.changeTrust(previous, trusted, commit);
        this.#workspaces.set(previous.id, registration);
        return result;
      }
      // A failed durable commit must never publish a grant to workspace tools.
      const result = commit();
      const registration = { ...previous, trusted };
      this.#workspaces.set(previous.id, registration);
      void this.#changeStream.workspaceRegistered(registration).catch(() => undefined);
      return result;
    };
  }

  unregister(id: string): void {
    this.#pinnedDirectoryChecks.delete(id);
    const workspace = this.#workspaces.get(id);
    if (!this.#workspaces.delete(id)) return;
    if (workspace?.remote !== undefined) {
      this.#remoteDelegate?.unregister(id);
      return;
    }
    void this.#changeStream.workspaceUnregistered(id);
  }

  listRegistrations(): readonly WorkspaceRegistration[] {
    return [...this.#workspaces.values()].filter(workspace => this.#pinnedDirectoryChecks.get(workspace.id)?.() !== false);
  }

  watchChanges(scope: WorkspaceFileChangeScope, signal?: AbortSignal): AsyncGenerator<WorkspaceFileChangeRecord> {
    if (scope.kind === "workspace" && this.#workspaces.get(scope.workspaceId)?.remote !== undefined) {
      if (this.#remoteDelegate === undefined) throw new Error("Remote workspace files are unavailable.");
      return this.#remoteDelegate.watchChanges(scope, signal);
    }
    return this.#changeStream.watch(scope, signal);
  }

  async close(): Promise<void> {
    await Promise.all([this.#changeStream.close(), this.#remoteDelegate?.close()]);
  }

  async list(workspaceId: string, directory = "", options?: WorkspaceEntryListingOptions,
    request?: WorkspaceFileRequestAuthority): Promise<readonly WorkspaceEntryRecord[]> {
    request?.assertCurrent();
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "list", [directory, options], request);
    }
    const workspace = this.requireWorkspace(workspaceId);
    await assertSafeWorkspaceListingDirectory(workspace, directory);
    const root = await this.resolveSafe(workspace, directory, true);
    const maximum = normalizeWorkspaceListMaximum(options?.maximumEntries);
    const listingPolicy = options?.listingPolicy ?? "default";
    const documentTree = listingPolicy !== "default";
    const showIgnored = listingPolicy === "document_tree_show_ignored";
    if (documentTree && directory.split("/").some((part) => documentTreeEntryExcluded(part, true, showIgnored))) return [];
    const output: WorkspaceEntryRecord[] = [];
    try {
      const ignoreStrategy = listingPolicy === "default"
        ? await createWorkspaceIgnoreStrategy(workspace, this.#gitExecutable)
        : undefined;
      const visit = async (
        absoluteDirectory: string,
        inheritedScopes: readonly WorkspaceIgnoreScope[]
      ): Promise<void> => {
        const relativeDirectory = canonicalListedWorkspacePath(workspace.root, absoluteDirectory, true);
        const scopes = ignoreStrategy?.kind === "fallback"
          ? await appendWorkspaceIgnoreScope(absoluteDirectory, relativeDirectory, inheritedScopes)
          : inheritedScopes;
        const children = await readdir(absoluteDirectory, { withFileTypes: true });
        children.sort((left, right) => Number(right.isDirectory()) - Number(left.isDirectory()) || (
          documentTree
            ? compareDocumentTreeNames(left.name, right.name)
            : compareWorkspaceNames(left.name, right.name)
        ));

        const candidates: WorkspaceListCandidate[] = [];
        for (const child of children) {
          if (child.name.toLocaleLowerCase("en-US") === ".git") continue;
          const absolute = resolve(absoluteDirectory, child.name);
          const info = await lstat(absolute);
          if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) continue;
          if (documentTree && documentTreeEntryExcluded(child.name, info.isDirectory(), showIgnored)) continue;
          const relativePath = canonicalListedWorkspacePath(workspace.root, absolute, false);
          candidates.push({ absolute, relativePath, name: child.name, info });
        }

        const ignored = ignoreStrategy?.kind === "git"
          ? await gitIgnoredWorkspacePaths(ignoreStrategy, candidates.map((candidate) => candidate.relativePath))
          : undefined;
        for (const candidate of candidates) {
          const directoryCandidate = candidate.info.isDirectory();
          const excluded = ignoreStrategy?.kind === "git"
            ? ignored?.has(candidate.relativePath) === true
            : ignoreStrategy?.kind === "fallback"
              ? fallbackWorkspacePathIgnored(candidate.relativePath, directoryCandidate, scopes)
              : false;
          if (excluded) continue;
          if (output.length >= maximum) {
            throw new WorkspaceScanError(`Workspace listing exceeded its ${maximum} entry limit.`, "limit");
          }
          output.push({
            path: candidate.relativePath,
            name: candidate.name,
            kind: directoryCandidate ? "directory" : "file",
            size: candidate.info.size,
            modifiedAt: candidate.info.mtimeMs,
            revision: metadataFileRevision(candidate.info),
            generated: isGeneratedPath(candidate.relativePath)
          });
          if (directoryCandidate && options?.recursive === true) await visit(candidate.absolute, scopes);
        }
      };
      await visit(root, []);
      if (request !== undefined && this.requireWorkspace(workspaceId) !== workspace) {
        throw new WorkspaceScanError("The workspace changed while listing files.", "stale");
      }
      return output;
    } catch (error) {
      if (error instanceof WorkspaceScanError) throw error;
      throw new WorkspaceScanError(`Workspace scan failed at ${directory === "" ? "." : directory}: ${errorMessage(error)}`, "scan_failed");
    }
  }

  async capturePreviewAuthority(workspaceId: string, signal?: AbortSignal): Promise<WorkspacePreviewAuthority> {
    signal?.throwIfAborted();
    const registration = this.requireWorkspace(workspaceId);
    const assertRegistration = (): void => {
      if (this.#workspaces.get(workspaceId) !== registration) throw new WorkspaceFilePreviewError("The workspace read authority changed. Open the source again.", "stale");
    };
    const remote = registration.remote === undefined ? undefined : await this.#remoteDelegate!.capturePreviewAuthority(workspaceId, signal);
    signal?.throwIfAborted();
    const assertCurrent = (): void => { signal?.throwIfAborted(); assertRegistration(); remote?.assertCurrent(); };
    assertCurrent();
    const identity = createHash("sha256").update(JSON.stringify([workspacePreviewRegistrationIdentity(registration), remote?.identity ?? null])).digest("hex");
    return { identity, assertCurrent, preview: async (path, maximumBytes = WORKSPACE_TEXT_FILE_MAXIMUM_BYTES, maximumFileBytes, readSignal, purpose) => {
      const currentSignal = signal === undefined ? readSignal : readSignal === undefined ? signal : AbortSignal.any([signal, readSignal]);
      assertCurrent(); currentSignal?.throwIfAborted();
      const result = remote === undefined ? await this.preview(workspaceId, path, maximumBytes, maximumFileBytes)
        : await remote.preview(path, maximumBytes, maximumFileBytes, currentSignal, purpose);
      assertCurrent(); currentSignal?.throwIfAborted();
      return result;
    } };
  }

  async resolveLocalPdfSource(workspaceId: string, path: string, expectedRevision: string, request: WorkspaceFileRequestAuthority):
  Promise<{ readonly absolutePath: string; readonly metadataRevision: string }> {
    request.assertCurrent();
    const workspace = this.requireWorkspace(workspaceId);
    if (workspace.remote !== undefined || !workspace.trusted || inferMediaType(path) !== "application/pdf") {
      throw new WorkspaceFilePreviewError("The original file must be a PDF in a trusted local project.", "unsupported");
    }
    const preview = await this.preview(workspaceId, path, WORKSPACE_PDF_PREVIEW_MAXIMUM_BYTES, WORKSPACE_PDF_PREVIEW_MAXIMUM_BYTES, request);
    if (preview.observedRevision === undefined || preview.entry.revision !== expectedRevision) {
      throw new WorkspaceFilePreviewError("Workspace file revision changed before opening the original.", "stale");
    }
    if (preview.bytes?.toString("latin1", 0, 5) !== "%PDF-") {
      throw new WorkspaceFilePreviewError("The original is not an available complete PDF preview.", "unsupported");
    }
    const original = await this.#resolveWorkspacePreviewFile(workspace, path);
    const metadataRevision = metadataFileRevision(original.info);
    request.assertCurrent();
    if (this.requireWorkspace(workspaceId) !== workspace || metadataRevision !== preview.observedRevision) {
      throw new WorkspaceFilePreviewError("Workspace file changed before opening the original.", "stale");
    }
    return { absolutePath: original.absolute, metadataRevision };
  }

  async resolveLocalSystemPreviewSource(workspaceId: string, path: string, expectedRevision: string, request: WorkspaceFileRequestAuthority):
  Promise<{ readonly absolutePath: string; readonly metadataRevision: string }> {
    request.assertCurrent();
    const workspace = this.requireWorkspace(workspaceId);
    if (workspace.remote !== undefined || !workspace.trusted) {
      throw new WorkspaceFilePreviewError("System preview requires a trusted local project.", "unsupported");
    }
    const file = await this.#resolveWorkspacePreviewFile(workspace, path);
    request.assertCurrent();
    if (isSensitiveCredentialPath(file.absolute)) {
      throw new WorkspaceFilePreviewError("System preview is unavailable for protected files.", "unsupported");
    }
    const metadataRevision = metadataFileRevision(file.info);
    if (this.requireWorkspace(workspaceId) !== workspace || expectedRevision !== metadataRevision) {
      throw new WorkspaceFilePreviewError("Workspace file changed before opening system preview.", "stale");
    }
    return { absolutePath: file.absolute, metadataRevision };
  }

  /** The calling task supplies the current trusted checkout and owns the read authority. */
  async readToolWorkspaceFile(scope: { readonly id: string; readonly root: string }, path: string, maximumBytes: number,
    request: WorkspaceFileRequestAuthority): Promise<Buffer> {
    request.assertCurrent();
    const root = await canonicalWorkspaceRoot(scope.root);
    const workspace = { id: scope.id, root, displayName: scope.id, trusted: true };
    const file = await this.#resolveWorkspacePreviewFile(workspace, path);
    if (file.info.size < 1 || file.info.size > maximumBytes) {
      throw new WorkspaceFilePreviewError("The image exceeds the workspace attachment budget.", "unsupported");
    }
    const snapshot = await this.#readWorkspacePreviewSnapshot(workspace, file, file.info.size, request);
    if (await canonicalWorkspaceRoot(scope.root) !== root) {
      throw new WorkspaceFilePreviewError("The workspace changed during attachment preparation.", "stale");
    }
    request.assertCurrent();
    return snapshot.bytes;
  }

  async preview(workspaceId: string, path: string, maximumBytes = 2 * 1024 * 1024, maximumFileBytes?: number,
    request?: WorkspaceFileRequestAuthority): Promise<WorkspaceFilePreview> {
    request?.assertCurrent();
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "preview", maximumFileBytes === undefined ? [path, maximumBytes] : [path, maximumBytes, maximumFileBytes], request);
    }
    const workspace = this.requireWorkspace(workspaceId);
    const resolved = await this.#resolveWorkspacePreviewFile(workspace, path);
    request?.assertCurrent();
    const observedRevision = metadataFileRevision(resolved.info);
    if (maximumFileBytes !== undefined && (!Number.isSafeInteger(maximumFileBytes) || maximumFileBytes < 1 || resolved.info.size > maximumFileBytes)) {
      throw new WorkspaceFilePreviewError("The file exceeds the complete preview budget.", "unsupported");
    }
    const mediaType = inferMediaType(resolved.path);
    const mediaLimit = workspaceMediaPreviewLimit(resolved.path);
    const completeBinaryLimit = maximumFileBytes !== undefined && !isTextMediaType(mediaType)
      ? maximumFileBytes
      : undefined;
    const binaryReadLimit = mediaLimit === undefined
      ? completeBinaryLimit
      : completeBinaryLimit === undefined
        ? mediaLimit
        : Math.min(mediaLimit, completeBinaryLimit);
    if (binaryReadLimit !== undefined) {
      const maximumMediaBytes = Math.min(binaryReadLimit, WORKSPACE_MEDIA_PREVIEW_TOTAL_MAXIMUM_BYTES);
      if (resolved.info.size > maximumMediaBytes) {
        return {
          entry: workspaceFileEntry(resolved.path, resolved.info, metadataFileRevision(resolved.info)),
          observedRevision,
          mediaType,
          truncated: false
        };
      }
      const snapshot = await this.#readWorkspacePreviewSnapshot(workspace, resolved, resolved.info.size, request);
      request?.assertCurrent();
      return {
        entry: workspaceFileEntry(resolved.path, snapshot.info, workspaceFileContentRevision(snapshot.bytes)),
        observedRevision: metadataFileRevision(snapshot.info),
        mediaType,
        bytes: snapshot.bytes,
        truncated: false
      };
    }

    const metadataEntry = workspaceFileEntry(resolved.path, resolved.info, metadataFileRevision(resolved.info));
    if (!isTextMediaType(mediaType) && mediaType !== "application/octet-stream") {
      return { entry: metadataEntry, observedRevision, mediaType, truncated: false };
    }

    // Writable text files receive a content-derived opaque revision. This is
    // intentionally based on the full file, even when the visible preview is
    // truncated, so callers can use the read revision as a write fence.
    const visibleMaximum = normalizeWorkspacePreviewMaximumBytes(maximumBytes);
    const readLength = resolved.info.size <= WORKSPACE_TEXT_FILE_MAXIMUM_BYTES
      ? resolved.info.size
      : Math.min(resolved.info.size, visibleMaximum);
    const snapshot = await this.#readWorkspacePreviewSnapshot(workspace, resolved, readLength, request);
    request?.assertCurrent();
    const content = snapshot.bytes;
    const entry = workspaceFileEntry(
      resolved.path,
      snapshot.info,
      content.byteLength === snapshot.info.size
        ? workspaceFileContentRevision(content)
        : metadataFileRevision(snapshot.info)
    );
    const stableObservedRevision = metadataFileRevision(snapshot.info);
    if (content.includes(0)) return { entry, observedRevision: stableObservedRevision, mediaType: "application/octet-stream", truncated: false };
    if (content.byteLength !== snapshot.info.size && mediaType === "application/octet-stream") {
      // Unknown oversized files still require complete UTF-8 proof.
      return { entry, observedRevision: stableObservedRevision, mediaType, truncated: false };
    }
    try {
      decodeWorkspaceTextPreview(content, content.byteLength < snapshot.info.size);
    } catch {
      return { entry, observedRevision: stableObservedRevision, mediaType: "application/octet-stream", truncated: false };
    }
    const visible = content.subarray(0, Math.min(content.byteLength, visibleMaximum));
    return {
      entry,
      observedRevision: stableObservedRevision,
      mediaType: mediaType === "application/octet-stream" ? "text/plain" : mediaType,
      text: decodeWorkspaceTextPreview(visible, visible.byteLength < snapshot.info.size),
      truncated: snapshot.info.size > visible.byteLength
    };
  }

  /**
   * Stream a canonical, symlink-free regular-file snapshot into a trusted
   * internal sink. The sink must stage privately and invoke beforeFinalize
   * after hashing but before publishing its BlobRef.
   */
  async materializeFile<Result>(
    workspaceId: string,
    path: string,
    expectedRevision: string,
    ingest: (handle: FileHandle, options: {
      readonly expectedSize: number;
      readonly signal?: AbortSignal;
      readonly beforeFinalize: (snapshot: { readonly sha256: string; readonly byteLength: number }) => Promise<void>;
    }) => Promise<Result>,
    signal?: AbortSignal
  ): Promise<Result> {
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "materializeFile", [path, expectedRevision, ingest, signal]);
    }
    signal?.throwIfAborted();
    const workspace = this.requireWorkspace(workspaceId);
    const resolved = await this.#resolveWorkspacePreviewFile(workspace, path);
    let handle: FileHandle;
    try {
      handle = await open(resolved.absolute, "r");
    } catch {
      throw new WorkspaceFilePreviewError("Workspace file could not be opened safely for download.", "read_failed");
    }
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.isSymbolicLink()) {
        throw new WorkspaceFilePreviewError("Workspace download requires a regular file.", "unsupported");
      }
      if (!sameFileState(before, resolved.info)) {
        throw new WorkspaceFilePreviewError("Workspace file changed while it was being opened for download.", "stale");
      }
      if (!expectedRevision.startsWith("sha256:") && metadataFileRevision(before) !== expectedRevision) {
        throw new WorkspaceFilePreviewError("Workspace file revision changed before download.", "stale");
      }
      return await ingest(handle, {
        expectedSize: before.size,
        ...(signal === undefined ? {} : { signal }),
        beforeFinalize: async (snapshot) => {
          signal?.throwIfAborted();
          await this.#afterWorkspaceArtifactRead?.({ workspaceId: workspace.id, path: resolved.path });
          signal?.throwIfAborted();
          const beforeVerification = await handle.stat();
          const verifiedSnapshot = await digestFileHandle(handle, snapshot.byteLength, signal);
          const after = await handle.stat();
          let current: WorkspaceResolvedPreviewFile;
          try {
            current = await this.#resolveWorkspacePreviewFile(workspace, resolved.path);
          } catch {
            throw new WorkspaceFilePreviewError("Workspace file changed while it was being downloaded.", "stale");
          }
          if (
            snapshot.byteLength !== before.size
            || verifiedSnapshot.byteLength !== snapshot.byteLength
            || verifiedSnapshot.sha256 !== snapshot.sha256
            || current.absolute !== resolved.absolute
            || !sameFileState(before, beforeVerification)
            || !sameFileState(beforeVerification, after)
            || !sameFileState(after, current.info)
          ) {
            throw new WorkspaceFilePreviewError("Workspace file changed while it was being downloaded.", "stale");
          }
          const materializedRevision = expectedRevision.startsWith("sha256:")
            ? `sha256:${snapshot.sha256}:${snapshot.byteLength}`
            : metadataFileRevision(after);
          if (materializedRevision !== expectedRevision) {
            throw new WorkspaceFilePreviewError("Workspace file revision changed while it was being downloaded.", "stale");
          }
        }
      });
    } catch (error) {
      if (error instanceof WorkspaceFilePreviewError || isAbortError(error)) throw error;
      try {
        const current = await this.#resolveWorkspacePreviewFile(workspace, resolved.path);
        if (current.absolute !== resolved.absolute || !sameFileState(resolved.info, current.info)) {
          throw new WorkspaceFilePreviewError("Workspace file changed while it was being downloaded.", "stale");
        }
      } catch (verificationError) {
        if (verificationError instanceof WorkspaceFilePreviewError && verificationError.kind === "stale") throw verificationError;
        throw new WorkspaceFilePreviewError("Workspace file changed while it was being downloaded.", "stale");
      }
      throw new WorkspaceFilePreviewError("Workspace file could not be materialized safely for download.", "read_failed");
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async materializeRemoteDirectory<Result>(
    workspaceId: string,
    directory: WorkspaceDirectoryArchiveRequest,
    ingest: WorkspaceDirectoryArchiveIngest<Result>,
    request: WorkspaceFileRequestAuthority
  ): Promise<Result> {
    request.assertCurrent();
    const workspace = this.requireWorkspace(workspaceId);
    if (workspace.remote === undefined || !workspace.trusted) {
      throw new WorkspaceFilePreviewError("Directory download requires a trusted remote workspace.", "unsupported");
    }
    return this.#remoteInvoke(workspaceId, "materializeDirectory", [directory, ingest], request);
  }

  /**
   * Lazy project filename index. Unlike the visible document tree,
   * this deliberately honours .gitignore/.ignore/.rgignore and includes
   * hidden files by delegating to `rg --files --hidden`.
   */
  async listFiles(workspaceId: string, signal?: AbortSignal): Promise<WorkspaceFileIndex> {
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "listFiles", [signal]);
    }
    const workspace = this.requireWorkspace(workspaceId);
    try {
      const assertRootCurrent = await this.#captureWorkspaceScanRoot(workspace);
      const result = await runWorkspaceFileIndex({
        executable: this.#ripgrepExecutable,
        cwd: workspace.root,
        ...(signal === undefined ? {} : { signal })
      });
      await assertRootCurrent();
      return result;
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw new WorkspaceScanError(`Workspace file index failed: ${errorMessage(error)}`, "scan_failed");
    }
  }

  async #captureWorkspaceScanRoot(workspace: WorkspaceRegistration): Promise<() => Promise<void>> {
    const readRoot = async (): Promise<Stats> => {
      const changed = () => new WorkspaceSearchError("The registered workspace root changed.", "result_changed");
      if (this.requireWorkspace(workspace.id) !== workspace) throw changed();
      try {
        const info = await lstat(workspace.root);
        if (!info.isDirectory() || await realpath(workspace.root) !== workspace.root) throw changed();
        if (this.requireWorkspace(workspace.id) !== workspace) throw changed();
        return info;
      } catch { throw changed(); }
    };
    const original = await readRoot();
    return async () => {
      const current = await readRoot();
      if (current.dev !== original.dev || current.ino !== original.ino || current.birthtimeMs !== original.birthtimeMs || current.ctimeMs !== original.ctimeMs) {
        throw new WorkspaceSearchError("The registered workspace root changed.", "result_changed");
      }
    };
  }

  async writeTextFile(workspaceId: string, input: WorkspaceTextFileWriteInput, request?: WorkspaceFileRequestAuthority): Promise<WorkspaceTextFileWriteResult> {
    request?.assertCurrent();
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "writeTextFile", [input], request);
    }
    const workspace = this.requireWorkspace(workspaceId);
    const canonicalPath = canonicalWorkspaceRelativePath(input.path);
    if (hasReservedGitSegment(canonicalPath)) {
      throw new WorkspaceTextFileWriteError("Reserved workspace control paths cannot be written.", "invalid");
    }
    if (input.expectedRevision.trim() === "") {
      throw new WorkspaceTextFileWriteError("A workspace file revision fence is required.", "invalid");
    }
    const bytes = encodeWorkspaceText(input.text);
    if (bytes.byteLength > WORKSPACE_TEXT_FILE_MAXIMUM_BYTES) {
      throw new WorkspaceTextFileWriteError("Workspace text exceeds the save size limit.", "too_large");
    }

    return this.#serializeWorkspaceFileMutation(`${workspace.root}\0*`, async () => {
      const assertCurrent = (): void => {
        request?.assertCurrent();
        if (this.#workspaces.get(workspaceId) !== workspace) throw new WorkspaceTextFileWriteError("The workspace changed before saving.", "stale");
      };
      assertCurrent();
      const before = await this.#readWorkspaceTextSnapshot(workspace, canonicalPath);
      if (before.revision !== input.expectedRevision) {
        throw new WorkspaceTextFileWriteError("Workspace file changed; read it again before saving.", "stale");
      }

      assertCurrent();
      const temporaryPath = resolve(dirname(before.absolute), `.joko-write-${randomUUID()}.tmp`);
      try {
        let stagedInfo: Stats | undefined;
        try {
          const handle = await open(temporaryPath, "wx", before.info.mode & 0o777);
          try {
            assertCurrent();
            await handle.writeFile(bytes);
            await handle.chmod(before.info.mode & 0o777);
            await handle.sync();
            stagedInfo = await handle.stat();
          } finally {
            await handle.close();
          }
          const closed = await lstat(temporaryPath);
          if (stagedInfo === undefined || !closed.isFile() || closed.isSymbolicLink()
            || !sameFilesystemIdentity(stagedInfo, closed) || closed.size !== bytes.byteLength) {
            throw new WorkspaceTextFileWriteError("Workspace text staging changed before saving.", "stale");
          }
          stagedInfo = closed;
        } catch (error) {
          assertCurrent();
          if (error instanceof WorkspaceTextFileWriteError) throw error;
          throw new WorkspaceTextFileWriteError("Workspace text could not be staged safely.", "write_failed");
        }

        if (stagedInfo === undefined) {
          throw new WorkspaceTextFileWriteError("Workspace text staging did not produce file metadata.", "write_failed");
        }
        for (let attempt = 0; ; attempt += 1) {
          assertCurrent();
          let current: WorkspaceTextSnapshot;
          try {
            current = await this.#readWorkspaceTextSnapshot(workspace, canonicalPath);
            const staged = await lstat(temporaryPath);
            if (!staged.isFile() || staged.isSymbolicLink() || !sameFileState(staged, stagedInfo)) {
              throw new Error("The staged workspace text changed.");
            }
          } catch {
            throw new WorkspaceTextFileWriteError("Workspace file changed; read it again before saving.", "stale");
          }
          if (current.absolute !== before.absolute || current.revision !== input.expectedRevision) {
            throw new WorkspaceTextFileWriteError("Workspace file changed; read it again before saving.", "stale");
          }
          assertCurrent();
          try {
            await this.#commitWorkspaceTextFile(temporaryPath, before.absolute);
            break;
          } catch (error) {
            const code = nodeErrorCode(error);
            if (process.platform === "win32" && attempt < 4
              && (code === "EPERM" || code === "EACCES" || code === "EBUSY")) {
              await new Promise<void>((resolve) => { setTimeout(resolve, 20 * 2 ** attempt); });
              continue;
            }
            throw new WorkspaceTextFileWriteError("Workspace text could not be committed safely.", "write_failed",
              code !== undefined && /^E[A-Z0-9]{1,23}$/u.test(code) ? code : undefined);
          }
        }
        assertCurrent();
        const revision = workspaceTextFileRevision(bytes);
        return {
          entry: workspaceFileEntry(canonicalPath, stagedInfo, revision),
          mediaType: before.mediaType,
          previousRevision: before.revision,
          revision
        };
      } finally {
        await unlink(temporaryPath).catch(() => undefined);
      }
    });
  }

  async createEntry(
    workspaceId: string,
    input: { readonly path: string; readonly kind: WorkspaceEntryCreateKind; readonly expectedRevision: string }
  ): Promise<WorkspaceEntryMutationResult> {
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "createEntry", [input]);
    }
    const workspace = this.requireWorkspace(workspaceId);
    const canonicalPath = canonicalWorkspaceMutationPath(input.path);
    if (input.kind !== "file" && input.kind !== "directory") {
      throw new WorkspaceEntryMutationError("A concrete workspace entry kind is required.", "invalid");
    }
    if (input.expectedRevision !== workspaceEntryAbsentRevision) {
      throw new WorkspaceEntryMutationError("Creation requires the explicit absent workspace revision fence.", "invalid");
    }
    return this.#serializeWorkspaceFileMutation(`${workspace.root}\0*`, async () => {
      const destination = await this.#resolveWorkspaceMutationDestination(workspace, canonicalPath);
      let effectCreated = false;
      try {
        if (input.kind === "file") {
          const handle = await open(destination.absolute, "wx", 0o666);
          effectCreated = true;
          await handle.close();
        } else {
          await mkdir(destination.absolute, { recursive: false, mode: 0o777 });
          effectCreated = true;
        }
      } catch (error) {
        if (filesystemEntryExists(error)) {
          throw new WorkspaceEntryMutationError("The workspace destination already exists.", "conflict");
        }
        throw new WorkspaceEntryMutationError("The workspace entry could not be created.", "effect_failed", {
          stateMayHaveChanged: effectCreated,
          cause: error
        });
      }
      let created: WorkspaceResolvedMutationEntry;
      try {
        created = await this.#resolveWorkspaceMutationEntry(workspace, canonicalPath);
        await this.#assertWorkspaceMutationDestinationStillSafe(workspace, destination, created.info);
      } catch (error) {
        throw workspaceEntryPostEffectError("The created workspace entry could not be identity-fenced.", error);
      }
      return { entry: workspaceMutationEntry(canonicalPath, created.info) };
    });
  }

  async moveEntry(
    workspaceId: string,
    input: {
      readonly sourcePath: string;
      readonly destinationPath: string;
      readonly expectedRevision: string;
    }
  ): Promise<WorkspaceEntryMutationResult> {
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "moveEntry", [input]);
    }
    const workspace = this.requireWorkspace(workspaceId);
    const sourcePath = canonicalWorkspaceMutationPath(input.sourcePath);
    const destinationPath = canonicalWorkspaceMutationPath(input.destinationPath);
    requireWorkspaceEntryRevision(input.expectedRevision);
    if (sourcePath === destinationPath) {
      throw new WorkspaceEntryMutationError("The source and destination workspace paths are identical.", "invalid");
    }
    if (destinationPath.startsWith(`${sourcePath}/`)) {
      throw new WorkspaceEntryMutationError("A workspace directory cannot be moved inside itself.", "invalid");
    }
    return this.#serializeWorkspaceFileMutation(`${workspace.root}\0*`, async () => {
      const source = await this.#resolveWorkspaceMutationEntry(workspace, sourcePath);
      assertWorkspaceEntryRevision(source.info, input.expectedRevision);
      await this.#validateWorkspaceMutationTree(source.absolute);
      const destination = await this.#resolveWorkspaceMutationDestination(workspace, destinationPath, source.info);
      const current = await this.#resolveWorkspaceMutationEntry(workspace, sourcePath);
      assertSameWorkspaceMutationEntry(source, current, input.expectedRevision);
      await this.#validateWorkspaceMutationTree(current.absolute);
      await this.#assertWorkspaceMutationDestinationStillSafe(workspace, destination, source.info);
      try {
        await rename(source.absolute, destination.absolute);
      } catch (error) {
        if (filesystemEntryExists(error)) {
          throw new WorkspaceEntryMutationError("The workspace destination already exists.", "conflict");
        }
        throw new WorkspaceEntryMutationError("The workspace entry could not be moved.", "effect_failed", { cause: error });
      }
      let moved: WorkspaceResolvedMutationEntry;
      try {
        moved = await this.#resolveWorkspaceMutationEntry(workspace, destinationPath);
        await this.#assertWorkspaceMutationDestinationStillSafe(workspace, destination, moved.info);
        if (!sameFilesystemIdentity(source.info, moved.info)) {
          throw new WorkspaceEntryMutationError("The moved workspace entry has an unexpected identity.", "stale");
        }
      } catch (error) {
        throw workspaceEntryPostEffectError("The moved workspace entry could not be identity-fenced.", error);
      }
      return { entry: workspaceMutationEntry(destinationPath, moved.info) };
    });
  }

  async deleteEntry(
    workspaceId: string,
    input: {
      readonly path: string;
      readonly expectedRevision: string;
      readonly confirmRecursive: boolean;
    },
    request?: WorkspaceFileRequestAuthority
  ): Promise<void> {
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "deleteEntry", [input], request);
    }
    const workspace = this.requireWorkspace(workspaceId);
    const canonicalPath = canonicalWorkspaceMutationPath(input.path);
    requireWorkspaceEntryRevision(input.expectedRevision);
    return this.#serializeWorkspaceFileMutation(`${workspace.root}\0*`, async () => {
      request?.assertCurrent();
      const source = await this.#resolveWorkspaceMutationEntry(workspace, canonicalPath);
      assertWorkspaceEntryRevision(source.info, input.expectedRevision);
      if (source.info.isDirectory() && !input.confirmRecursive) {
        throw new WorkspaceEntryMutationError("Recursive workspace deletion requires explicit confirmation.", "unsafe");
      }
      await this.#validateWorkspaceMutationTree(source.absolute);
      const current = await this.#resolveWorkspaceMutationEntry(workspace, canonicalPath);
      assertSameWorkspaceMutationEntry(source, current, input.expectedRevision);
      await this.#validateWorkspaceMutationTree(current.absolute);
      const tombstonePath = resolve(dirname(source.absolute), `.joko-entry-delete-${randomUUID()}.tmp`);
      if (this.requireWorkspace(workspaceId) !== workspace) {
        throw new WorkspaceEntryMutationError("The workspace changed before the entry could be deleted.", "stale");
      }
      request?.assertCurrent();
      try {
        await rename(source.absolute, tombstonePath);
      } catch (error) {
        throw new WorkspaceEntryMutationError("The workspace entry could not be claimed for deletion.", "effect_failed", { cause: error });
      }
      try {
        const claimed = await lstat(tombstonePath);
        if (!sameFilesystemIdentity(source.info, claimed)) {
          throw new WorkspaceEntryMutationError("The workspace deletion target changed while it was being claimed.", "stale", { stateMayHaveChanged: true });
        }
        await this.#validateWorkspaceMutationTree(tombstonePath);
        await rm(tombstonePath, { recursive: source.info.isDirectory(), force: false });
      } catch (error) {
        const restored = await rename(tombstonePath, source.absolute).then(() => true).catch(() => false);
        if (!restored) {
          throw workspaceEntryPostEffectError("The failed workspace deletion could not be restored safely.", error);
        }
        if (error instanceof WorkspaceEntryMutationError) throw error;
        throw new WorkspaceEntryMutationError("The workspace entry could not be deleted.", "effect_failed", {
          stateMayHaveChanged: true,
          cause: error
        });
      }
    });
  }

  async copyEntry(
    workspaceId: string,
    input: {
      readonly sourcePath: string;
      readonly destinationPath: string;
      readonly expectedRevision: string;
    }
  ): Promise<WorkspaceEntryMutationResult> {
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "copyEntry", [input]);
    }
    const workspace = this.requireWorkspace(workspaceId);
    const sourcePath = canonicalWorkspaceMutationPath(input.sourcePath);
    const destinationPath = canonicalWorkspaceMutationPath(input.destinationPath);
    requireWorkspaceEntryRevision(input.expectedRevision);
    if (sourcePath === destinationPath || destinationPath.startsWith(`${sourcePath}/`)) {
      throw new WorkspaceEntryMutationError("The workspace copy destination must be outside its source.", "invalid");
    }
    return this.#serializeWorkspaceFileMutation(`${workspace.root}\0*`, async () => {
      const source = await this.#resolveWorkspaceMutationEntry(workspace, sourcePath);
      assertWorkspaceEntryRevision(source.info, input.expectedRevision);
      const budget = {
        entries: 0,
        bytes: 0,
        maximumEntries: WORKSPACE_ENTRY_MUTATION_MAXIMUM_ENTRIES,
        maximumBytes: WORKSPACE_ENTRY_COPY_MAXIMUM_BYTES
      };
      await this.#validateWorkspaceMutationTree(source.absolute, budget);
      const destination = await this.#resolveWorkspaceMutationDestination(workspace, destinationPath);
      const created: { directory?: Stats; file?: FileHandle } = {};
      const verifyDestination = async (): Promise<Stats> => {
        const owned = created.file === undefined ? created.directory : await created.file.stat();
        if (owned === undefined) throw new WorkspaceEntryMutationError("The workspace copy destination could not be identified.", "stale");
        await this.#assertWorkspaceMutationDestinationStillSafe(workspace, destination, owned);
        const current = await lstat(destination.absolute);
        assertSafeWorkspaceMutationInfo(current);
        if (!sameFilesystemIdentity(owned, current)) {
          throw new WorkspaceEntryMutationError("The workspace copy destination changed.", "stale");
        }
        return current;
      };
      try {
        try {
          if (source.info.isDirectory()) {
            await mkdir(destination.absolute, { recursive: false, mode: source.info.mode & 0o777 });
            const directory = await lstat(destination.absolute).catch((error: unknown) => {
              throw workspaceEntryPostEffectError("The created workspace directory could not be identified.", error);
            });
            if (!directory.isDirectory() || directory.isSymbolicLink()) {
              throw new WorkspaceEntryMutationError("The created workspace directory changed.", "stale", { stateMayHaveChanged: true });
            }
            created.directory = directory;
            await this.#copyWorkspaceMutationDirectory(source.absolute, destination.absolute, budget);
          } else {
            await this.#copyWorkspaceMutationFile(source.absolute, destination.absolute, source.info, handle => { created.file = handle; });
          }
          const current = await this.#resolveWorkspaceMutationEntry(workspace, sourcePath);
          assertSameWorkspaceMutationEntry(source, current, input.expectedRevision);
        } catch (error) {
          if (created.directory !== undefined || created.file !== undefined) {
            try {
              await verifyDestination();
              await this.#validateWorkspaceMutationTree(destination.absolute);
              const current = await verifyDestination();
              await rm(destination.absolute, { recursive: current.isDirectory(), force: false });
            } catch (cleanupError) {
              throw workspaceEntryPostEffectError("The incomplete workspace copy could not be cleaned up safely.", cleanupError);
            }
          }
          if (error instanceof WorkspaceEntryMutationError) throw error;
          if (filesystemEntryExists(error)) throw new WorkspaceEntryMutationError("The workspace destination already exists.", "conflict");
          throw new WorkspaceEntryMutationError("The workspace entry could not be copied.", "effect_failed", { cause: error });
        }
        try {
          const copied = await verifyDestination();
          return { entry: workspaceMutationEntry(destinationPath, copied) };
        } catch (error) {
          throw workspaceEntryPostEffectError("The copied workspace entry could not be identity-fenced.", error);
        }
      } finally {
        await created.file?.close().catch(() => undefined);
      }
    });
  }

  async search(workspaceId: string, query: string, options?: WorkspaceSearchOptions): Promise<readonly WorkspaceSearchResult[]> {
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "search", [query, options]);
    }
    return (await this.searchPage(workspaceId, query, options)).matches;
  }

  /**
   * Project search: fixed string only, hidden files included, ignore
   * files honoured and an explicit 1000-line global cap.
   * Results are yielded as ripgrep produces them so transport cancellation
   * terminates the owned child process instead of merely hiding late UI data.
   */
  async *searchStream(
    workspaceId: string,
    query: string,
    caseSensitive: boolean,
    signal?: AbortSignal
  ): AsyncGenerator<WorkspaceSearchStreamEvent> {
    if (this.#isRemote(workspaceId)) {
      if (this.#remoteDelegate === undefined) throw new Error("Remote workspace files are unavailable.");
      yield* this.#remoteDelegate.stream<WorkspaceSearchStreamEvent>(workspaceId, "searchStream", [query, caseSensitive, signal]);
      return;
    }
    const workspace = this.requireWorkspace(workspaceId);
    const trimmed = query.trim();
    if (trimmed === "") {
      yield {
        kind: "end",
        truncated: false,
        totalResults: 0,
        totalFiles: 0,
        revision: workspaceSearchResultSetRevision([])
      };
      return;
    }
    const parsedMatches: ParsedWorkspaceSearchResult[] = [];
    const revisions = new Map<string, string>();
    try {
      const assertRootCurrent = await this.#captureWorkspaceScanRoot(workspace);
      for await (const event of streamWorkspaceTextSearch({
        executable: this.#ripgrepExecutable,
        cwd: workspace.root,
        query: trimmed,
        caseSensitive,
        ...(signal === undefined ? {} : { signal })
      })) {
        if (event.kind === "end") {
          await assertRootCurrent();
          yield {
            kind: "end",
            truncated: event.truncated,
            totalResults: event.totalMatches,
            totalFiles: event.totalFiles,
            revision: workspaceSearchResultSetRevision(parsedMatches)
          };
          continue;
        }
        if (event.match.data.submatches.length === 0) continue;
        const parsed = workspaceSearchResultFromRipgrep(event.match);
        if (hasReservedGitSegment(parsed.path)) continue;
        let revision = revisions.get(parsed.path);
        if (revision === undefined) {
          revision = (await this.#workspaceSearchResultRevision(workspace, parsed.path)).revision;
          revisions.set(parsed.path, revision);
        }
        await assertRootCurrent();
        parsedMatches.push(parsed);
        yield { kind: "match", match: { ...parsed, revision } };
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      const failure = workspaceSearchErrorFromUnknown(error);
      yield { kind: "error", code: failure.code, message: failure.message };
    }
  }

  async searchPage(workspaceId: string, query: string, options?: WorkspaceSearchOptions, request?: WorkspaceFileRequestAuthority): Promise<WorkspaceSearchPage> {
    request?.assertCurrent();
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "searchPage", [query, options], request);
    }
    if (query.trim() === "") return {
      matches: [],
      totalResults: 0,
      totalFiles: 0,
      truncated: false,
      revision: workspaceSearchResultSetRevision([])
    };
    const workspace = this.requireWorkspace(workspaceId);
    const assertCurrent = (): void => {
      request?.assertCurrent();
      if (options?.includeEntryRevisions && this.#workspaces.get(workspaceId) !== workspace) {
        throw new WorkspaceSearchError("The workspace changed while resolving search entries.", "result_changed");
      }
    };
    const pageSize = normalizeWorkspaceSearchPageSize(options?.maximumResults);
    const offset = normalizeWorkspaceSearchOffset(options?.offset);
    const scanLimit = offset + pageSize + 1;
    const args = [
      "--json",
      "--hidden",
      "--crlf",
      "--line-number",
      "--column",
      "--no-heading",
      "--color", "never",
      "--sort", "path",
      "--max-count", String(scanLimit),
      "--no-require-git"
    ];
    if (options?.caseSensitive !== true) args.push("--ignore-case");
    if (options?.regularExpression !== true) args.push("--fixed-strings");
    if (options?.glob !== undefined) args.push("--glob", options.glob);
    args.push(...WORKSPACE_GIT_EXCLUSION, "--", query, ".");
    try {
      const assertRootCurrent = await this.#captureWorkspaceScanRoot(workspace);
      assertCurrent();
      const result = await runProcess(this.#ripgrepExecutable, args, workspace.root, 30_000, 16 * 1024 * 1024, new Set([0, 1, 2]));
      await assertRootCurrent();
      assertCurrent();
      if (result.exitCode === 2) {
        throw new WorkspaceSearchError(
          options?.regularExpression === true
            ? "Workspace search regular expression is invalid."
            : "Workspace search request was rejected by the search provider.",
          options?.regularExpression === true ? "invalid" : "search_failed"
        );
      }
      const parsedMatches: ParsedWorkspaceSearchResult[] = [];
      for (const line of result.stdout.split("\n")) {
        if (line === "") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          throw new WorkspaceSearchError("Workspace search returned malformed ripgrep JSON.", "search_failed");
        }
        if (!isWorkspaceRipgrepMatch(parsed)) continue;
        if (parsed.data.submatches.length === 0) continue;
        const match = workspaceSearchResultFromRipgrep(parsed);
        if (!hasReservedGitSegment(match.path)) parsedMatches.push(match);
      }
      parsedMatches.sort(compareWorkspaceSearchResults);
      const selected = parsedMatches.slice(offset, offset + pageSize);
      const matches: WorkspaceSearchResult[] = [];
      const versions = new Map<string, { readonly revision: string; readonly entryRevision: WorkspaceEntryRecord }>();
      for (const match of selected) {
        let version = versions.get(match.path);
        if (version === undefined) {
          try {
            version = await this.#workspaceSearchResultRevision(workspace, match.path);
          } catch {
            throw new WorkspaceSearchError(`Workspace search result changed before it could be revision-fenced: ${match.path}`, "result_changed");
          }
          assertCurrent();
          versions.set(match.path, version);
        }
        matches.push({ ...match, revision: version.revision,
          ...(options?.includeEntryRevisions ? { entryRevision: version.entryRevision } : {}) });
      }
      await assertRootCurrent();
      assertCurrent();
      const truncated = parsedMatches.length > offset + matches.length;
      return {
        matches,
        totalResults: parsedMatches.length,
        totalFiles: new Set(parsedMatches.map((match) => match.path)).size,
        truncated,
        revision: workspaceSearchResultSetRevision(parsedMatches),
        ...(truncated ? { nextOffset: offset + matches.length } : {})
      };
    } catch (error) {
      request?.assertCurrent();
      throw workspaceSearchErrorFromUnknown(error);
    }
  }

  async gitHead(
    workspaceId: string,
    request?: WorkspaceFileRequestAuthority
  ): Promise<{ readonly repository: boolean; readonly branch?: string; readonly head?: string }> {
    request?.assertCurrent();
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "gitHead", [], request);
    }
    const state = await this.gitState(workspaceId, request);
    return {
      repository: state.repository,
      ...(state.branch === undefined ? {} : { branch: state.branch }),
      ...(state.head === undefined ? {} : { head: state.head })
    };
  }

  async gitState(workspaceId: string, request?: WorkspaceFileRequestAuthority): Promise<GitState> {
    request?.assertCurrent();
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "gitState", [], request);
    }
    const workspace = this.requireWorkspace(workspaceId);
    const probe = await runProcess(this.#gitExecutable, ["rev-parse", "--show-toplevel"], workspace.root, 10_000, 1024 * 1024, new Set([0, 128]));
    if (probe.exitCode !== 0) return {
      repository: false,
      detachedHead: false,
      operationInProgress: false,
      unmerged: false,
      dirty: false,
      changes: []
    };
    const topLevel = await realpath(probe.stdout.trim());
    if (!isWithin(topLevel, workspace.root)) throw new Error("Detected Git repository extends outside the workspace boundary.");
    const result = await runProcess(this.#gitExecutable, ["status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all"], workspace.root, 20_000, 16 * 1024 * 1024);
    const records = result.stdout.split("\0").filter(Boolean);
    const changes: { path: string; index: string; worktree: string; originalPath?: string }[] = [];
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index]!;
      if (record.startsWith("## ")) {
        continue;
      }
      if (record.length < 4) continue;
      const status = record.slice(0, 2);
      const unmerged = isUnmergedGitStatus(status);
      const change = {
        path: record.slice(3),
        index: unmerged ? "U" : record[0]!,
        worktree: unmerged ? "U" : record[1]!
      };
      if (/[RC]/u.test(status)) {
        const originalPath = records[++index];
        changes.push(originalPath === undefined ? change : { ...change, originalPath });
      } else {
        changes.push(change);
      }
    }
    const writeState = await this.#readGitReviewWriteState(workspace);
    return {
      repository: true,
      ...(writeState.branch === undefined ? {} : { branch: writeState.branch }),
      ...(writeState.head === undefined ? {} : { head: writeState.head }),
      detachedHead: writeState.detachedHead,
      operationInProgress: writeState.operationInProgress,
      unmerged: writeState.unmerged,
      dirty: changes.length > 0,
      changes
    };
  }

  async gitDiff(
    workspaceId: string,
    paths: readonly string[] = [],
    options: { readonly baseRevision?: string; readonly headRevision?: string; readonly ignoreWhitespace?: boolean } = {}
  ): Promise<WorkspaceGitDiff> {
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "gitDiff", [paths, options]);
    }
    await this.#gitMutationTail;
    return this.#readGitDiff(workspaceId, paths, { ...options, binaryPatch: true });
  }

  async gitReviewDiff(
    workspaceId: string,
    input: WorkspaceGitReviewDiffInput
  ): Promise<WorkspaceGitDiff> {
    if (this.#isRemote(workspaceId)) {
      const current = await this.#remoteInvoke<WorkspaceGitDiff>(workspaceId, "gitReviewDiff", [input]);
      this.#assertReviewFence(current, input.expectedRepositoryRevision, input.expectedMergeBaseRevision, false);
      return current;
    }
    await this.#gitMutationTail;
    const current = await this.#readGitReviewDiff(workspaceId, input);
    this.#assertReviewFence(current, input.expectedRepositoryRevision, input.expectedMergeBaseRevision, false);
    const pushTarget = await readDefaultGitPushTarget(this.#runReviewGit(this.requireWorkspace(workspaceId)));
    return { ...current, ...(pushTarget === undefined ? {} : { pushTarget }) };
  }

  async gitReviewSources(
    workspaceId: string,
    input: WorkspaceGitReviewSourcesInput = {}
  ): Promise<WorkspaceGitReviewSources> {
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "gitReviewSources", [input]);
    }
    await this.#gitMutationTail;
    const workspace = this.requireWorkspace(workspaceId);
    await this.#requireGitRoot(workspace);
    const requested = input.baseRef?.trim() ?? "";
    if (requested !== "" && !isSafeGitRevision(requested, false)) {
      throw new WorkspaceGitReviewError("Branch base ref is invalid.", "invalid");
    }
    const commitLimit = Math.max(1, Math.min(Math.trunc(input.commitLimit ?? 50) || 50, 200));
    const rawCandidates = await this.#listBranchBaseCandidates(workspace);
    const branchCandidates = await this.#markStaleRiskCandidates(workspace, rawCandidates);
    let resolvedBase: WorkspaceGitBranchBaseCandidate | undefined;
    let branchBaseWarning: WorkspaceGitDiff["branchBaseWarning"];
    const defaultCandidate = branchCandidates.find((item) => item.kind !== "upstream");
    if (requested !== "") {
      const matched = branchCandidates.find((candidate) =>
        candidate.ref === requested || (isImmutableGitObjectId(requested) && candidate.oid === requested)
      );
      if (matched !== undefined) {
        resolvedBase = matched;
      } else {
        const directOid = await this.#tryResolveGitCommit(workspace, requested, "source");
        if (directOid !== undefined) {
          resolvedBase = { ref: requested, oid: directOid, kind: "local" };
        } else if (defaultCandidate !== undefined) {
          resolvedBase = defaultCandidate;
          branchBaseWarning = {
            kind: "requested_base_missing",
            requestedBaseRef: requested,
            resolvedBaseRef: defaultCandidate.ref
          };
        }
      }
    } else {
      resolvedBase = defaultCandidate;
    }
    const headOid = await this.#tryResolveGitCommit(workspace, "HEAD", "source");
    if (headOid === undefined) {
      return {
        workspaceId,
        branchCandidates,
        branchCommits: [],
        recentCommits: [],
        ...(resolvedBase === undefined ? {} : { resolvedBaseRef: resolvedBase.ref, resolvedBaseOid: resolvedBase.oid }),
        ...(branchBaseWarning === undefined ? {} : { branchBaseWarning }),
        warning: "unborn"
      };
    }
    const recentResult = await runProcess(
      this.#gitExecutable,
      ["log", "--no-decorate", `--max-count=${commitLimit}`, "--format=%H%x00%ct%x00%s", headOid],
      workspace.root,
      20_000,
      8 * 1024 * 1024,
      new Set([0, 128])
    );
    const recentCommits = recentResult.exitCode === 0 ? parseGitReviewCommitLog(recentResult.stdout) : [];
    let mergeBaseOid: string | undefined;
    let branchCommits: WorkspaceGitReviewCommit[] = [];
    if (resolvedBase !== undefined) {
      const mergeBaseResult = await runProcess(
        this.#gitExecutable,
        ["merge-base", resolvedBase.oid, headOid],
        workspace.root,
        10_000,
        1024 * 1024,
        new Set([0, 1, 128])
      );
      const candidateMergeBase = mergeBaseResult.exitCode === 0 ? mergeBaseResult.stdout.trim() : "";
      if (isImmutableGitObjectId(candidateMergeBase)) {
        mergeBaseOid = candidateMergeBase;
        const branchLog = await runProcess(
          this.#gitExecutable,
          ["log", "--no-decorate", `--max-count=${commitLimit}`, "--format=%H%x00%ct%x00%s", `${candidateMergeBase}..${headOid}`],
          workspace.root,
          20_000,
          8 * 1024 * 1024,
          new Set([0, 128])
        );
        branchCommits = branchLog.exitCode === 0 ? parseGitReviewCommitLog(branchLog.stdout) : [];
      }
    }
    return {
      workspaceId,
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

  async readGitDiffFile(
    workspaceId: string,
    input: {
      readonly path: string;
      readonly source: WorkspaceGitDiffSource;
      readonly expectedRepositoryRevision: string;
      readonly headRevision?: string;
      readonly maximumBytes?: number;
    }
  ): Promise<{ readonly text: string; readonly truncated: boolean; readonly repositoryRevision: string }> {
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "readGitDiffFile", [input]);
    }
    await this.#gitMutationTail;
    const workspace = this.requireWorkspace(workspaceId);
    await this.#requireGitRoot(workspace);
    await this.resolveSafe(workspace, input.path, false, true);
    const maximumBytes = Math.max(1, Math.min(input.maximumBytes ?? 1_048_576, 2 * 1024 * 1024));
    let repositoryRevision = input.expectedRepositoryRevision;
    let text: string;
    if (input.source === "comparison") {
      const oid = input.headRevision?.trim() ?? "";
      if (!/^[0-9a-f]{40,64}$/iu.test(oid)) {
        throw new WorkspaceGitReviewError("Comparison preview requires the resolved immutable head revision.", "invalid");
      }
      const result = await runProcessPrefix(
        this.#gitExecutable,
        ["show", `--format=`, `${oid}:${input.path}`],
        workspace.root,
        20_000,
        maximumBytes + 1
      );
      text = result.stdout;
    } else {
      const current = await this.#readGitDiff(workspaceId, [], {});
      repositoryRevision = current.repositoryRevision;
      if (input.expectedRepositoryRevision === "" || input.expectedRepositoryRevision !== repositoryRevision) {
        throw new WorkspaceGitReviewError("Workspace diff is stale; refresh Review and retry.", "stale");
      }
      if (input.source === "index") {
        const result = await runProcessPrefix(
          this.#gitExecutable,
          ["show", `:${input.path}`],
          workspace.root,
          20_000,
          maximumBytes + 1
        );
        text = result.stdout;
      } else {
        const preview = await this.preview(workspaceId, input.path, maximumBytes + 1);
        if (preview.text === undefined) throw new WorkspaceGitReviewError("The selected diff is not a text file.", "unsupported");
        text = preview.text;
      }
    }
    if (text.includes("\0")) throw new WorkspaceGitReviewError("The selected diff is not a text file.", "unsupported");
    const bytes = Buffer.from(text, "utf8");
    const truncated = bytes.byteLength > maximumBytes;
    return {
      text: truncated ? bytes.subarray(0, maximumBytes).toString("utf8") : text,
      truncated,
      repositoryRevision
    };
  }

  async readGitReviewFile(
    workspaceId: string,
    input: {
      readonly path: string;
      readonly source: WorkspaceGitReviewSource;
      readonly expectedRepositoryRevision: string;
      readonly sourceRevision?: string;
      readonly expectedMergeBaseRevision?: string;
      readonly maximumBytes?: number;
    }
  ): Promise<{ readonly text: string; readonly truncated: boolean; readonly repositoryRevision: string; readonly mergeBaseRevision?: string }> {
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "readGitReviewFile", [input]);
    }
    await this.#gitMutationTail;
    const workspace = this.requireWorkspace(workspaceId);
    await this.#requireGitRoot(workspace);
    const path = canonicalGitRelativePath(input.path);
    const maximumBytes = Math.max(1, Math.min(input.maximumBytes ?? 1_048_576, WORKSPACE_TEXT_FILE_MAXIMUM_BYTES));
    if ((input.source === "commit" || input.source === "branch") && !isImmutableGitObjectId(input.sourceRevision ?? "")) {
      throw new WorkspaceGitReviewError("An immutable Review source revision is required.", "invalid");
    }
    const reviewInput: WorkspaceGitReviewDiffInput = {
      source: input.source,
      ...(input.sourceRevision === undefined ? {} : { sourceRevision: input.sourceRevision })
    };
    const before = await this.#readGitReviewDiff(workspaceId, reviewInput);
    this.#assertReviewFence(before, input.expectedRepositoryRevision, input.expectedMergeBaseRevision, true);

    let bytes: Buffer;
    if (input.source === "unstaged") {
      bytes = await this.#readWorktreeFilePrefix(workspace, path, maximumBytes + 1);
    } else if (input.source === "staged") {
      const oid = await this.#readIndexObjectOid(workspace, path);
      if (oid === undefined) throw new WorkspaceGitReviewError("The selected Review file is unavailable.", "unsupported");
      bytes = await this.#readGitBlobPrefix(workspace, oid, maximumBytes + 1);
    } else {
      const treeish = input.source === "commit" ? before.headRevision : before.headRevision;
      if (treeish === undefined) throw new WorkspaceGitReviewError("The selected Review file is unavailable.", "unsupported");
      const oid = await this.#readTreeObjectOid(workspace, treeish, path);
      if (oid === undefined) throw new WorkspaceGitReviewError("The selected Review file is unavailable.", "unsupported");
      bytes = await this.#readGitBlobPrefix(workspace, oid, maximumBytes + 1);
    }
    if (bytes.includes(0)) throw new WorkspaceGitReviewError("The selected diff is not a text file.", "unsupported");
    const truncated = bytes.byteLength > maximumBytes;
    const visible = truncated ? safeUtf8Prefix(bytes, maximumBytes) : bytes;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(visible);
    } catch {
      throw new WorkspaceGitReviewError("The selected diff is not valid UTF-8 text.", "unsupported");
    }
    const after = await this.#readGitReviewDiff(workspaceId, reviewInput);
    this.#assertSameReviewFence(before, after);
    return {
      text,
      truncated,
      repositoryRevision: after.repositoryRevision,
      ...(after.mergeBaseRevision === undefined ? {} : { mergeBaseRevision: after.mergeBaseRevision })
    };
  }

  async readGitDiffImage(
    workspaceId: string,
    input: {
      readonly path: string;
      readonly oldPath?: string;
      readonly source: WorkspaceGitReviewSource;
      readonly expectedRepositoryRevision: string;
      readonly sourceRevision?: string;
      readonly expectedMergeBaseRevision?: string;
    }
  ): Promise<WorkspaceGitImagePreview> {
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "readGitDiffImage", [input]);
    }
    await this.#gitMutationTail;
    const workspace = this.requireWorkspace(workspaceId);
    await this.#requireGitRoot(workspace);
    const path = canonicalGitRelativePath(input.path);
    const oldPath = input.oldPath === undefined || input.oldPath === "" ? path : canonicalGitRelativePath(input.oldPath);
    if (imageMediaType(path) === undefined && imageMediaType(oldPath) === undefined) {
      throw new WorkspaceGitReviewError("Only approved raster image formats can be previewed.", "unsupported");
    }
    if ((input.source === "commit" || input.source === "branch") && !isImmutableGitObjectId(input.sourceRevision ?? "")) {
      throw new WorkspaceGitReviewError("An immutable Review source revision is required.", "invalid");
    }
    const reviewInput: WorkspaceGitReviewDiffInput = {
      source: input.source,
      ...(input.sourceRevision === undefined ? {} : { sourceRevision: input.sourceRevision })
    };
    const before = await this.#readGitReviewDiff(workspaceId, reviewInput);
    this.#assertReviewFence(before, input.expectedRepositoryRevision, input.expectedMergeBaseRevision, true);

    let oldImage: WorkspaceGitImageSide;
    let newImage: WorkspaceGitImageSide;
    if (input.source === "unstaged") {
      oldImage = await this.#readIndexImageSide(workspace, oldPath);
      newImage = await this.#readWorktreeImageSide(workspace, path);
    } else if (input.source === "staged") {
      oldImage = before.headRevision === undefined
        ? missingImageSide(oldPath)
        : await this.#readTreeImageSide(workspace, before.headRevision, oldPath);
      newImage = await this.#readIndexImageSide(workspace, path);
    } else if (input.source === "commit") {
      oldImage = before.baseRevision === undefined
        ? missingImageSide(oldPath)
        : await this.#readTreeImageSide(workspace, before.baseRevision, oldPath);
      newImage = before.headRevision === undefined
        ? missingImageSide(path)
        : await this.#readTreeImageSide(workspace, before.headRevision, path);
    } else {
      oldImage = before.mergeBaseRevision === undefined
        ? missingImageSide(oldPath)
        : await this.#readTreeImageSide(workspace, before.mergeBaseRevision, oldPath);
      newImage = before.headRevision === undefined
        ? missingImageSide(path)
        : await this.#readTreeImageSide(workspace, before.headRevision, path);
    }
    const after = await this.#readGitReviewDiff(workspaceId, reviewInput);
    this.#assertSameReviewFence(before, after);
    return {
      oldImage,
      newImage,
      repositoryRevision: after.repositoryRevision,
      ...(after.mergeBaseRevision === undefined ? {} : { mergeBaseRevision: after.mergeBaseRevision })
    };
  }

  async localMerge(workspaceId: string, targetBranch: string, authorize: (checkoutId?: string) => string, lease?: string):
    Promise<LocalMergePreview | { state: "merged" }> {
    const workspace = this.requireWorkspace(workspaceId);
    if (!workspace.trusted || workspace.remote) {
      throw new WorkspaceGitReviewError("Local merge requires a trusted local project.", "unsupported");
    }
    if (lease !== undefined && !/^[a-f0-9]{64}$/u.test(lease)) {
      throw new WorkspaceGitReviewError("Confirm a current local merge preview.", "invalid");
    }
    let originalPeer: WorkspaceRegistration | undefined;
    const assertCurrent = (checkout?: string): string => {
      if (this.requireWorkspace(workspaceId) !== workspace) {
        throw new WorkspaceGitReviewError("The Review workspace changed.", "stale");
      }
      const registrations = checkout === undefined ? [] :
        this.listRegistrations().filter(entry => !entry.remote && relative(entry.root, checkout) === "");
      const peer = registrations[0];
      if (checkout !== undefined && (registrations.length !== 1 || !peer?.trusted || peer === workspace)) {
        throw new WorkspaceGitReviewError("The target checkout must be a trusted workspace of this project.", "unsupported");
      }
      if (peer) {
        originalPeer ??= peer;
        if (originalPeer !== peer) throw new WorkspaceGitReviewError("The target workspace registration changed.", "stale");
      }
      return JSON.stringify([authorize(peer?.id), workspacePreviewRegistrationIdentity(workspace),
        peer ? workspacePreviewRegistrationIdentity(peer) : null]);
    };
    const attempt = async (): Promise<LocalMergePreview | { state: "merged" }> => {
      assertCurrent();
      await this.#requireGitRoot(workspace);
      const state = await this.#readGitReviewWriteState(workspace);
      if (state.operationInProgress || state.unmerged) return { state: "operation" };
      if (state.detachedHead || state.unborn) return { state: "blocked" };
      try {
        return await reviewLocalMerge({
          root: workspace.root, targetBranch, assertCurrent, ...(lease === undefined ? {} : { lease }),
          gitEnvironment: Object.fromEntries(Object.entries(workspaceGitEnvironment()).filter(
            (entry): entry is [string, string] => entry[1] !== undefined)),
          repositoryRevision: async () => (await this.#readGitDiff(workspaceId, [], {})).repositoryRevision,
          advanceCheckout: async (path, branch, oid) => {
            assertCurrent(path);
            await runProcess(this.#gitExecutable, [
              "--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "branch." + branch + ".mergeOptions=",
              "merge", "--ff-only", "--no-squash", "--no-autostash", "--no-overwrite-ignore", oid
            ], path, 60_000, 4 * 1024 * 1024, new Set([0]), undefined, "git-write");
          }
        });
      } catch (error) {
        if (!(error instanceof WorktreeServiceError)) throw error;
        if (lease === undefined) return { state: "blocked" };
        throw new WorkspaceGitReviewError("Local merge is unavailable or changed. Preview it again.",
          error.code === "SESSION_CONFLICT" ? "stale" : "apply_failed");
      }
    };
    return lease === undefined ? attempt() : this.#serializeGitMutation(attempt);
  }

  async applyGitDiffHunk(workspaceId: string, input: WorkspaceGitHunkMutation): Promise<string> {
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "applyGitDiffHunk", [input]);
    }
    return this.applyGitDiff(workspaceId, {
      action: input.action,
      source: normalizeMutableGitSource(input.source),
      target: "hunk",
      path: input.path,
      ...(input.oldPath === undefined ? {} : { oldPath: input.oldPath }),
      hunkIndex: input.hunkIndex,
      expectedRepositoryRevision: input.expectedRepositoryRevision,
      ignoreWhitespace: input.ignoreWhitespace,
      confirmRevert: input.confirmRevert
    });
  }

  async applyGitDiff(workspaceId: string, input: WorkspaceGitMutation, assertCurrent?: () => void): Promise<string> {
    assertReviewSelection(input.target, input.lines, input.hunkIndex);
    if (!["stage", "unstage", "revert"].includes(input.action)) {
      throw new WorkspaceGitReviewError("A Review action is required.", "invalid");
    }
    if (this.#isRemote(workspaceId)) {
      if (input.target === "lines") throw new WorkspaceGitReviewError("Line actions require a local workspace.", "unsupported");
      assertCurrent?.();
      return this.#remoteInvoke(workspaceId, "applyGitDiff", [input]);
    }
    const workspace = this.requireWorkspace(workspaceId);
    const assertAuthorized = () => {
      assertCurrent?.();
      if (!workspace.trusted || this.requireWorkspace(workspaceId) !== workspace) {
        throw new WorkspaceGitReviewError("The trusted Review workspace changed.", "stale");
      }
    };
    return this.#serializeGitMutation(async () => {
      assertAuthorized();
      await this.#requireGitRoot(workspace);
      await this.#assertGitReviewWriteAllowed(workspace);
      if (input.expectedRepositoryRevision.trim() === "") {
        throw new WorkspaceGitReviewError("A repository revision fence is required.", "invalid");
      }
      if (input.action === "revert" && input.confirmRevert !== true) {
        throw new WorkspaceGitReviewError("Reverting Review content requires explicit confirmation.", "invalid");
      }
      const requiredSource: WorkspaceGitMutableSource = input.action === "unstage" ? "staged" : "unstaged";
      if (input.source !== requiredSource) {
        throw new WorkspaceGitReviewError(`${input.action} cannot be applied to a ${input.source} diff.`, "invalid");
      }
      const path = canonicalGitRelativePath(input.path);
      const oldPath = input.oldPath === undefined || input.oldPath === "" ? undefined : canonicalGitRelativePath(input.oldPath);
      const current = await this.#readGitDiff(workspaceId, [], {});
      if (current.repositoryRevision !== input.expectedRepositoryRevision) {
        throw new WorkspaceGitReviewError("Workspace diff is stale; refresh Review and retry.", "stale");
      }
      const layer = input.source === "staged" ? "index" : "workingTree";
      const ignoreWhitespace = input.target !== "file" && input.ignoreWhitespace === true;
      const raw = await this.#readLayerDiff(workspace, layer, uniquePaths(oldPath, path), { ignoreWhitespace, binaryPatch: true, mutation: true });
      const untracked = raw === "" && input.source === "unstaged";
      const discardOrAdd = async () => {
        if (oldPath !== undefined && oldPath !== path) throw new WorkspaceGitReviewError("The original Review path changed.", "stale");
        await this.#applyUntrackedFileMutation(workspace, input.action, path, input.expectedRepositoryRevision, assertAuthorized);
        return (await this.#readGitDiff(workspaceId, [], {})).repositoryRevision;
      };
      if (untracked && input.target === "file") return discardOrAdd();
      const bytes = Buffer.from(untracked ? await this.#readUntrackedDiff(workspace, [path], ignoreWhitespace, true) : raw, "latin1");
      const filePatch = selectDiffFilePatch(bytes.toString("utf8"), path);
      assertReviewFileIdentity(current[layer], filePatch, path, oldPath);
      const reverse = input.action !== "stage";
      let patch: Buffer = bytes;
      const applyArgs = ["apply", "--whitespace=nowarn"];
      if (input.target !== "file") {
        const oldOid = ignoreWhitespace && !reverse ? /^index ([a-f0-9]+)\.\./mu.exec(filePatch)?.[1] : undefined;
        const oldBlob = oldOid && !/^0+$/u.test(oldOid) ? await this.#readReviewIndexContext(workspace, oldOid) : undefined;
        const selected = selectedReviewPatch(bytes, path, input.lines ?? input.hunkIndex!, reverse, oldBlob);
        if (untracked && reverse && selected.full) return discardOrAdd();
        patch = selected.patch;
        applyArgs.push("--unidiff-zero");
      }
      if (input.action !== "revert") applyArgs.push("--cached");
      if (reverse) applyArgs.push("--reverse");
      await this.#assertGitReviewWriteAllowed(workspace);
      if ((await this.#readGitDiff(workspaceId, [], {})).repositoryRevision !== input.expectedRepositoryRevision) {
        throw new WorkspaceGitReviewError("The Review content changed before application.", "stale");
      }
      assertAuthorized();
      try {
        // `git apply` validates the complete patch before updating either the
        // index or worktree; it does not partially apply without `--reject`.
        await runProcess(this.#gitExecutable, [...applyArgs, "-"], workspace.root, 20_000, 4 * 1024 * 1024, new Set([0]), patch);
      } catch (error) {
        throw new WorkspaceGitReviewError("Git could not apply the confirmed Review change.", "apply_failed");
      }
      return (await this.#readGitDiff(workspaceId, [], {})).repositoryRevision;
    });
  }

  async commitGitReview(
    workspaceId: string,
    input: { readonly message: string; readonly expectedRepositoryRevision: string; readonly includeUnstaged?: boolean }
  ): Promise<WorkspaceGitCommitResult> {
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "commitGitReview", [input]);
    }
    return this.#serializeGitMutation(async () => {
      const workspace = this.requireWorkspace(workspaceId);
      await this.#requireGitRoot(workspace);
      await this.#assertGitReviewWriteAllowed(workspace);
      const message = validateGitCommitMessage(input.message);
      if (input.expectedRepositoryRevision.trim() === "") {
        throw new WorkspaceGitReviewError("A repository revision fence is required.", "invalid");
      }
      const before = await this.#readGitDiff(workspaceId, [], {});
      if (before.repositoryRevision !== input.expectedRepositoryRevision) {
        throw new WorkspaceGitReviewError("Workspace diff is stale; refresh Review and retry.", "stale");
      }
      if (input.includeUnstaged === true) {
        try {
          await runProcess(this.#gitExecutable, ["add", "-A", "--", ":/"], workspace.root, 120_000, 4 * 1024 * 1024);
        } catch {
          throw new WorkspaceGitReviewError("Git could not stage the confirmed workspace changes.", "apply_failed");
        }
      } else if (before.index === "") {
        throw new WorkspaceGitReviewError("There are no staged changes to commit.", "invalid");
      }
      try {
        await runProcess(this.#gitExecutable, ["commit", "-F", "-"], workspace.root, 120_000, 4 * 1024 * 1024,
          new Set([0]), message, "git-write");
      } catch {
        throw new WorkspaceGitReviewError("Git commit failed.", "apply_failed");
      }
      const headRevision = await this.#requireHeadRevision(workspace);
      const after = await this.#readGitDiff(workspaceId, [], {});
      return {
        previousRepositoryRevision: before.repositoryRevision,
        repositoryRevision: after.repositoryRevision,
        headRevision
      };
    });
  }

  async pushGitReview(
    workspaceId: string,
    input: {
      readonly remote: string;
      readonly remoteRef: string;
      readonly expectedRepositoryRevision: string;
      readonly expectedHeadRevision: string;
      readonly confirmForceWithLease?: boolean;
      readonly expectedRemoteOid?: string;
    }
  ): Promise<WorkspaceGitPushResult> {
    if (this.#isRemote(workspaceId)) {
      return this.#remoteInvoke(workspaceId, "pushGitReview", [input]);
    }
    return this.#serializeGitMutation(async () => {
      const workspace = this.requireWorkspace(workspaceId);
      await this.#requireGitRoot(workspace);
      await this.#assertGitReviewWriteAllowed(workspace);
      const git = this.#runReviewGit(workspace);
      const remote = validateGitRemoteName(input.remote);
      const remoteRef = await validateGitRemoteRef(git, input.remoteRef);
      if (input.expectedRepositoryRevision.trim() === "" || !isImmutableGitObjectId(input.expectedHeadRevision)) {
        throw new WorkspaceGitReviewError("Repository and HEAD revision fences are required.", "invalid");
      }
      const before = await this.#readGitDiff(workspaceId, [], {});
      const headRevision = await this.#requireHeadRevision(workspace);
      const branch = await this.#requireCurrentBranch(workspace);
      if (before.repositoryRevision !== input.expectedRepositoryRevision || headRevision !== input.expectedHeadRevision) {
        throw new WorkspaceGitReviewError("Workspace branch is stale; refresh Review and retry.", "stale");
      }
      await this.#assertPushRemoteIsCredentialSafe(workspace, remote);
      if (input.confirmForceWithLease === true) {
        const expectedRemoteOid = input.expectedRemoteOid?.trim() ?? "";
        if (!isImmutableGitObjectId(expectedRemoteOid)) {
          throw new WorkspaceGitReviewError("An immutable remote lease revision is required.", "invalid");
        }
        const remoteOid = await readRemoteReviewRefOid(git, remote, remoteRef);
        if (remoteOid !== expectedRemoteOid) {
          throw new WorkspaceGitReviewError("The remote branch changed after confirmation; refresh and retry.", "lease_expired");
        }
        const counts = await readRemoteReviewAheadBehind(git, remote, remoteRef, headRevision, remoteOid);
        if (counts.ahead === 0) {
          throw new WorkspaceGitReviewError("The local branch has no new commits to push.", "invalid");
        }
        const forced = await runProcess(
          this.#gitExecutable,
          [
            "push",
            "--porcelain",
            `--force-with-lease=${remoteRef}:${expectedRemoteOid}`,
            remote,
            `${headRevision}:${remoteRef}`
          ],
          workspace.root,
          120_000,
          4 * 1024 * 1024,
          new Set([0, 1, 128]), undefined, "git-write"
        );
        if (forced.exitCode !== 0) {
          if (isForceLeaseRejection(forced)) {
            throw new WorkspaceGitReviewError("The remote branch changed after confirmation; refresh and retry.", "lease_expired");
          }
          throw new WorkspaceGitReviewError("Git push failed.", "apply_failed");
        }
      } else {
        if ((input.expectedRemoteOid ?? "").trim() !== "") {
          throw new WorkspaceGitReviewError("A remote lease revision is only valid with force-with-lease confirmation.", "invalid");
        }
        const setUpstream = await readConfiguredGitUpstream(git, branch) === undefined;
        const pushed = await runProcess(
          this.#gitExecutable,
          ["push", "--porcelain", remote, `${headRevision}:${remoteRef}`],
          workspace.root,
          120_000,
          4 * 1024 * 1024,
          new Set([0, 1, 128]), undefined, "git-write"
        );
        if (pushed.exitCode !== 0) {
          if (!isNonFastForwardRejection(pushed)) {
            throw new WorkspaceGitReviewError("Git push failed.", "apply_failed");
          }
          const remoteOid = await readRemoteReviewRefOid(git, remote, remoteRef);
          const counts = await readRemoteReviewAheadBehind(git, remote, remoteRef, headRevision, remoteOid);
          if (counts.ahead === 0) {
            throw new WorkspaceGitReviewError("The local branch has no new commits to push.", "invalid");
          }
          return {
            kind: "needs_force",
            repositoryRevision: before.repositoryRevision,
            headRevision,
            remote,
            remoteRef,
            remoteOid,
            ahead: counts.ahead,
            behind: Math.max(counts.behind, 1)
          };
        }
        if (setUpstream) await recordReviewPushUpstream(git, branch, headRevision, remote, remoteRef);
      }
      const after = await this.#readGitDiff(workspaceId, [], {});
      return { kind: "pushed", repositoryRevision: after.repositoryRevision, headRevision, remote, remoteRef };
    });
  }

  async #readGitReviewDiff(
    workspaceId: string,
    input: WorkspaceGitReviewDiffInput
  ): Promise<WorkspaceGitDiff> {
    const workspace = this.requireWorkspace(workspaceId);
    await this.#requireGitRoot(workspace);
    const paths = (input.paths ?? []).map(canonicalGitRelativePath);
    if (input.source === "staged" || input.source === "unstaged") {
      if ((input.sourceRevision ?? "").trim() !== "") {
        throw new WorkspaceGitReviewError("Mutable Review sources do not accept a source revision.", "invalid");
      }
      const layers = await this.#readGitDiff(workspaceId, paths, { ignoreWhitespace: input.ignoreWhitespace });
      return {
        index: input.source === "staged" ? layers.index : "",
        workingTree: input.source === "unstaged" ? layers.workingTree : "",
        comparison: "",
        ...(layers.truncated === true ? { truncated: true } : {}),
        repositoryRevision: layers.repositoryRevision,
        ...(layers.headRevision === undefined ? {} : { headRevision: layers.headRevision }),
        source: input.source
      };
    }

    const selected = input.sourceRevision?.trim() ?? "";
    if (input.source === "commit") {
      if (selected === "") throw new WorkspaceGitReviewError("A commit Review source revision is required.", "invalid");
      const commitOid = await this.#resolveGitCommit(workspace, selected, "source");
      const parentOid = await this.#readCommitFirstParent(workspace, commitOid);
      const comparison = await this.#readCommitDiff(
        workspace,
        parentOid,
        commitOid,
        paths,
        input.ignoreWhitespace === true
      );
      // Preview reads use the complete comparison even when the UI filters its patch.
      const fenceComparison = paths.length === 0 && input.ignoreWhitespace !== true
        ? comparison
        : await this.#readCommitDiff(workspace, parentOid, commitOid, [], false);
      return {
        index: "",
        workingTree: "",
        comparison,
        repositoryRevision: createHash("sha256")
          .update(`commit\0${parentOid ?? "empty"}\0${commitOid}\0${fenceComparison}`)
          .digest("hex"),
        ...(parentOid === undefined ? {} : { baseRevision: parentOid }),
        headRevision: commitOid,
        ...(parentOid === undefined ? {} : { mergeBaseRevision: parentOid }),
        source: "commit",
        sourceRevision: commitOid
      };
    }

    const base = selected === ""
      ? await this.#resolveDefaultBranchBase(workspace)
      : await this.#resolveBranchBaseOrDefault(workspace, selected);
    const baseOid = base.oid;
    const headOid = await this.#requireHeadRevision(workspace);
    const mergeBaseOid = await this.#readMergeBase(workspace, baseOid, headOid);
    const comparison = await this.#readComparisonDiff(workspace, mergeBaseOid, headOid, paths, input.ignoreWhitespace === true);
    const fenceComparison = paths.length === 0 && input.ignoreWhitespace !== true
      ? comparison
      : await this.#readComparisonDiff(workspace, mergeBaseOid, headOid, [], false);
    return {
      index: "",
      workingTree: "",
      comparison,
      repositoryRevision: createHash("sha256")
        .update(`branch\0${baseOid}\0${headOid}\0${mergeBaseOid}\0${fenceComparison}`)
        .digest("hex"),
      baseRevision: baseOid,
      headRevision: headOid,
      mergeBaseRevision: mergeBaseOid,
      source: "branch",
      sourceRevision: baseOid,
      ...(selected === "" ? {} : { requestedBaseRef: selected }),
      resolvedBaseRef: base.ref,
      ...(base.warning === undefined ? {} : { branchBaseWarning: base.warning })
    };
  }

  #assertReviewFence(
    current: WorkspaceGitDiff,
    expectedRepositoryRevision: string | undefined,
    expectedMergeBaseRevision: string | undefined,
    required: boolean
  ): void {
    const repositoryFence = expectedRepositoryRevision?.trim() ?? "";
    if (required && repositoryFence === "") {
      throw new WorkspaceGitReviewError("A repository revision fence is required.", "invalid");
    }
    if (repositoryFence !== "" && repositoryFence !== current.repositoryRevision) {
      throw new WorkspaceGitReviewError("Workspace diff is stale; refresh Review and retry.", "stale");
    }
    const mergeBaseFence = expectedMergeBaseRevision?.trim() ?? "";
    if (current.source === "branch" && repositoryFence !== "") {
      if (mergeBaseFence === "") {
        throw new WorkspaceGitReviewError("A branch merge-base revision fence is required.", "invalid");
      }
      if (mergeBaseFence !== current.mergeBaseRevision) {
        throw new WorkspaceGitReviewError("Workspace branch comparison is stale; refresh Review and retry.", "stale");
      }
    } else if (mergeBaseFence !== "" && mergeBaseFence !== current.mergeBaseRevision) {
      throw new WorkspaceGitReviewError("Workspace comparison is stale; refresh Review and retry.", "stale");
    }
  }

  #assertSameReviewFence(before: WorkspaceGitDiff, after: WorkspaceGitDiff): void {
    if (
      before.repositoryRevision !== after.repositoryRevision ||
      before.mergeBaseRevision !== after.mergeBaseRevision ||
      before.headRevision !== after.headRevision ||
      before.sourceRevision !== after.sourceRevision
    ) {
      throw new WorkspaceGitReviewError("Workspace diff changed while it was being read.", "stale");
    }
  }

  async #readComparisonDiff(
    workspace: WorkspaceRegistration,
    baseOid: string,
    headOid: string,
    paths: readonly string[],
    ignoreWhitespace: boolean
  ): Promise<string> {
    return readReviewPatch([
      "diff", ...(ignoreWhitespace ? ["--ignore-all-space"] : []),
      "--no-ext-diff", "--no-color", "--binary", "--find-renames", baseOid, headOid
    ], paths, literalGitPathspec, async args =>
      (await runProcess(this.#gitExecutable, args, workspace.root, 30_000, 32 * 1024 * 1024)).stdout);
  }

  async #readCommitDiff(
    workspace: WorkspaceRegistration,
    parentOid: string | undefined,
    commitOid: string,
    paths: readonly string[],
    ignoreWhitespace: boolean
  ): Promise<string> {
    if (parentOid !== undefined) {
      return this.#readComparisonDiff(workspace, parentOid, commitOid, paths, ignoreWhitespace);
    }
    return (await runProcess(
      this.#gitExecutable,
      [
        "diff-tree",
        "--root",
        "--no-commit-id",
        "-r",
        "-p",
        ...(ignoreWhitespace ? ["--ignore-all-space"] : []),
        "--no-ext-diff",
        "--no-color",
        "--binary",
        "--find-renames",
        commitOid,
        "--",
        ...paths.map(literalGitPathspec)
      ],
      workspace.root,
      30_000,
      32 * 1024 * 1024
    )).stdout;
  }

  async #readCommitFirstParent(workspace: WorkspaceRegistration, commitOid: string): Promise<string | undefined> {
    const parents = await runProcess(
      this.#gitExecutable,
      ["rev-list", "--parents", "-n", "1", commitOid],
      workspace.root,
      10_000,
      1024 * 1024
    );
    const values = parents.stdout.trim().split(/\s+/u).filter(Boolean);
    const parent = values[1];
    if (parent === undefined) return undefined;
    if (!isImmutableGitObjectId(parent)) throw new WorkspaceGitReviewError("The selected commit parent is invalid.", "unsupported");
    return parent;
  }

  async #readMergeBase(workspace: WorkspaceRegistration, baseOid: string, headOid: string): Promise<string> {
    const result = await runProcess(
      this.#gitExecutable,
      ["merge-base", baseOid, headOid],
      workspace.root,
      10_000,
      1024 * 1024,
      new Set([0, 1])
    );
    const mergeBase = result.stdout.trim();
    if (result.exitCode !== 0 || !isImmutableGitObjectId(mergeBase)) {
      throw new WorkspaceGitReviewError("The selected branch has no valid merge base.", "invalid");
    }
    return mergeBase;
  }

  async #requireHeadRevision(workspace: WorkspaceRegistration): Promise<string> {
    const result = await runProcess(
      this.#gitExecutable,
      ["rev-parse", "--verify", "HEAD^{commit}"],
      workspace.root,
      10_000,
      1024 * 1024,
      new Set([0, 128])
    );
    const oid = result.stdout.trim();
    if (result.exitCode !== 0 || !isImmutableGitObjectId(oid)) {
      throw new WorkspaceGitReviewError("The workspace has no current commit.", "unsupported");
    }
    return oid;
  }

  async #requireCurrentBranch(workspace: WorkspaceRegistration): Promise<string> {
    const result = await runProcess(
      this.#gitExecutable,
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      workspace.root,
      10_000,
      1024 * 1024,
      new Set([0, 1, 128])
    );
    const branch = result.stdout.trim();
    if (result.exitCode !== 0 || branch === "") {
      throw new WorkspaceGitReviewError("Review push requires a current local branch.", "unsupported");
    }
    return branch;
  }

  #runReviewGit(workspace: WorkspaceRegistration): ReviewGitRunner {
    return (args, timeoutMs, maximumBytes, accepted) =>
      runProcess(this.#gitExecutable, args, workspace.root, timeoutMs, maximumBytes, accepted);
  }

  /** Reads the three object identities for a clean, initialized staged submodule update. */
  async readStagedGitlink(workspaceId: string, relativePath: string, parentHead: string): Promise<{
    readonly headOid: string; readonly indexOid: string; readonly checkoutOid: string;
  }> {
    await this.#gitMutationTail;
    const workspace = this.requireWorkspace(workspaceId);
    if (!workspace.trusted || workspace.remote !== undefined) throw new WorkspaceGitReviewError("This workspace cannot read a local submodule.", "unsupported");
    await this.#requireGitRoot(workspace);
    const path = canonicalGitRelativePath(relativePath);
    const subRoot = resolve(workspace.root, ...path.split("/"));
    if (!(await lstat(subRoot)).isDirectory() || await realpath(subRoot) !== subRoot) {
      throw new WorkspaceGitReviewError("The selected submodule directory is unavailable.", "unsupported");
    }
    const [headOid, indexOid] = await Promise.all([
      this.#readTreeObjectOid(workspace, parentHead, path, "commit"),
      this.#readIndexObjectOid(workspace, path, "commit")
    ]);
    if (!headOid || !indexOid || headOid === indexOid) throw new WorkspaceGitReviewError("The selected submodule update is unavailable.", "unsupported");
    const git = async (cwd: string, args: readonly string[]) => (await runProcess(this.#gitExecutable, args, cwd, 10_000, 2 * 1024 * 1024)).stdout.trim();
    const parentGitDir = await realpath(await git(workspace.root, ["rev-parse", "--absolute-git-dir"]));
    const subGitDir = await realpath(await git(subRoot, ["rev-parse", "--absolute-git-dir"]));
    if (!isWithin(subGitDir, resolve(parentGitDir, "modules"))
      || await realpath(await git(subRoot, ["rev-parse", "--show-toplevel"])) !== subRoot) {
      throw new WorkspaceGitReviewError("The selected directory is not an initialized submodule of this workspace.", "unsupported");
    }
    const readCheckout = () => git(subRoot, ["rev-parse", "--verify", "HEAD^{commit}"]);
    const checkoutOid = await readCheckout();
    const status = await git(subRoot, ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=none"]);
    if (status !== "" || checkoutOid !== indexOid || await readCheckout() !== checkoutOid) {
      throw new WorkspaceGitReviewError("The selected submodule checkout does not match the staged commit.", "stale");
    }
    return { headOid, indexOid, checkoutOid };
  }

  async #readIndexObjectOid(workspace: WorkspaceRegistration, path: string, type: "blob" | "commit" = "blob"): Promise<string | undefined> {
    const result = await runProcess(
      this.#gitExecutable,
      ["ls-files", "--stage", "-z", "--", literalGitPathspec(path)],
      workspace.root,
      10_000,
      2 * 1024 * 1024
    );
    const records = result.stdout.split("\0").filter(Boolean);
    if (records.length === 0) return undefined;
    if (records.length !== 1) throw new WorkspaceGitReviewError("Conflicted index entries cannot be previewed.", "unsupported");
    const tab = records[0]!.indexOf("\t");
    const fields = records[0]!.slice(0, tab).trim().split(/\s+/u);
    const listedPath = tab < 0 ? "" : records[0]!.slice(tab + 1);
    const validMode = type === "blob" ? isRegularGitMode(fields[0] ?? "") : fields[0] === "160000";
    if (fields.length !== 3 || fields[2] !== "0" || !validMode || listedPath !== path) {
      throw new WorkspaceGitReviewError(type === "blob" ? "The selected index entry is not a regular file." : "The selected index entry is not a submodule.", "unsupported");
    }
    const oid = fields[1] ?? "";
    if (!isImmutableGitObjectId(oid)) throw new WorkspaceGitReviewError("The selected index object is invalid.", "unsupported");
    return oid;
  }

  async #readTreeObjectOid(workspace: WorkspaceRegistration, treeish: string, path: string, type: "blob" | "commit" = "blob"): Promise<string | undefined> {
    if (!isImmutableGitObjectId(treeish)) throw new WorkspaceGitReviewError("An immutable tree revision is required.", "invalid");
    const result = await runProcess(
      this.#gitExecutable,
      ["ls-tree", "-z", treeish, "--", literalGitPathspec(path)],
      workspace.root,
      10_000,
      2 * 1024 * 1024
    );
    const records = result.stdout.split("\0").filter(Boolean);
    if (records.length === 0) return undefined;
    if (records.length !== 1) throw new WorkspaceGitReviewError("The selected tree entry is ambiguous.", "unsupported");
    const tab = records[0]!.indexOf("\t");
    const fields = records[0]!.slice(0, tab).trim().split(/\s+/u);
    const listedPath = tab < 0 ? "" : records[0]!.slice(tab + 1);
    const validMode = type === "blob" ? isRegularGitMode(fields[0] ?? "") : fields[0] === "160000";
    if (fields.length !== 3 || fields[1] !== type || !validMode || listedPath !== path) {
      throw new WorkspaceGitReviewError(type === "blob" ? "The selected tree entry is not a regular file." : "The selected tree entry is not a submodule.", "unsupported");
    }
    const oid = fields[2] ?? "";
    if (!isImmutableGitObjectId(oid)) throw new WorkspaceGitReviewError("The selected tree object is invalid.", "unsupported");
    return oid;
  }

  async #readGitBlobPrefix(workspace: WorkspaceRegistration, oid: string, maximumBytes: number): Promise<Buffer> {
    if (!isImmutableGitObjectId(oid)) throw new WorkspaceGitReviewError("The selected Git object is invalid.", "invalid");
    return (await runProcessBufferPrefix(
      this.#gitExecutable,
      ["cat-file", "blob", "--end-of-options", oid],
      workspace.root,
      20_000,
      maximumBytes
    )).stdout;
  }

  async #readGitImageBlob(workspace: WorkspaceRegistration, oid: string, path: string): Promise<WorkspaceGitImageSide> {
    const mediaType = imageMediaType(path);
    if (mediaType === undefined) return missingImageSide(path);
    const sizeResult = await runProcess(
      this.#gitExecutable,
      ["cat-file", "-s", "--end-of-options", oid],
      workspace.root,
      10_000,
      1024 * 1024
    );
    const size = Number(sizeResult.stdout.trim());
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new WorkspaceGitReviewError("The selected image object has an invalid size.", "unsupported");
    }
    if (size > WORKSPACE_GIT_IMAGE_MAXIMUM_BYTES) {
      return { present: true, tooLarge: true, path, mediaType };
    }
    const bytes = await this.#readGitBlobPrefix(workspace, oid, WORKSPACE_GIT_IMAGE_MAXIMUM_BYTES + 1);
    if (bytes.byteLength > WORKSPACE_GIT_IMAGE_MAXIMUM_BYTES) {
      return { present: true, tooLarge: true, path, mediaType };
    }
    return { present: true, tooLarge: false, path, mediaType, bytes };
  }

  async #readIndexImageSide(workspace: WorkspaceRegistration, path: string): Promise<WorkspaceGitImageSide> {
    const mediaType = imageMediaType(path);
    if (mediaType === undefined) return missingImageSide(path);
    const oid = await this.#readIndexObjectOid(workspace, path);
    return oid === undefined ? missingImageSide(path, mediaType) : this.#readGitImageBlob(workspace, oid, path);
  }

  async #readTreeImageSide(workspace: WorkspaceRegistration, treeish: string, path: string): Promise<WorkspaceGitImageSide> {
    const mediaType = imageMediaType(path);
    if (mediaType === undefined) return missingImageSide(path);
    const oid = await this.#readTreeObjectOid(workspace, treeish, path);
    return oid === undefined ? missingImageSide(path, mediaType) : this.#readGitImageBlob(workspace, oid, path);
  }

  async #readWorktreeImageSide(workspace: WorkspaceRegistration, path: string): Promise<WorkspaceGitImageSide> {
    const mediaType = imageMediaType(path);
    if (mediaType === undefined) return missingImageSide(path);
    const resolved = await this.#resolveGitWorktreeFile(workspace, path, { allowMissing: true });
    if (resolved === undefined) return missingImageSide(path, mediaType);
    if (resolved.info.size > WORKSPACE_GIT_IMAGE_MAXIMUM_BYTES) {
      return { present: true, tooLarge: true, path, mediaType };
    }
    const bytes = await this.#readWorktreeFilePrefix(workspace, path, WORKSPACE_GIT_IMAGE_MAXIMUM_BYTES + 1);
    if (bytes.byteLength > WORKSPACE_GIT_IMAGE_MAXIMUM_BYTES) {
      return { present: true, tooLarge: true, path, mediaType };
    }
    return { present: true, tooLarge: false, path, mediaType, bytes };
  }

  async #readWorktreeFilePrefix(workspace: WorkspaceRegistration, path: string, maximumBytes: number): Promise<Buffer> {
    const resolved = await this.#resolveGitWorktreeFile(workspace, path);
    if (resolved === undefined) throw new WorkspaceGitReviewError("The selected workspace file is unavailable.", "unsupported");
    const handle = await open(resolved.absolute, "r");
    try {
      const before = await handle.stat();
      if (!sameFileState(before, resolved.info)) {
        throw new WorkspaceGitReviewError("Workspace file changed while it was being read.", "stale");
      }
      const bytes = await readFileHandlePrefix(handle, Math.min(maximumBytes, before.size + 1));
      const after = await handle.stat();
      if (!sameFileState(before, after)) {
        throw new WorkspaceGitReviewError("Workspace file changed while it was being read.", "stale");
      }
      return bytes;
    } finally {
      await handle.close();
    }
  }

  async #resolveGitWorktreeFile(
    workspace: WorkspaceRegistration,
    path: string,
    options: { readonly allowMissing?: boolean; readonly allowLeafLink?: boolean } = {}
  ): Promise<{ readonly absolute: string; readonly info: Stats; readonly linkTarget?: Buffer } | undefined> {
    const canonical = canonicalGitRelativePath(path);
    const absolute = resolve(workspace.root, ...canonical.split("/"));
    let current = workspace.root;
    let targetInfo: Stats | undefined;
    try {
      const parts = canonical.split("/");
      for (let index = 0; index < parts.length; index += 1) {
        current = resolve(current, parts[index]!);
        const info = await lstat(current);
        if (info.isSymbolicLink()) {
          if (index < parts.length - 1 || options.allowLeafLink !== true) {
            throw new WorkspaceGitReviewError("This Review action does not support symbolic links.", "unsupported");
          }
          const parent = dirname(absolute);
          if (await realpath(parent) !== parent) {
            throw new WorkspaceGitReviewError("Workspace Review path is not canonical.", "invalid");
          }
          const linkTarget = await readlink(absolute, { encoding: "buffer" });
          if (!sameFileState(info, await lstat(absolute))) {
            throw new WorkspaceGitReviewError("The symbolic link changed while Review was reading it.", "stale");
          }
          return { absolute, info, linkTarget };
        }
        if (index < parts.length - 1 && !info.isDirectory()) {
          throw new WorkspaceGitReviewError("Workspace Review path parent is not a directory.", "unsupported");
        }
        if (index === parts.length - 1) targetInfo = info;
      }
      const real = await realpath(absolute);
      if (!isWithin(real, workspace.root) || toSlash(relative(workspace.root, real)) !== canonical) {
        throw new WorkspaceGitReviewError("Workspace Review path is not canonical.", "invalid");
      }
    } catch (error) {
      if (error instanceof WorkspaceGitReviewError) throw error;
      if (options.allowMissing === true && isMissingFilesystemError(error)) return undefined;
      throw new WorkspaceGitReviewError("The selected workspace file is unavailable.", "unsupported");
    }
    if (targetInfo === undefined || !targetInfo.isFile() || targetInfo.isSymbolicLink()) {
      throw new WorkspaceGitReviewError("Review file actions require a regular file.", "unsupported");
    }
    return { absolute, info: targetInfo };
  }

  async #readReviewIndexContext(workspace: WorkspaceRegistration, oid: string): Promise<Buffer> {
    if (!isImmutableGitObjectId(oid)) throw new WorkspaceGitReviewError("The Review index object is invalid.", "stale");
    const result = await runProcess(this.#gitExecutable, ["cat-file", "-s", "--end-of-options", oid], workspace.root, 10_000, 1024);
    const size = Number(result.stdout.trim());
    if (!Number.isSafeInteger(size) || size < 0 || size > 4 * 1024 * 1024) {
      throw new WorkspaceGitReviewError("This index object requires a whole-file Review action.", "unsupported");
    }
    if (size === 0) return Buffer.alloc(0);
    const contents = await this.#readGitBlobPrefix(workspace, oid, size);
    if (contents.length !== size) throw new WorkspaceGitReviewError("The Review index object changed.", "stale");
    return contents;
  }

  async #applyUntrackedFileMutation(
    workspace: WorkspaceRegistration,
    action: WorkspaceGitDiffAction,
    path: string,
    expectedRevision: string,
    assertAuthorized: () => void
  ): Promise<void> {
    if (action === "unstage") {
      throw new WorkspaceGitReviewError("The selected staged file diff is stale.", "stale");
    }
    const status = await runProcess(
      this.#gitExecutable,
      ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", literalGitPathspec(path)],
      workspace.root,
      20_000,
      2 * 1024 * 1024
    );
    const records = status.stdout.split("\0").filter(Boolean);
    if (records.length !== 1 || records[0] !== `?? ${path}`) {
      throw new WorkspaceGitReviewError("The selected file diff is stale or unsupported.", "stale");
    }
    const resolved = await this.#resolveGitWorktreeFile(workspace, path, { allowLeafLink: action === "stage" && process.platform !== "win32" });
    if (resolved === undefined) throw new WorkspaceGitReviewError("The selected file is unavailable.", "stale");
    if (resolved.linkTarget !== undefined) {
      try {
        const linkText = new TextDecoder("utf-8", { fatal: true }).decode(resolved.linkTarget);
        const target = resolve(dirname(resolved.absolute), canonicalGitRelativePath(linkText));
        const targetPath = canonicalWorkspaceMutationPath(toSlash(relative(workspace.root, target)));
        await this.#resolveGitWorktreeFile(workspace, targetPath);
      } catch {
        throw new WorkspaceGitReviewError("Review can stage only symbolic links to regular files within the workspace.", "unsupported");
      }
      const current = await this.#resolveGitWorktreeFile(workspace, path, { allowLeafLink: true });
      if (current?.linkTarget === undefined || !current.linkTarget.equals(resolved.linkTarget) || !sameFileState(current.info, resolved.info)) {
        throw new WorkspaceGitReviewError("The selected symbolic link changed before staging.", "stale");
      }
    }
    if (action === "stage") {
      await this.#assertGitReviewWriteAllowed(workspace);
      if ((await this.#readGitDiff(workspace.id, [], {})).repositoryRevision !== expectedRevision) {
        throw new WorkspaceGitReviewError("The selected file changed before staging.", "stale");
      }
      assertAuthorized();
    }
    try {
      if (action === "stage") {
        await runProcess(this.#gitExecutable, ["add", "--", literalGitPathspec(path)], workspace.root, 20_000, 4 * 1024 * 1024);
      } else {
        const discarded = await discardReviewedFile(resolved.absolute, resolved.info, async () => {
          await this.#assertGitReviewWriteAllowed(workspace);
          const current = await this.#readGitDiff(workspace.id, [], {});
          const file = await this.#resolveGitWorktreeFile(workspace, path);
          if (current.repositoryRevision !== expectedRevision || !file || !sameFileState(file.info, resolved.info)) {
            throw new WorkspaceGitReviewError("The selected file changed before discard. Refresh Review and retry.", "stale");
          }
          assertAuthorized();
        });
        if (discarded === "changed") {
          throw new WorkspaceGitReviewError("The selected file or its directory changed before discard. Refresh Review and retry.", "stale");
        }
        if (discarded === "blocked") {
          throw new WorkspaceGitReviewError("Cannot discard this file. It is in use, read-only, or you do not have permission to delete it.", "apply_failed");
        }
        if (discarded !== "discarded") throw new Error("Discard failed.");
      }
    } catch (error) {
      if (error instanceof WorkspaceGitReviewError) throw error;
      throw new WorkspaceGitReviewError("Git could not apply the confirmed Review file change.", "apply_failed");
    }
  }

  async #assertPushRemoteIsCredentialSafe(workspace: WorkspaceRegistration, remote: string): Promise<void> {
    const remotes = await runProcess(this.#gitExecutable, ["remote"], workspace.root, 10_000, 1024 * 1024);
    if (!remotes.stdout.split(/\r?\n/u).map((value) => value.trim()).includes(remote)) {
      throw new WorkspaceGitReviewError("The selected push remote is not configured.", "invalid");
    }
    const urls = await runProcess(
      this.#gitExecutable,
      ["remote", "get-url", "--push", "--all", remote],
      workspace.root,
      10_000,
      2 * 1024 * 1024,
      new Set([0, 2, 128])
    );
    const values = urls.stdout.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean);
    if (urls.exitCode !== 0 || values.length === 0) {
      throw new WorkspaceGitReviewError("The selected push remote has no destination.", "invalid");
    }
    if (values.some(gitRemoteUrlContainsCredentials)) {
      throw new WorkspaceGitReviewError("Credential-bearing remote URLs are not supported by Review push.", "unsupported");
    }
  }

  async #readGitDiff(
    workspaceId: string,
    paths: readonly string[],
    options: { readonly baseRevision?: string; readonly headRevision?: string; readonly ignoreWhitespace?: boolean; readonly binaryPatch?: boolean }
  ): Promise<WorkspaceGitDiff> {
    const workspace = this.requireWorkspace(workspaceId);
    await this.#requireGitRoot(workspace);
    const canonicalPaths = paths.map(canonicalGitRelativePath);
    const base = options.baseRevision?.trim() ?? "";
    const head = options.headRevision?.trim() ?? "";
    if ((base === "") !== (head === "")) {
      throw new WorkspaceGitReviewError("Base and head refs must be provided together.", "invalid");
    }
    if (base !== "") {
      const baseOid = await this.#resolveGitCommit(workspace, base, "base");
      const headOid = await this.#resolveGitCommit(workspace, head, "head");
      const mergeBase = await runProcess(this.#gitExecutable, ["merge-base", baseOid, headOid], workspace.root, 10_000, 1024 * 1024);
      const mergeBaseOid = mergeBase.stdout.trim();
      if (!/^[0-9a-f]{40,64}$/iu.test(mergeBaseOid)) {
        throw new WorkspaceGitReviewError("The selected refs do not have a valid merge base.", "invalid");
      }
      const comparison = await this.#readComparisonDiff(workspace, mergeBaseOid, headOid, canonicalPaths, options.ignoreWhitespace === true);
      return {
        index: "",
        workingTree: "",
        comparison,
        repositoryRevision: createHash("sha256").update(`comparison\0${baseOid}\0${headOid}\0${mergeBaseOid}\0${comparison}`).digest("hex"),
        baseRevision: baseOid,
        headRevision: headOid,
        mergeBaseRevision: mergeBaseOid
      };
    }
    // Review and its write fence only need object IDs for binary changes.
    const [fullIndex, fullTrackedWorkingTree, fullUntrackedWorkingTree, status, headResult] = await Promise.all([
      this.#readLayerDiff(workspace, "index", []),
      this.#readLayerDiff(workspace, "workingTree", []),
      this.#readUntrackedDiff(workspace, [], false),
      runProcess(this.#gitExecutable, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], workspace.root, 20_000, 16 * 1024 * 1024),
      runProcess(this.#gitExecutable, ["rev-parse", "--verify", "HEAD^{commit}"], workspace.root, 10_000, 1024 * 1024, new Set([0, 128]))
    ]);
    const useFullPaths = canonicalPaths.length === 0 && options.ignoreWhitespace !== true;
    const useTrackedSummary = useFullPaths && options.binaryPatch !== true;
    const index = useTrackedSummary
      ? fullIndex
      : await this.#readLayerDiff(workspace, "index", canonicalPaths, options);
    const trackedWorkingTree = useTrackedSummary
      ? fullTrackedWorkingTree
      : await this.#readLayerDiff(workspace, "workingTree", canonicalPaths, options);
    const untrackedWorkingTree = useFullPaths
      ? fullUntrackedWorkingTree
      : await this.#readUntrackedDiff(workspace, canonicalPaths, options.ignoreWhitespace === true);
    const headRevision = headResult.stdout.trim();
    return {
      index,
      workingTree: `${trackedWorkingTree}${untrackedWorkingTree}`,
      comparison: "",
      repositoryRevision: createHash("sha256")
        .update(`worktree\0${headRevision}\0${status.stdout}\0${fullIndex}\0${fullTrackedWorkingTree}${fullUntrackedWorkingTree}`)
        .digest("hex"),
      ...(isImmutableGitObjectId(headRevision) ? { headRevision } : {})
    };
  }

  async #readLayerDiff(
    workspace: WorkspaceRegistration,
    source: Exclude<WorkspaceGitDiffSource, "comparison">,
    paths: readonly string[],
    options: { readonly ignoreWhitespace?: boolean; readonly binaryPatch?: boolean; readonly mutation?: boolean } = {}
  ): Promise<string> {
    const args = [
      "diff",
      ...(options.ignoreWhitespace === true ? ["--ignore-all-space"] : []),
      ...(source === "index" ? ["--cached"] : []),
      "--no-ext-diff",
      "--no-color",
      "--full-index",
      ...(options.binaryPatch ? ["--binary"] : []),
      "--find-renames"
    ];
    const run = async (command: string[]) =>
      (await runProcess(this.#gitExecutable, command, workspace.root, 30_000, 32 * 1024 * 1024,
        undefined, undefined, "close", options.mutation ? "latin1" : "utf8")).stdout;
    return options.mutation === true
      ? run([...args, "--", ...paths.map(literalGitPathspec)])
      : readReviewPatch(args, paths, literalGitPathspec, run);
  }

  async #readUntrackedDiff(
    workspace: WorkspaceRegistration,
    paths: readonly string[],
    ignoreWhitespace: boolean,
    mutation = false
  ): Promise<string> {
    const listed = await runProcess(
      this.#gitExecutable,
      [
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        ...paths.map(literalGitPathspec)
      ],
      workspace.root,
      20_000,
      16 * 1024 * 1024
    );
    const untracked = listed.stdout.split("\0").filter((entry) => entry !== "" && !entry.endsWith("/")).map(canonicalGitRelativePath);
    const patches: string[] = [];
    let totalBytes = 0;
    for (const path of untracked) {
      let patch: string;
      const resolved = await this.#resolveGitWorktreeFile(workspace, path, { allowMissing: true, allowLeafLink: true }).catch((error: unknown) => {
        if (error instanceof WorkspaceGitReviewError && error.kind === "unsupported") return undefined;
        throw error;
      });
      if (resolved === undefined) {
        patch = syntheticUntrackedBinaryPatch(path, "0".repeat(40));
      } else if (resolved.linkTarget !== undefined || resolved.info.size > WORKSPACE_TEXT_FILE_MAXIMUM_BYTES) {
        const linkTarget = resolved.linkTarget;
        const hash = await runProcess(
          this.#gitExecutable,
          ["hash-object", "--no-filters", ...(linkTarget === undefined ? ["--", path] : ["--stdin"])],
          workspace.root,
          20_000,
          1024 * 1024,
          new Set([0, 128]),
          linkTarget
        );
        const oid = isImmutableGitObjectId(hash.stdout.trim()) ? hash.stdout.trim() : "0".repeat(40);
        patch = syntheticUntrackedBinaryPatch(path, oid, linkTarget === undefined ? "100644" : "120000");
      } else {
        const result = await runProcess(
          this.#gitExecutable,
          [
            "diff",
            "--no-index",
            "--full-index",
            ...(ignoreWhitespace ? ["--ignore-all-space"] : []),
            "--no-ext-diff",
            "--no-color",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--",
            "/dev/null",
            path
          ],
          workspace.root,
          20_000,
          8 * 1024 * 1024,
          new Set([0, 1]), undefined, "close", mutation ? "latin1" : "utf8"
        );
        patch = result.stdout;
        if (patch.includes(workspace.root)) {
          throw new WorkspaceGitReviewError("Git produced an unsafe untracked file diff.", "unsupported");
        }
      }
      totalBytes += Buffer.byteLength(patch, "utf8");
      if (totalBytes > 32 * 1024 * 1024) {
        throw new WorkspaceGitReviewError("Workspace Review diff exceeds its safe size limit.", "unsupported");
      }
      patches.push(patch.endsWith("\n") ? patch : `${patch}\n`);
    }
    return patches.join("");
  }

  async #resolveGitCommit(workspace: WorkspaceRegistration, value: string, label: "base" | "head" | "source"): Promise<string> {
    const oid = await this.#tryResolveGitCommit(workspace, value, label);
    if (oid === undefined) {
      throw new WorkspaceGitReviewError(`The ${label} ref does not resolve to a commit.`, "invalid");
    }
    return oid;
  }

  async #tryResolveGitCommit(workspace: WorkspaceRegistration, value: string, label: "base" | "head" | "source"): Promise<string | undefined> {
    if (!isSafeGitRevision(value, label !== "base")) {
      throw new WorkspaceGitReviewError(`The ${label} ref is invalid.`, "invalid");
    }
    if (value !== "HEAD" && !/^[0-9a-f]{40,64}$/iu.test(value)) {
      const checkArgs = value.startsWith("refs/")
        ? ["check-ref-format", value]
        : ["check-ref-format", "--branch", value];
      const checked = await runProcess(this.#gitExecutable, checkArgs, workspace.root, 10_000, 1024 * 1024, new Set([0, 1, 128]));
      if (checked.exitCode !== 0) throw new WorkspaceGitReviewError(`The ${label} ref is invalid.`, "invalid");
    }
    const result = await runProcess(
      this.#gitExecutable,
      ["rev-parse", "--verify", `${value}^{commit}`],
      workspace.root,
      10_000,
      1024 * 1024,
      new Set([0, 128])
    );
    const oid = result.stdout.trim();
    if (result.exitCode !== 0 || !/^[0-9a-f]{40,64}$/iu.test(oid)) {
      return undefined;
    }
    return oid;
  }

  async #resolveBranchBaseOrDefault(workspace: WorkspaceRegistration, requested: string): Promise<WorkspaceGitResolvedBranchBase> {
    const candidates = await this.#listBranchBaseCandidates(workspace);
    const resolved = candidates.find((candidate) =>
      candidate.ref === requested || (isImmutableGitObjectId(requested) && candidate.oid === requested)
    );
    if (resolved !== undefined) return resolved;
    const fallback = this.#pickDefaultBranchBase(candidates);
    return {
      ...fallback,
      warning: {
        kind: "requested_base_missing",
        requestedBaseRef: requested,
        resolvedBaseRef: fallback.ref
      }
    };
  }

  async #resolveDefaultBranchBase(workspace: WorkspaceRegistration): Promise<WorkspaceGitResolvedBranchBase> {
    return this.#pickDefaultBranchBase(await this.#listBranchBaseCandidates(workspace));
  }

  #pickDefaultBranchBase(candidates: readonly WorkspaceGitBranchBaseCandidate[]): WorkspaceGitBranchBaseCandidate {
    const candidate = candidates.find((item) => item.kind !== "upstream");
    if (candidate !== undefined) return candidate;
    throw new WorkspaceGitReviewError(
      "No safe default branch base is configured. Select an explicit base ref.",
      "unsupported"
    );
  }

  async #listBranchBaseCandidates(workspace: WorkspaceRegistration): Promise<readonly WorkspaceGitBranchBaseCandidate[]> {
    const [currentResult, upstreamResult, remoteDefaultResult, configuredDefaultResult, refsResult] = await Promise.all([
      runProcess(this.#gitExecutable, ["symbolic-ref", "--quiet", "--short", "HEAD"], workspace.root, 10_000, 1024 * 1024, new Set([0, 1, 128])),
      runProcess(this.#gitExecutable, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], workspace.root, 10_000, 1024 * 1024, new Set([0, 128])),
      runProcess(this.#gitExecutable, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], workspace.root, 10_000, 1024 * 1024, new Set([0, 1, 128])),
      runProcess(this.#gitExecutable, ["config", "--get", "init.defaultBranch"], workspace.root, 10_000, 1024 * 1024, new Set([0, 1, 128])),
      runProcess(
        this.#gitExecutable,
        ["for-each-ref", "--format=%(refname)%1f%(refname:short)%1f%(objectname)%00", "refs/heads", "refs/remotes"],
        workspace.root,
        20_000,
        16 * 1024 * 1024
      )
    ]);
    const currentBranch = currentResult.exitCode === 0 ? currentResult.stdout.trim() : "";
    const configuredDefault = configuredDefaultResult.exitCode === 0
      ? normalizeBranchCandidateRef(configuredDefaultResult.stdout)
      : undefined;
    const customDefault = configuredDefault === "main" || configuredDefault === "master" ? undefined : configuredDefault;
    const remoteDefaultFullRef = remoteDefaultResult.exitCode === 0 ? remoteDefaultResult.stdout.trim() : "";
    const remoteDefaultRef = normalizeBranchCandidateRef(remoteDefaultFullRef);
    const upstreamRef = upstreamResult.exitCode === 0 ? normalizeBranchCandidateRef(upstreamResult.stdout) : undefined;
    const byRef = new Map<string, WorkspaceGitBranchBaseCandidate>();
    const add = (candidate: WorkspaceGitBranchBaseCandidate): void => {
      if (candidate.ref === "" || !isSafeGitRevision(candidate.ref, false) || byRef.has(candidate.ref)) return;
      byRef.set(candidate.ref, candidate);
    };

    if (remoteDefaultRef !== undefined && remoteDefaultFullRef !== "") {
      const oid = await this.#tryResolveGitCommit(workspace, remoteDefaultFullRef, "source");
      if (oid !== undefined) add({ ref: remoteDefaultRef, oid, kind: "remote-default", ...(remoteNameFromRef(remoteDefaultRef) === undefined ? {} : { remote: remoteNameFromRef(remoteDefaultRef) }) });
    }
    for (const record of refsResult.stdout.split("\0").map((item) => item.trim()).filter(Boolean)) {
      const [fullRef = "", fallbackRef = "", oid = ""] = record.split("\x1f");
      const local = fullRef.startsWith("refs/heads/");
      const remote = fullRef.startsWith("refs/remotes/");
      if ((!local && !remote) || fullRef.endsWith("/HEAD") || !isImmutableGitObjectId(oid)) continue;
      const ref = local
        ? fullRef.slice("refs/heads/".length)
        : remote ? fullRef.slice("refs/remotes/".length) : fallbackRef;
      if (local && ref === currentBranch) continue;
      add({ ref, oid, kind: local ? "local" : "remote", ...(!local && remoteNameFromRef(ref) !== undefined ? { remote: remoteNameFromRef(ref) } : {}) });
    }

    const defaultRefs = new Set([
      remoteDefaultRef,
      "origin/main",
      "origin/master",
      customDefault === undefined ? undefined : `origin/${customDefault}`,
      "main",
      "master",
      customDefault
    ].filter((value): value is string => value !== undefined));
    if (upstreamRef !== undefined && !defaultRefs.has(upstreamRef)) {
      const existing = byRef.get(upstreamRef);
      if (existing !== undefined) byRef.set(upstreamRef, {
        ...existing, kind: "upstream", ...(existing.kind === "local" ? { isLocalUpstream: true } : {})
      });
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
    return [...byRef.values()].sort((left, right) => priority(left) - priority(right) || left.ref.localeCompare(right.ref));
  }

  async #markStaleRiskCandidates(
    workspace: WorkspaceRegistration,
    candidates: readonly WorkspaceGitBranchBaseCandidate[]
  ): Promise<readonly WorkspaceGitBranchBaseCandidate[]> {
    const byRef = new Map(candidates.map((candidate) => [candidate.ref, candidate]));
    const marked: WorkspaceGitBranchBaseCandidate[] = [];
    for (const candidate of candidates) {
      if (candidate.kind !== "local") {
        marked.push(candidate);
        continue;
      }
      const remote = byRef.get(`origin/${candidate.ref}`);
      if (remote === undefined || remote.oid === candidate.oid) {
        marked.push(candidate);
        continue;
      }
      const result = await runProcess(
        this.#gitExecutable,
        ["merge-base", "--is-ancestor", candidate.oid, remote.oid],
        workspace.root,
        10_000,
        1024 * 1024,
        new Set([0, 1, 128])
      ).catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
      marked.push(result.exitCode === 0 ? { ...candidate, isStaleRisk: true } : candidate);
    }
    return marked;
  }

  async #assertGitReviewWriteAllowed(workspace: WorkspaceRegistration): Promise<void> {
    const state = await this.#readGitReviewWriteState(workspace);
    if (state.disabledReasons.length === 0) return;
    throw new WorkspaceGitReviewError(
      `Git Review writes are unavailable while repository state is ${state.disabledReasons.join(", ")}.`,
      "unsupported"
    );
  }

  async #readGitReviewWriteState(workspace: WorkspaceRegistration): Promise<WorkspaceGitWriteState> {
    const [branchResult, headResult, unmergedResult, operationInProgress] = await Promise.all([
      runProcess(
        this.#gitExecutable,
        ["symbolic-ref", "--quiet", "--short", "HEAD"],
        workspace.root,
        10_000,
        1024 * 1024,
        new Set([0, 1, 128])
      ),
      runProcess(
        this.#gitExecutable,
        ["rev-parse", "--verify", "HEAD^{commit}"],
        workspace.root,
        10_000,
        1024 * 1024,
        new Set([0, 128])
      ),
      runProcess(
        this.#gitExecutable,
        ["ls-files", "--unmerged", "-z"],
        workspace.root,
        10_000,
        4 * 1024 * 1024
      ),
      this.#gitOperationInProgress(workspace)
    ]);
    const branch = branchResult.exitCode === 0 && branchResult.stdout.trim() !== ""
      ? branchResult.stdout.trim()
      : undefined;
    const head = headResult.exitCode === 0 && isImmutableGitObjectId(headResult.stdout.trim())
      ? headResult.stdout.trim()
      : undefined;
    const detachedHead = head !== undefined && branch === undefined;
    const unborn = head === undefined;
    const unmerged = unmergedResult.stdout !== "";
    const disabledReasons: WorkspaceGitWriteDisabledReason[] = [];
    if (detachedHead) disabledReasons.push("detached");
    if (unborn) disabledReasons.push("unborn");
    if (unmerged) disabledReasons.push("unmerged");
    if (operationInProgress) disabledReasons.push("in-progress");
    return {
      ...(branch === undefined ? {} : { branch }),
      ...(head === undefined ? {} : { head }),
      detachedHead,
      unborn,
      unmerged,
      operationInProgress,
      disabledReasons
    };
  }

  async #gitOperationInProgress(workspace: WorkspaceRegistration): Promise<boolean> {
    for (const marker of ["MERGE_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "SQUASH_MSG"] as const) {
      const result = await runProcess(
        this.#gitExecutable,
        ["rev-parse", "--git-path", marker],
        workspace.root,
        10_000,
        1024 * 1024,
        new Set([0, 128])
      );
      const value = result.stdout.trim();
      if (result.exitCode !== 0 || value === "") continue;
      const markerPath = isAbsolute(value) ? value : resolve(workspace.root, value);
      try {
        await lstat(markerPath);
        return true;
      } catch (error) {
        if (!isMissingFilesystemError(error)) {
          throw new WorkspaceGitReviewError("Git operation state could not be verified safely.", "unsupported");
        }
      }
    }
    return false;
  }

  async #requireGitRoot(workspace: WorkspaceRegistration): Promise<void> {
    const probe = await runProcess(this.#gitExecutable, ["rev-parse", "--show-toplevel"], workspace.root, 10_000, 1024 * 1024, new Set([0, 128]));
    if (probe.exitCode !== 0) throw new WorkspaceGitReviewError("Workspace is not a Git repository.", "unsupported");
    const topLevel = await realpath(probe.stdout.trim());
    if (!isWithin(topLevel, workspace.root)) {
      throw new WorkspaceGitReviewError("Detected Git repository extends outside the workspace boundary.", "unsupported");
    }
  }

  async #readWorkspacePreviewSnapshot(
    workspace: WorkspaceRegistration,
    resolved: WorkspaceResolvedPreviewFile,
    maximumBytes: number,
    request?: WorkspaceFileRequestAuthority
  ): Promise<{ readonly info: Stats; readonly bytes: Buffer }> {
    let handle: FileHandle;
    try {
      handle = await open(resolved.absolute, "r");
    } catch {
      throw new WorkspaceFilePreviewError("Workspace preview file could not be opened safely.", "read_failed");
    }
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.isSymbolicLink()) {
        throw new WorkspaceFilePreviewError("Workspace preview requires a regular file.", "unsupported");
      }
      if (!sameFileState(before, resolved.info)) {
        throw new WorkspaceFilePreviewError("Workspace preview file changed while it was being opened.", "stale");
      }
      request?.assertCurrent();
      const bytes = await readFileHandlePrefix(handle, maximumBytes);
      await this.#afterWorkspacePreviewRead?.({ workspaceId: workspace.id, path: resolved.path });
      const after = await handle.stat();
      const expectedLength = Math.min(before.size, maximumBytes);
      if (bytes.byteLength !== expectedLength || !sameFileState(before, after)) {
        throw new WorkspaceFilePreviewError("Workspace preview file changed while it was being read.", "stale");
      }

      let current: WorkspaceResolvedPreviewFile;
      try {
        current = await this.#resolveWorkspacePreviewFile(workspace, resolved.path);
      } catch {
        throw new WorkspaceFilePreviewError("Workspace preview file changed while it was being read.", "stale");
      }
      if (current.absolute !== resolved.absolute || !sameFileState(after, current.info)) {
        throw new WorkspaceFilePreviewError("Workspace preview file changed while it was being read.", "stale");
      }
      return { info: current.info, bytes };
    } catch (error) {
      request?.assertCurrent();
      if (error instanceof WorkspaceFilePreviewError) throw error;
      throw new WorkspaceFilePreviewError("Workspace preview file could not be read safely.", "read_failed");
    } finally {
      await handle.close();
    }
  }

  async #resolveWorkspacePreviewFile(
    workspace: WorkspaceRegistration,
    requestedPath: string
  ): Promise<WorkspaceResolvedPreviewFile> {
    const canonicalPath = canonicalWorkspacePreviewPath(requestedPath);
    const absolute = resolve(workspace.root, ...canonicalPath.split("/"));
    if (!isWithin(absolute, workspace.root) || toSlash(relative(workspace.root, absolute)) !== canonicalPath) {
      throw new WorkspaceFilePreviewError("Workspace preview path escapes its root or is not canonical.", "invalid");
    }

    let current = workspace.root;
    let targetInfo: Stats | undefined;
    try {
      const parts = canonicalPath.split("/");
      for (let index = 0; index < parts.length; index += 1) {
        current = resolve(current, parts[index]!);
        const info = await lstat(current);
        if (info.isSymbolicLink()) {
          throw new WorkspaceFilePreviewError("Workspace symbolic links are not exposed through preview.", "unsupported");
        }
        if (index < parts.length - 1 && !info.isDirectory()) {
          throw new WorkspaceFilePreviewError("Workspace preview path parent is not a directory.", "unsupported");
        }
        if (index === parts.length - 1) targetInfo = info;
      }
      const canonical = await realpath(absolute);
      if (!isWithin(canonical, workspace.root) || toSlash(relative(workspace.root, canonical)) !== canonicalPath) {
        throw new WorkspaceFilePreviewError("Workspace preview path does not resolve to its canonical location.", "invalid");
      }
    } catch (error) {
      if (error instanceof WorkspaceFilePreviewError) throw error;
      throw new WorkspaceFilePreviewError("Workspace preview requires an existing regular file.", "unsupported");
    }
    if (targetInfo === undefined || !targetInfo.isFile() || targetInfo.isSymbolicLink()) {
      throw new WorkspaceFilePreviewError("Workspace preview requires an existing regular file.", "unsupported");
    }
    return { absolute, path: canonicalPath, info: targetInfo };
  }

  async #readWorkspaceTextSnapshot(
    workspace: WorkspaceRegistration,
    canonicalPath: string
  ): Promise<WorkspaceTextSnapshot> {
    const resolved = await this.#resolveWorkspaceTextFile(workspace, canonicalPath);
    const inferredMediaType = inferMediaType(canonicalPath);
    if (!isTextMediaType(inferredMediaType) && inferredMediaType !== "application/octet-stream") {
      throw new WorkspaceTextFileWriteError("Workspace save only supports recognized text files.", "unsupported");
    }
    const mediaType = inferredMediaType === "application/octet-stream" ? "text/plain" : inferredMediaType;

    let handle;
    try {
      handle = await open(resolved.absolute, "r");
    } catch {
      throw new WorkspaceTextFileWriteError("Workspace text file is not readable.", "unsupported");
    }
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.isSymbolicLink()) {
        throw new WorkspaceTextFileWriteError("Workspace save target must be a regular file.", "unsupported");
      }
      if (before.size > WORKSPACE_TEXT_FILE_MAXIMUM_BYTES) {
        throw new WorkspaceTextFileWriteError("Existing workspace text exceeds the save size limit.", "too_large");
      }
      const bytes = await readFileHandlePrefix(handle, WORKSPACE_TEXT_FILE_MAXIMUM_BYTES + 1);
      const after = await handle.stat();
      if (bytes.byteLength > WORKSPACE_TEXT_FILE_MAXIMUM_BYTES) {
        throw new WorkspaceTextFileWriteError("Existing workspace text exceeds the save size limit.", "too_large");
      }
      if (bytes.byteLength !== after.size || !sameFileState(before, after)) {
        throw new WorkspaceTextFileWriteError("Workspace file changed while it was being read.", "stale");
      }

      const current = await this.#resolveWorkspaceTextFile(workspace, canonicalPath);
      if (current.absolute !== resolved.absolute || !sameFileState(after, current.info)) {
        throw new WorkspaceTextFileWriteError("Workspace file changed while it was being read.", "stale");
      }
      if (bytes.includes(0)) {
        throw new WorkspaceTextFileWriteError("Workspace save does not support binary files.", "unsupported");
      }
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new WorkspaceTextFileWriteError("Workspace save requires valid UTF-8 text.", "unsupported");
      }
      return {
        absolute: resolved.absolute,
        info: current.info,
        bytes,
        mediaType,
        revision: workspaceTextFileRevision(bytes)
      };
    } catch (error) {
      if (error instanceof WorkspaceTextFileWriteError) throw error;
      throw new WorkspaceTextFileWriteError("Workspace text file could not be read safely.", "unsupported");
    } finally {
      await handle.close();
    }
  }

  async #workspaceSearchResultRevision(workspace: WorkspaceRegistration, canonicalPath: string): Promise<{ readonly revision: string; readonly entryRevision: WorkspaceEntryRecord }> {
    const resolved = await this.#resolveWorkspaceTextFile(workspace, canonicalPath);
    const mediaType = inferMediaType(canonicalPath);
    if (
      resolved.info.size > WORKSPACE_TEXT_FILE_MAXIMUM_BYTES
      || (!isTextMediaType(mediaType) && mediaType !== "application/octet-stream")
    ) {
      const revision = metadataFileRevision(resolved.info);
      return { revision, entryRevision: workspaceFileEntry(canonicalPath, resolved.info, revision) };
    }

    const handle = await open(resolved.absolute, "r");
    try {
      const before = await handle.stat();
      const bytes = await readFileHandlePrefix(handle, WORKSPACE_TEXT_FILE_MAXIMUM_BYTES + 1);
      const after = await handle.stat();
      if (bytes.byteLength !== after.size || !sameFileState(before, after)) {
        throw new WorkspaceSearchError("Workspace search result changed while its revision was computed.", "result_changed");
      }
      const current = await this.#resolveWorkspaceTextFile(workspace, canonicalPath);
      if (current.absolute !== resolved.absolute || !sameFileState(after, current.info)) {
        throw new WorkspaceSearchError("Workspace search result changed while its revision was computed.", "result_changed");
      }
      return { revision: workspaceTextFileRevision(bytes), entryRevision: workspaceFileEntry(canonicalPath, after, metadataFileRevision(after)) };
    } finally {
      await handle.close();
    }
  }

  async #resolveWorkspaceTextFile(
    workspace: WorkspaceRegistration,
    canonicalPath: string
  ): Promise<{ readonly absolute: string; readonly info: Stats }> {
    if (hasReservedGitSegment(canonicalPath)) throw new WorkspaceTextFileWriteError("Reserved workspace control paths are unavailable.", "invalid");
    const absolute = resolve(workspace.root, ...canonicalPath.split("/"));
    if (!isWithin(absolute, workspace.root) || toSlash(relative(workspace.root, absolute)) !== canonicalPath) {
      throw new WorkspaceTextFileWriteError("Workspace path is not a canonical relative path.", "invalid");
    }

    let current = workspace.root;
    let targetInfo: Stats | undefined;
    try {
      const parts = canonicalPath.split("/");
      for (let index = 0; index < parts.length; index += 1) {
        current = resolve(current, parts[index]!);
        const info = await lstat(current);
        if (info.isSymbolicLink()) {
          throw new WorkspaceTextFileWriteError("Workspace symbolic links cannot be saved through the file API.", "unsupported");
        }
        if (index < parts.length - 1 && !info.isDirectory()) {
          throw new WorkspaceTextFileWriteError("Workspace path parent is not a directory.", "unsupported");
        }
        if (index === parts.length - 1) targetInfo = info;
      }
      const real = await realpath(absolute);
      if (!isWithin(real, workspace.root) || toSlash(relative(workspace.root, real)) !== canonicalPath) {
        throw new WorkspaceTextFileWriteError("Workspace path does not resolve to its canonical location.", "invalid");
      }
    } catch (error) {
      if (error instanceof WorkspaceTextFileWriteError) throw error;
      throw new WorkspaceTextFileWriteError("Workspace save requires an existing regular file.", "unsupported");
    }
    if (targetInfo === undefined || !targetInfo.isFile() || targetInfo.isSymbolicLink()) {
      throw new WorkspaceTextFileWriteError("Workspace save target must be an existing regular file.", "unsupported");
    }
    return { absolute, info: targetInfo };
  }

  async #resolveWorkspaceMutationEntry(
    workspace: WorkspaceRegistration,
    canonicalPath: string
  ): Promise<WorkspaceResolvedMutationEntry> {
    const absolute = resolve(workspace.root, ...canonicalPath.split("/"));
    let current = workspace.root;
    let targetInfo: Stats | undefined;
    try {
      const parts = canonicalPath.split("/");
      for (let index = 0; index < parts.length; index += 1) {
        current = resolve(current, parts[index]!);
        const info = await lstat(current);
        if (info.isSymbolicLink()) {
          throw new WorkspaceEntryMutationError("Workspace symbolic links cannot be mutated through the file API.", "unsupported");
        }
        if (index < parts.length - 1 && !info.isDirectory()) {
          throw new WorkspaceEntryMutationError("A workspace path parent is not a directory.", "unsupported");
        }
        if (index === parts.length - 1) targetInfo = info;
      }
      const canonical = await realpath(absolute);
      if (!isWithin(canonical, workspace.root) || toSlash(relative(workspace.root, canonical)) !== canonicalPath) {
        throw new WorkspaceEntryMutationError("The workspace path does not resolve to its canonical location.", "invalid");
      }
    } catch (error) {
      if (error instanceof WorkspaceEntryMutationError) throw error;
      if (isMissingFilesystemError(error)) {
        throw new WorkspaceEntryMutationError("The workspace entry no longer exists.", "not_found");
      }
      throw new WorkspaceEntryMutationError("The workspace entry could not be resolved safely.", "unsupported", { cause: error });
    }
    if (targetInfo === undefined || (!targetInfo.isFile() && !targetInfo.isDirectory()) || targetInfo.isSymbolicLink()) {
      throw new WorkspaceEntryMutationError("Workspace mutations support only regular files and directories.", "unsupported");
    }
    if (targetInfo.isFile() && targetInfo.nlink !== 1) {
      throw new WorkspaceEntryMutationError("Hard-linked workspace files cannot be mutated through the file API.", "unsafe");
    }
    return { absolute, path: canonicalPath, info: targetInfo };
  }

  async #resolveWorkspaceMutationDestination(
    workspace: WorkspaceRegistration,
    canonicalPath: string,
    allowedExistingIdentity?: Stats
  ): Promise<WorkspaceResolvedMutationDestination> {
    const absolute = resolve(workspace.root, ...canonicalPath.split("/"));
    const parentPath = dirname(absolute);
    const parentRelativePath = toSlash(relative(workspace.root, parentPath));
    if (!isWithin(absolute, workspace.root) || toSlash(relative(workspace.root, absolute)) !== canonicalPath) {
      throw new WorkspaceEntryMutationError("The workspace destination is not a canonical relative path.", "invalid");
    }
    let current = workspace.root;
    try {
      for (const part of parentRelativePath === "" ? [] : parentRelativePath.split("/")) {
        current = resolve(current, part);
        const info = await lstat(current);
        if (info.isSymbolicLink() || !info.isDirectory()) {
          throw new WorkspaceEntryMutationError("The workspace destination parent is not a real directory.", "unsupported");
        }
      }
      const canonicalParent = await realpath(parentPath);
      if (!isWithin(canonicalParent, workspace.root) || canonicalParent !== parentPath) {
        throw new WorkspaceEntryMutationError("The workspace destination parent is outside its canonical root.", "invalid");
      }
      const parentInfo = await lstat(parentPath);
      if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) {
        throw new WorkspaceEntryMutationError("The workspace destination parent is not a real directory.", "unsupported");
      }
      try {
        const existing = await lstat(absolute);
        if (existing.isSymbolicLink() || (!existing.isFile() && !existing.isDirectory())) {
          throw new WorkspaceEntryMutationError("The workspace destination is a symbolic link or special entry.", "unsupported");
        }
        if (existing.isFile() && existing.nlink !== 1) {
          throw new WorkspaceEntryMutationError("The workspace destination is a hard-linked file.", "unsafe");
        }
        if (allowedExistingIdentity === undefined || !sameFilesystemIdentity(existing, allowedExistingIdentity)) {
          throw new WorkspaceEntryMutationError("The workspace destination already exists.", "conflict");
        }
      } catch (error) {
        if (error instanceof WorkspaceEntryMutationError) throw error;
        if (!isMissingFilesystemError(error)) {
          throw new WorkspaceEntryMutationError("The workspace destination could not be checked safely.", "unsupported", { cause: error });
        }
      }
      return { absolute, path: canonicalPath, parentAbsolute: parentPath, parentInfo };
    } catch (error) {
      if (error instanceof WorkspaceEntryMutationError) throw error;
      if (isMissingFilesystemError(error)) {
        throw new WorkspaceEntryMutationError("The workspace destination parent no longer exists.", "not_found");
      }
      throw new WorkspaceEntryMutationError("The workspace destination could not be resolved safely.", "unsupported", { cause: error });
    }
  }

  async #assertWorkspaceMutationDestinationStillSafe(
    workspace: WorkspaceRegistration,
    destination: WorkspaceResolvedMutationDestination,
    allowedExistingIdentity?: Stats
  ): Promise<void> {
    const current = await this.#resolveWorkspaceMutationDestination(workspace, destination.path, allowedExistingIdentity);
    if (current.parentAbsolute !== destination.parentAbsolute || !sameFilesystemIdentity(current.parentInfo, destination.parentInfo)) {
      throw new WorkspaceEntryMutationError("The workspace destination parent changed before the mutation.", "stale");
    }
  }

  async #validateWorkspaceMutationTree(
    absolute: string,
    budget: WorkspaceMutationBudget = {
      entries: 0,
      bytes: 0,
      maximumEntries: Number.POSITIVE_INFINITY,
      maximumBytes: Number.POSITIVE_INFINITY
    }
  ): Promise<void> {
    const before = await lstat(absolute);
    assertSafeWorkspaceMutationInfo(before);
    budget.entries += 1;
    if (before.isFile()) budget.bytes += before.size;
    if (budget.entries > budget.maximumEntries || budget.bytes > budget.maximumBytes) {
      throw new WorkspaceEntryMutationError("The workspace entry exceeds the safe mutation limit.", "too_large");
    }
    if (before.isDirectory()) {
      const children = await readdir(absolute, { withFileTypes: true });
      children.sort((left, right) => compareWorkspaceNames(left.name, right.name));
      for (const child of children) {
        await this.#validateWorkspaceMutationTree(resolve(absolute, child.name), budget);
      }
    }
    const after = await lstat(absolute);
    if (!sameFileState(before, after)) {
      throw new WorkspaceEntryMutationError("The workspace entry changed while it was being inspected.", "stale");
    }
  }

  async #copyWorkspaceMutationDirectory(
    source: string,
    destination: string,
    validatedBudget: WorkspaceMutationBudget
  ): Promise<void> {
    // The first pass above bounds the complete tree. The copy pass still
    // rechecks every directory and file so external changes fail closed.
    const before = await lstat(source);
    assertSafeWorkspaceMutationInfo(before);
    if (!before.isDirectory()) {
      throw new WorkspaceEntryMutationError("The workspace copy source changed kind.", "stale");
    }
    const children = await readdir(source, { withFileTypes: true });
    children.sort((left, right) => compareWorkspaceNames(left.name, right.name));
    for (const child of children) {
      const sourceChild = resolve(source, child.name);
      const destinationChild = resolve(destination, child.name);
      const childInfo = await lstat(sourceChild);
      assertSafeWorkspaceMutationInfo(childInfo);
      if (childInfo.isDirectory()) {
        await mkdir(destinationChild, { recursive: false, mode: childInfo.mode & 0o777 });
        await this.#copyWorkspaceMutationDirectory(sourceChild, destinationChild, validatedBudget);
      } else {
        await this.#copyWorkspaceMutationFile(sourceChild, destinationChild, childInfo);
      }
    }
    const after = await lstat(source);
    if (!sameFileState(before, after)) {
      throw new WorkspaceEntryMutationError("The workspace copy source changed while it was being copied.", "stale");
    }
    // Referencing the bounded first-pass result prevents an implementation
    // regression from silently removing the preflight limit.
    if (validatedBudget.entries < 1 || validatedBudget.bytes < 0) {
      throw new WorkspaceEntryMutationError("The workspace copy budget is invalid.", "effect_failed");
    }
  }

  async #copyWorkspaceMutationFile(
    source: string,
    destination: string,
    expected: Stats,
    retainDestination?: (handle: FileHandle) => void
  ): Promise<void> {
    assertSafeWorkspaceMutationInfo(expected);
    const sourceHandle = await open(source, "r");
    let destinationHandle: FileHandle | undefined;
    try {
      const opened = await sourceHandle.stat();
      if (!sameFileState(expected, opened)) {
        throw new WorkspaceEntryMutationError("The workspace copy source changed while it was being opened.", "stale");
      }
      destinationHandle = await open(destination, "wx", expected.mode & 0o777);
      retainDestination?.(destinationHandle);
      const buffer = Buffer.alloc(64 * 1024);
      let position = 0;
      while (position < expected.size) {
        const read = await sourceHandle.read(buffer, 0, Math.min(buffer.byteLength, expected.size - position), position);
        if (read.bytesRead === 0) break;
        await destinationHandle.write(buffer, 0, read.bytesRead, position);
        position += read.bytesRead;
      }
      await destinationHandle.chmod(expected.mode & 0o777);
      await destinationHandle.sync();
      const after = await sourceHandle.stat();
      if (position !== expected.size || !sameFileState(opened, after)) {
        throw new WorkspaceEntryMutationError("The workspace copy source changed while it was being copied.", "stale");
      }
    } finally {
      if (retainDestination === undefined) await destinationHandle?.close().catch(() => undefined);
      await sourceHandle.close().catch(() => undefined);
    }
  }

  async #serializeWorkspaceFileMutation<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.#workspaceFileMutationTails.get(key) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    this.#workspaceFileMutationTails.set(key, current);
    await previous;
    try {
      return await action();
    } finally {
      release?.();
      if (this.#workspaceFileMutationTails.get(key) === current) this.#workspaceFileMutationTails.delete(key);
    }
  }

  async #serializeGitMutation<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.#gitMutationTail;
    let release: (() => void) | undefined;
    this.#gitMutationTail = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    await previous;
    try {
      return await action();
    } finally {
      release?.();
    }
  }

  #isRemote(id: string): boolean {
    return this.#workspaces.get(id)?.remote !== undefined;
  }

  async #remoteInvoke<Result>(id: string, method: string, args: readonly unknown[], request?: WorkspaceFileRequestAuthority): Promise<Result> {
    if (this.#remoteDelegate === undefined) throw new Error("Remote workspace files are unavailable.");
    return request === undefined ? this.#remoteDelegate.invoke<Result>(id, method, args)
      : this.#remoteDelegate.invoke<Result>(id, method, args, request);
  }

  private requireWorkspace(id: string): WorkspaceRegistration {
    const workspace = this.#workspaces.get(id);
    if (workspace === undefined) throw new Error(`Workspace ${id} is not registered.`);
    if (this.#pinnedDirectoryChecks.get(id)?.() === false) throw new WorkspaceEntryMutationError("The selected workspace directory changed.", "stale");
    return workspace;
  }

  private async resolveSafe(workspace: WorkspaceRegistration, requested: string, directory: boolean, allowMissing = false): Promise<string> {
    if (isAbsolute(requested)) throw new Error("Workspace paths must be relative.");
    const absolute = resolve(workspace.root, requested || ".");
    if (!isWithin(absolute, workspace.root)) throw new Error("Workspace path escapes its root.");
    if (allowMissing) {
      const parent = await realpath(resolve(absolute, ".."));
      if (!isWithin(parent, workspace.root)) throw new Error("Workspace path parent escapes its root.");
      return absolute;
    }
    const canonical = await realpath(absolute);
    if (!isWithin(canonical, workspace.root)) throw new Error("Workspace path resolves outside its root.");
    const relativeParts = relative(workspace.root, canonical).split(sep).filter(Boolean);
    let current = workspace.root;
    for (const part of relativeParts) {
      current = resolve(current, part);
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new Error("Workspace symbolic links are not exposed through the file API.");
    }
    const info = await lstat(canonical);
    if (directory ? !info.isDirectory() : !info.isFile()) throw new Error(directory ? "Expected a workspace directory." : "Expected a workspace file.");
    return canonical;
  }
}

const previewRegistrationIdentities = new WeakMap<WorkspaceRegistration, string>();
export function workspacePreviewRegistrationIdentity(registration: WorkspaceRegistration): string {
  let identity = previewRegistrationIdentities.get(registration);
  if (identity === undefined) { identity = randomUUID(); previewRegistrationIdentities.set(registration, identity); }
  return identity;
}

interface WorkspaceListCandidate {
  readonly absolute: string;
  readonly relativePath: string;
  readonly name: string;
  readonly info: Stats;
}

interface WorkspaceIgnoreScope {
  readonly basePath: string;
  readonly matcher: ReturnType<typeof createIgnore>;
}

async function assertSafeWorkspaceListingDirectory(
  workspace: WorkspaceRegistration,
  directory: string
): Promise<void> {
  if (directory === "") return;
  let canonical: string;
  try {
    canonical = canonicalWorkspaceRelativePath(directory);
  } catch {
    throw new WorkspaceScanError("Workspace listing paths must be canonical relative paths.", "scan_failed");
  }
  let current = workspace.root;
  for (const part of canonical.split("/")) {
    if (part.toLocaleLowerCase("en-US") === ".git") {
      throw new WorkspaceScanError("Workspace Git metadata is not exposed through the file API.", "scan_failed");
    }
    current = resolve(current, part);
    const info = await lstat(current);
    if (info.isSymbolicLink()) {
      throw new WorkspaceScanError("Workspace symbolic links are not exposed through the file API.", "scan_failed");
    }
  }
}

type WorkspaceIgnoreStrategy =
  | { readonly kind: "git"; readonly executable: string; readonly root: string }
  | { readonly kind: "fallback" };

interface ParsedWorkspaceSearchResult extends Omit<WorkspaceSearchResult, "revision"> {}

async function createWorkspaceIgnoreStrategy(
  workspace: WorkspaceRegistration,
  gitExecutable: string
): Promise<WorkspaceIgnoreStrategy> {
  let marker: Stats;
  try {
    marker = await lstat(resolve(workspace.root, ".git"));
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return { kind: "fallback" };
    throw new WorkspaceScanError(`Workspace Git metadata could not be inspected: ${errorMessage(error)}`, "scan_failed");
  }
  if (marker.isSymbolicLink() || (!marker.isDirectory() && !marker.isFile())) {
    throw new WorkspaceScanError("Workspace .git metadata must be a regular directory or worktree file.", "scan_failed");
  }

  let probe: ProcessResult;
  try {
    probe = await runProcess(gitExecutable, ["--no-optional-locks", "rev-parse", "--show-toplevel"], workspace.root, 10_000, 1024 * 1024, new Set([0, 128]));
  } catch (error) {
    throw new WorkspaceScanError(`Git-backed workspace ignore discovery failed: ${errorMessage(error)}`, "scan_failed");
  }
  if (probe.exitCode !== 0) {
    throw new WorkspaceScanError(`Git-backed workspace ignore discovery failed: ${probe.stderr.trim() || "git rev-parse rejected the workspace"}`, "scan_failed");
  }
  const topLevel = await realpath(probe.stdout.trim());
  if (!isWithin(topLevel, workspace.root) || !isWithin(workspace.root, topLevel)) {
    throw new WorkspaceScanError("Git-backed workspace ignore discovery escaped the registered workspace root.", "scan_failed");
  }
  return { kind: "git", executable: gitExecutable, root: workspace.root };
}

async function gitIgnoredWorkspacePaths(
  strategy: Extract<WorkspaceIgnoreStrategy, { readonly kind: "git" }>,
  paths: readonly string[]
): Promise<ReadonlySet<string>> {
  if (paths.length === 0) return new Set();
  const input = `${paths.join("\0")}\0`;
  let result: ProcessResult;
  try {
    result = await runProcess(
      strategy.executable,
      ["--no-optional-locks", "check-ignore", "--stdin", "-z"],
      strategy.root,
      10_000,
      Math.max(1024 * 1024, Buffer.byteLength(input, "utf8") + 1024),
      new Set([0, 1]),
      input
    );
  } catch (error) {
    throw new WorkspaceScanError(`Git ignore evaluation failed: ${errorMessage(error)}`, "scan_failed");
  }
  const candidates = new Set(paths);
  return new Set(result.stdout
    .split("\0")
    .filter((path) => path !== "")
    .map(normalizeRelativePath)
    .filter((path) => candidates.has(path)));
}

async function appendWorkspaceIgnoreScope(
  absoluteDirectory: string,
  relativeDirectory: string,
  inherited: readonly WorkspaceIgnoreScope[]
): Promise<readonly WorkspaceIgnoreScope[]> {
  const ignorePath = resolve(absoluteDirectory, ".gitignore");
  let info: Stats;
  try {
    info = await lstat(ignorePath);
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return inherited;
    throw new WorkspaceScanError(`Workspace .gitignore metadata could not be read at ${relativeDirectory || "."}: ${errorMessage(error)}`, "scan_failed");
  }
  if (info.isSymbolicLink() || !info.isFile()) return inherited;
  if (info.size > WORKSPACE_IGNORE_FILE_MAXIMUM_BYTES) {
    throw new WorkspaceScanError(`Workspace .gitignore exceeds ${WORKSPACE_IGNORE_FILE_MAXIMUM_BYTES} bytes at ${relativeDirectory || "."}.`, "scan_failed");
  }
  let source: string;
  try {
    source = await readFile(ignorePath, "utf8");
  } catch (error) {
    throw new WorkspaceScanError(`Workspace .gitignore could not be read at ${relativeDirectory || "."}: ${errorMessage(error)}`, "scan_failed");
  }
  if (source === "") return inherited;
  const matcher = createIgnore({ ignorecase: process.platform === "win32" }).add(source);
  return [...inherited, { basePath: relativeDirectory, matcher }];
}

function fallbackWorkspacePathIgnored(
  path: string,
  directory: boolean,
  scopes: readonly WorkspaceIgnoreScope[]
): boolean {
  let ignored = false;
  for (const scope of scopes) {
    let scopedPath: string;
    if (scope.basePath === "") scopedPath = path;
    else {
      const prefix = `${scope.basePath}/`;
      if (!path.startsWith(prefix)) continue;
      scopedPath = path.slice(prefix.length);
    }
    const result = scope.matcher.test(directory ? `${scopedPath}/` : scopedPath);
    if (result.ignored) ignored = true;
    else if (result.unignored) ignored = false;
  }
  return ignored;
}

function canonicalListedWorkspacePath(workspaceRoot: string, absolute: string, allowRoot: boolean): string {
  if (!isWithin(absolute, workspaceRoot)) throw new WorkspaceScanError("Workspace scan produced a path outside its root.", "scan_failed");
  const path = toSlash(relative(workspaceRoot, absolute));
  if (path === "" && allowRoot) return "";
  try {
    return canonicalWorkspaceRelativePath(path);
  } catch {
    throw new WorkspaceScanError(`Workspace scan produced a non-canonical path: ${path || "."}`, "scan_failed");
  }
}

function compareWorkspaceNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function compareDocumentTreeNames(left: string, right: string): number {
  const foldedLeft = left.toLocaleLowerCase("en-US");
  const foldedRight = right.toLocaleLowerCase("en-US");
  return compareWorkspaceNames(foldedLeft, foldedRight) || compareWorkspaceNames(left, right);
}

export function documentTreeEntryExcluded(name: string, directory: boolean, showIgnored: boolean): boolean {
  const folded = name.toLocaleLowerCase("en-US");
  if (folded === ".git" || folded.endsWith(".meta") || DOCUMENT_TREE_EXCLUDED_FILE_NAMES.has(folded)) return true;
  return directory && (DOCUMENT_TREE_EXCLUDED_DIRECTORY_NAMES.has(folded)
    || (!showIgnored && DOCUMENT_TREE_IGNORED_DIRECTORY_NAMES.has(folded)));
}

function normalizeWorkspaceListMaximum(value: number | undefined): number {
  const maximum = value ?? 5_000;
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 100_000) {
    throw new WorkspaceScanError("Workspace listing maximumEntries must be an integer between 1 and 100000.", "limit");
  }
  return maximum;
}

function normalizeWorkspaceSearchPageSize(value: number | undefined): number {
  const size = value ?? WORKSPACE_SEARCH_DEFAULT_PAGE_SIZE;
  if (!Number.isSafeInteger(size) || size < 1 || size > WORKSPACE_SEARCH_MAXIMUM_PAGE_SIZE) {
    throw new WorkspaceSearchError(`Workspace search maximumResults must be an integer between 1 and ${WORKSPACE_SEARCH_MAXIMUM_PAGE_SIZE}.`, "invalid");
  }
  return size;
}

function normalizeWorkspaceSearchOffset(value: number | undefined): number {
  const offset = value ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > WORKSPACE_SEARCH_MAXIMUM_OFFSET) {
    throw new WorkspaceSearchError(`Workspace search offset must be an integer between 0 and ${WORKSPACE_SEARCH_MAXIMUM_OFFSET}.`, "invalid");
  }
  return offset;
}

function workspaceSearchResultFromRipgrep(match: WorkspaceRipgrepMatch): ParsedWorkspaceSearchResult {
  const path = normalizeRelativePath(match.data.path.text);
  try {
    canonicalWorkspaceRelativePath(path);
  } catch {
    throw new WorkspaceSearchError(`Workspace search returned a non-canonical path: ${path}`, "search_failed");
  }
  const preview = match.data.lines.text.replace(/\r?\n$/u, "");
  const previewBytes = Buffer.from(preview, "utf8");
  const byteBoundaries = workspaceSearchUtf8ByteBoundaries(preview);
  if (
    !Number.isSafeInteger(match.data.absolute_offset)
    || match.data.absolute_offset < 0
    || !Number.isSafeInteger(match.data.line_number)
    || match.data.line_number < 1
  ) {
    throw new WorkspaceSearchError("Workspace search returned an invalid byte or line range.", "search_failed");
  }
  const submatches = match.data.submatches.map((submatch) => {
    if (
      !Number.isSafeInteger(submatch.start)
      || !Number.isSafeInteger(submatch.end)
      || submatch.start < 0
      || submatch.end < submatch.start
      || submatch.end > previewBytes.byteLength
      || !byteBoundaries.has(submatch.start)
      || !byteBoundaries.has(submatch.end)
    ) {
      throw new WorkspaceSearchError("Workspace search returned an invalid UTF-8 submatch range.", "search_failed");
    }
    return { startByte: submatch.start, endByte: submatch.end };
  });
  const firstSubmatch = submatches[0];
  if (firstSubmatch === undefined) {
    throw new WorkspaceSearchError("Workspace search returned a match without submatches.", "search_failed");
  }
  const startByte = match.data.absolute_offset + firstSubmatch.startByte;
  const endByte = match.data.absolute_offset + firstSubmatch.endByte;
  if (!Number.isSafeInteger(startByte) || !Number.isSafeInteger(endByte)) {
    throw new WorkspaceSearchError("Workspace search byte range exceeds the safe integer boundary.", "search_failed");
  }
  return {
    path,
    line: match.data.line_number,
    column: byteBoundaries.get(firstSubmatch.startByte)! + 1,
    endColumn: byteBoundaries.get(firstSubmatch.endByte)! + 1,
    startByte,
    endByte,
    preview,
    submatches
  };
}

function workspaceSearchUtf8ByteBoundaries(value: string): ReadonlyMap<number, number> {
  const boundaries = new Map<number, number>([[0, 0]]);
  let byteOffset = 0;
  let utf16Offset = 0;
  for (const character of value) {
    byteOffset += Buffer.byteLength(character, "utf8");
    utf16Offset += character.length;
    boundaries.set(byteOffset, utf16Offset);
  }
  return boundaries;
}

function compareWorkspaceSearchResults(left: ParsedWorkspaceSearchResult, right: ParsedWorkspaceSearchResult): number {
  return compareWorkspaceNames(left.path, right.path)
    || left.startByte - right.startByte
    || left.endByte - right.endByte
    || compareWorkspaceNames(left.preview, right.preview);
}

function workspaceSearchResultSetRevision(matches: readonly ParsedWorkspaceSearchResult[]): string {
  const hash = createHash("sha256");
  for (const match of matches) {
    hash.update(match.path);
    hash.update("\0");
    hash.update(String(match.startByte));
    hash.update("\0");
    hash.update(String(match.endByte));
    hash.update("\0");
    hash.update(match.preview);
    hash.update("\0");
    for (const submatch of match.submatches) {
      hash.update(String(submatch.startByte));
      hash.update(":");
      hash.update(String(submatch.endByte));
      hash.update("\0");
    }
  }
  return `sha256:${hash.digest("hex")}`;
}

function workspaceSearchErrorCode(kind: WorkspaceSearchError["kind"]): WorkspaceSearchErrorCode {
  return kind === "invalid" ? "WORKSPACE_SEARCH_INVALID"
    : kind === "result_changed" ? "WORKSPACE_SEARCH_RESULT_CHANGED"
      : "WORKSPACE_SEARCH_FAILED";
}

function workspaceSearchErrorFromUnknown(error: unknown): WorkspaceSearchError {
  if (error instanceof WorkspaceSearchError) return error;
  if (nodeErrorCode(error) === "ENOENT") {
    return new WorkspaceSearchError("ripgrep is unavailable.", "search_failed", "RG_UNAVAILABLE");
  }
  return new WorkspaceSearchError(`Workspace search failed: ${errorMessage(error)}`, "search_failed");
}

function nodeErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface WorkspaceResolvedPreviewFile {
  readonly absolute: string;
  readonly path: string;
  readonly info: Stats;
}

interface WorkspaceTextSnapshot {
  readonly absolute: string;
  readonly info: Stats;
  readonly bytes: Buffer;
  readonly mediaType: string;
  readonly revision: string;
}

interface WorkspaceResolvedMutationEntry {
  readonly absolute: string;
  readonly path: string;
  readonly info: Stats;
}

interface WorkspaceResolvedMutationDestination {
  readonly absolute: string;
  readonly path: string;
  readonly parentAbsolute: string;
  readonly parentInfo: Stats;
}

interface WorkspaceMutationBudget {
  entries: number;
  bytes: number;
  readonly maximumEntries: number;
  readonly maximumBytes: number;
}

function canonicalWorkspacePreviewPath(value: string): string {
  try {
    const canonical = canonicalWorkspaceRelativePath(value);
    if (hasReservedGitSegment(canonical)) {
      throw new WorkspaceFilePreviewError("Reserved workspace control paths cannot be previewed.", "invalid");
    }
    return canonical;
  } catch (error) {
    if (error instanceof WorkspaceFilePreviewError) throw error;
    throw new WorkspaceFilePreviewError("Workspace preview path escapes its root or is not canonical.", "invalid");
  }
}

function canonicalWorkspaceMutationPath(value: string): string {
  let canonical: string;
  try {
    canonical = canonicalWorkspaceRelativePath(value);
  } catch {
    throw new WorkspaceEntryMutationError("Workspace entry paths must be canonical relative paths.", "invalid");
  }
  if (hasReservedGitSegment(canonical) || /(^|\/)\.joko-entry-[^/]*\.tmp(?:\/|$)/u.test(canonical)) {
    throw new WorkspaceEntryMutationError("Reserved workspace control paths cannot be mutated.", "unsafe");
  }
  return canonical;
}

function normalizeWorkspacePreviewMaximumBytes(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new WorkspaceFilePreviewError("Workspace preview maximumBytes must be a non-negative safe integer.", "invalid");
  }
  return Math.min(value, WORKSPACE_TEXT_FILE_MAXIMUM_BYTES);
}

function canonicalWorkspaceRelativePath(value: string): string {
  const isWin32 = process.platform === "win32";
  if (
    value === "" ||
    Buffer.byteLength(value, "utf8") > 4_096 ||
    isAbsolute(value) ||
    (isWin32 && (/^[a-z]:\//iu.test(value) || value.includes("\\") || /[:*?"<>|]/u.test(value))) ||
    /[\0-\x1f\x7f]/u.test(value)
  ) {
    throw new WorkspaceTextFileWriteError("Workspace path must be a canonical relative path.", "invalid");
  }
  const parts = value.split("/");
  const invalidPart = parts.some((part) => part === "" || part === "." || part === "..");
  const invalidWindowsPart = isWin32 && parts.some((part) => part.endsWith(".") || part.endsWith(" "));
  if (invalidPart || invalidWindowsPart) {
    throw new WorkspaceTextFileWriteError("Workspace path must be a canonical relative path.", "invalid");
  }
  return value;
}

async function readFileHandlePrefix(handle: FileHandle, maximumBytes: number): Promise<Buffer> {
  const buffer = Buffer.alloc(maximumBytes);
  let offset = 0;
  while (offset < maximumBytes) {
    const result = await handle.read(buffer, offset, maximumBytes - offset, offset);
    if (result.bytesRead === 0) break;
    offset += result.bytesRead;
  }
  return buffer.subarray(0, offset);
}

async function digestFileHandle(
  handle: FileHandle,
  maximumBytes: number,
  signal?: AbortSignal
): Promise<{ readonly sha256: string; readonly byteLength: number }> {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  while (position < maximumBytes) {
    signal?.throwIfAborted();
    const result = await handle.read(
      buffer,
      0,
      Math.min(buffer.byteLength, maximumBytes - position),
      position
    );
    if (result.bytesRead === 0) break;
    hash.update(buffer.subarray(0, result.bytesRead));
    position += result.bytesRead;
  }
  signal?.throwIfAborted();
  return { sha256: hash.digest("hex"), byteLength: position };
}

function encodeWorkspaceText(value: string): Buffer {
  if (value.includes("\0") || hasUnpairedSurrogate(value)) {
    throw new WorkspaceTextFileWriteError("Workspace save requires valid UTF-8 text without NUL bytes.", "unsupported");
  }
  return Buffer.from(value, "utf8");
}

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function workspaceFileEntry(path: string, info: Stats, revision: string): WorkspaceEntryRecord {
  return {
    path,
    name: path.split("/").at(-1) ?? path,
    kind: "file",
    size: info.size,
    modifiedAt: info.mtimeMs,
    revision,
    generated: isGeneratedPath(path)
  };
}

function workspaceFileContentRevision(content: Uint8Array): string {
  return `sha256:${fileHash(content)}:${content.byteLength}`;
}

function workspaceTextFileRevision(content: Uint8Array): string {
  return workspaceFileContentRevision(content);
}

function workspaceMutationEntry(path: string, info: Stats): WorkspaceEntryRecord {
  return {
    path,
    name: path.split("/").at(-1) ?? path,
    kind: info.isDirectory() ? "directory" : "file",
    size: info.isDirectory() ? 0 : info.size,
    modifiedAt: info.mtimeMs,
    revision: metadataFileRevision(info),
    generated: isGeneratedPath(path)
  };
}

function requireWorkspaceEntryRevision(value: string): void {
  if (value.trim() === "") {
    throw new WorkspaceEntryMutationError("A workspace entry revision fence is required.", "invalid");
  }
}

function assertWorkspaceEntryRevision(info: Stats, expectedRevision: string): void {
  if (metadataFileRevision(info) !== expectedRevision) {
    throw new WorkspaceEntryMutationError("The workspace entry changed; refresh Files before trying again.", "stale");
  }
}

function assertSameWorkspaceMutationEntry(
  expected: WorkspaceResolvedMutationEntry,
  actual: WorkspaceResolvedMutationEntry,
  expectedRevision: string
): void {
  if (expected.absolute !== actual.absolute || !sameFilesystemIdentity(expected.info, actual.info)) {
    throw new WorkspaceEntryMutationError("The workspace entry identity changed before the mutation.", "stale");
  }
  assertWorkspaceEntryRevision(actual.info, expectedRevision);
}

function assertSafeWorkspaceMutationInfo(info: Stats): void {
  if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
    throw new WorkspaceEntryMutationError("Workspace mutations support only real regular files and directories.", "unsupported");
  }
  if (info.isFile() && info.nlink !== 1) {
    throw new WorkspaceEntryMutationError("Hard-linked workspace files cannot be mutated through the file API.", "unsafe");
  }
}

function sameFilesystemIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode;
}

function sameFileState(left: Stats, right: Stats): boolean {
  return left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs;
}

function filesystemEntryExists(error: unknown): boolean {
  const code = nodeErrorCode(error);
  return code === "EEXIST" || code === "ENOTEMPTY";
}

function workspaceEntryMutationErrorCode(kind: WorkspaceEntryMutationErrorKind): string {
  switch (kind) {
    case "invalid": return "WORKSPACE_ENTRY_INVALID";
    case "stale": return "WORKSPACE_ENTRY_STALE";
    case "not_found": return "WORKSPACE_ENTRY_NOT_FOUND";
    case "conflict": return "WORKSPACE_ENTRY_CONFLICT";
    case "unsupported": return "WORKSPACE_ENTRY_UNSUPPORTED";
    case "unsafe": return "WORKSPACE_ENTRY_UNSAFE";
    case "too_large": return "WORKSPACE_ENTRY_TOO_LARGE";
    case "effect_failed": return "WORKSPACE_ENTRY_EFFECT_FAILED";
  }
}

function workspaceEntryMutationRecovery(kind: WorkspaceEntryMutationErrorKind): string {
  switch (kind) {
    case "invalid": return "Choose a canonical relative workspace path and retry.";
    case "stale": return "Refresh Files, review the current entry, and retry with its new revision.";
    case "not_found": return "Refresh Files and choose an entry that still exists.";
    case "conflict": return "Choose a destination name that does not already exist.";
    case "unsupported": return "Use a regular file or directory with no symbolic-link components.";
    case "unsafe": return "Remove the unsafe link or special-path condition outside Joko before retrying.";
    case "too_large": return "Use a workspace-native tool for this unusually large copy.";
    case "effect_failed": return "Refresh Files and inspect the source and destination before retrying.";
  }
}

function workspaceEntryPostEffectError(message: string, cause: unknown): WorkspaceEntryMutationError {
  return new WorkspaceEntryMutationError(message, "effect_failed", {
    stateMayHaveChanged: true,
    cause
  });
}

function workspaceTextFileWriteErrorCode(
  kind: WorkspaceTextFileWriteError["kind"]
): WorkspaceTextFileWriteErrorCode {
  switch (kind) {
    case "invalid": return "WORKSPACE_TEXT_FILE_INVALID";
    case "stale": return "WORKSPACE_TEXT_FILE_STALE";
    case "unsupported": return "WORKSPACE_TEXT_FILE_UNSUPPORTED";
    case "too_large": return "WORKSPACE_TEXT_FILE_TOO_LARGE";
    case "write_failed": return "WORKSPACE_TEXT_FILE_WRITE_FAILED";
  }
}

function workspaceFilePreviewErrorCode(
  kind: WorkspaceFilePreviewError["kind"]
): WorkspaceFilePreviewErrorCode {
  switch (kind) {
    case "invalid": return "WORKSPACE_FILE_PREVIEW_INVALID";
    case "stale": return "WORKSPACE_FILE_PREVIEW_STALE";
    case "unsupported": return "WORKSPACE_FILE_PREVIEW_UNSUPPORTED";
    case "read_failed": return "WORKSPACE_FILE_PREVIEW_READ_FAILED";
  }
}

interface ProcessResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

function isolatedLocalProcess(
  executable: string,
  args: readonly string[]
): { readonly args: readonly string[]; readonly env?: NodeJS.ProcessEnv } {
  const base = basename(executable).toLowerCase();
  if (base !== "git" && base !== "git.exe") return { args };
  return {
    args: ["-c", "diff.external=", ...workspaceGitArguments(args)],
    env: workspaceGitEnvironment()
  };
}

async function runProcess(
  executable: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  maximumOutput: number,
  accepted = new Set([0]),
  stdin?: string | Buffer,
  completion: "close" | "git-write" = "close",
  stdoutEncoding: "utf8" | "latin1" = "utf8"
): Promise<ProcessResult> {
  return new Promise((resolvePromise, reject) => {
    const isolated = isolatedLocalProcess(executable, args);
    const child = spawn(executable, [...isolated.args], {
      cwd,
      ...(isolated.env === undefined ? {} : { env: isolated.env }),
      windowsHide: true,
      stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"]
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    let quiet: NodeJS.Timeout | undefined;
    let drain: (() => void) | undefined;
    const cleanup = (): void => {
      settled = true;
      clearTimeout(timer);
      clearTimeout(quiet);
      if (completion === "git-write") {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
    };
    const fail = (error: Error): void => {
      if (settled) return;
      cleanup();
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill(); } catch { /* ignore */ }
      }
      reject(error);
    };
    const collect = (target: Buffer[]) => (chunk: Buffer): void => {
      if (settled) return;
      bytes += chunk.byteLength;
      if (bytes > maximumOutput) {
        fail(new Error("Process output exceeded its limit."));
        return;
      }
      target.push(chunk);
      drain?.();
    };
    child.stdout?.on("data", collect(stdout));
    child.stderr?.on("data", collect(stderr));
    child.stdin?.on("error", () => undefined);
    child.on("error", (error) => fail(error));
    if (stdin !== undefined) child.stdin?.end(stdin, "utf8");
    let timer = setTimeout(() => fail(new Error(`Process timed out after ${timeoutMs} ms.`)), timeoutMs);
    const finish = (code: number | null): void => {
      if (settled) return;
      cleanup();
      const result = {
        stdout: Buffer.concat(stdout).toString(stdoutEncoding),
        stderr: Buffer.concat(stderr).toString("utf8"),
        exitCode: code ?? -1
      };
      if (!accepted.has(result.exitCode)) reject(new Error(`${executable} failed (${result.exitCode}): ${result.stderr.trim()}`));
      else resolvePromise(result);
    };
    child.once("close", finish);
    // A hook can leave its pipes open after Git has committed or published the
    // object. Drain buffered porcelain and errors without waiting for the hook.
    if (completion === "git-write") child.once("exit", code => {
      if (settled) return;
      clearTimeout(timer);
      timer = setTimeout(() => setImmediate(() => finish(code)), 2_000);
      drain = () => {
        clearTimeout(quiet);
        const observed = bytes;
        quiet = setTimeout(() => setImmediate(() => {
          if (bytes === observed) finish(code);
        }), 100);
      };
      drain();
    });
  });
}

interface BufferProcessResult {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly exitCode: number;
}

async function runProcessPrefix(
  executable: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  maximumStdout: number
): Promise<ProcessResult> {
  return new Promise((resolvePromise, reject) => {
    const isolated = isolatedLocalProcess(executable, args);
    const child = spawn(executable, [...isolated.args], {
      cwd,
      ...(isolated.env === undefined ? {} : { env: isolated.env }),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    const maximumStderr = 1024 * 1024;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      reject(error);
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      const remaining = maximumStdout - stdoutBytes;
      if (remaining <= 0) return;
      const retained = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
      stdout.push(retained);
      stdoutBytes += retained.byteLength;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes > maximumStderr) {
        fail(new Error("Process stderr exceeded its limit."));
        return;
      }
      stderr.push(chunk);
    });
    child.on("error", (error) => fail(error));
    const timer = setTimeout(() => fail(new Error(`Process timed out after ${timeoutMs} ms.`)), timeoutMs);
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const result = {
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        exitCode: code ?? -1
      };
      if (result.exitCode !== 0) reject(new Error(`${executable} failed (${result.exitCode}): ${result.stderr.trim()}`));
      else resolvePromise(result);
    });
  });
}

async function runProcessBufferPrefix(
  executable: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  maximumStdout: number
): Promise<BufferProcessResult> {
  return new Promise((resolvePromise, reject) => {
    const isolated = isolatedLocalProcess(executable, args);
    const child = spawn(executable, [...isolated.args], {
      cwd,
      ...(isolated.env === undefined ? {} : { env: isolated.env }),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    const maximumStderr = 1024 * 1024;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      reject(error);
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      const remaining = maximumStdout - stdoutBytes;
      if (remaining <= 0) return;
      const retained = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
      stdout.push(retained);
      stdoutBytes += retained.byteLength;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes > maximumStderr) {
        fail(new Error("Process stderr exceeded its limit."));
        return;
      }
      stderr.push(chunk);
    });
    child.on("error", fail);
    const timer = setTimeout(() => fail(new Error(`Process timed out after ${timeoutMs} ms.`)), timeoutMs);
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const result = {
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
        exitCode: code ?? -1
      };
      if (result.exitCode !== 0) reject(new Error(`${executable} failed (${result.exitCode}).`));
      else resolvePromise(result);
    });
  });
}

export function isSafeGitRevision(value: string, allowHead = true): boolean {
  if (value === "" || value.length > 300 || value.startsWith("-") || value === "@") return false;
  if (value === "HEAD") return allowHead;
  if (/^[0-9a-f]{40,64}$/iu.test(value)) return true;
  if (/[\0-\x20\x7f]/u.test(value)) return false;
  if (value.includes("\\") || value.includes("..") || value.includes("@{")) return false;
  if (/[~^:?*\[]/u.test(value) || value.includes("//") || value.endsWith("/") || value.endsWith(".")) return false;
  return true;
}

function isImmutableGitObjectId(value: string): boolean {
  return /^[0-9a-f]{40,64}$/iu.test(value);
}

function canonicalGitRelativePath(value: string): string {
  const isWin32 = process.platform === "win32";
  if (
    value === "" ||
    Buffer.byteLength(value, "utf8") > 4_096 ||
    isAbsolute(value) ||
    (isWin32 && (/^[a-z]:[\\/]/iu.test(value) || value.includes("\\") || /[:*?"<>|]/u.test(value))) ||
    /[\0-\x1f\x7f]/u.test(value)
  ) {
    throw new WorkspaceGitReviewError("Review paths must be canonical workspace-relative paths.", "invalid");
  }
  const parts = value.split("/");
  if (
    parts.some((part) => part === "" || part === "." || part === "..") ||
    (isWin32 && parts.some((part) => part.endsWith(".") || part.endsWith(" ")))
  ) {
    throw new WorkspaceGitReviewError("Review paths must be canonical workspace-relative paths.", "invalid");
  }
  return value;
}

function literalGitPathspec(value: string): string {
  return `:(top,literal)${canonicalGitRelativePath(value)}`;
}

function quotedGitPatchPath(prefix: "a" | "b", path: string): string {
  const value = `${prefix}/${path}`;
  return /^[!-~]+$/u.test(value) && !/["\\]/u.test(value) ? value : JSON.stringify(value);
}

function syntheticUntrackedBinaryPatch(path: string, oid: string, mode: "100644" | "120000" = "100644"): string {
  const oldPath = quotedGitPatchPath("a", path);
  const newPath = quotedGitPatchPath("b", path);
  return [
    `diff --git ${oldPath} ${newPath}`,
    `new file mode ${mode}`,
    `index ${"0".repeat(Math.min(oid.length, 40))}..${oid}`,
    `Binary files /dev/null and ${newPath} differ`,
    ""
  ].join("\n");
}

function normalizeMutableGitSource(source: WorkspaceGitHunkMutation["source"]): WorkspaceGitMutableSource {
  if (source === "index" || source === "staged") return "staged";
  if (source === "workingTree" || source === "unstaged") return "unstaged";
  throw new WorkspaceGitReviewError("Only staged or unstaged diffs can be changed.", "invalid");
}

function validateGitCommitMessage(value: string): string {
  if (
    value.trim() === "" ||
    value.includes("\0") ||
    hasUnpairedSurrogate(value) ||
    Buffer.byteLength(value, "utf8") > WORKSPACE_GIT_COMMIT_MESSAGE_MAXIMUM_BYTES
  ) {
    throw new WorkspaceGitReviewError("Commit message must be non-empty, bounded UTF-8 text without NUL bytes.", "invalid");
  }
  return value;
}

export function validateGitRemoteName(value: string): string {
  if (
    value === "." ||
    value === ".." ||
    value.length > 200 ||
    !/^[a-z0-9][a-z0-9._/-]*$/iu.test(value) ||
    value.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new WorkspaceGitReviewError("A configured remote name is required.", "invalid");
  }
  return value;
}

export function gitRemoteUrlContainsCredentials(value: string): boolean {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//iu.exec(value)?.[1]?.toLowerCase();
  if (scheme !== undefined) {
    try {
      const parsed = new URL(value);
      if (parsed.password !== "") return true;
      if ((scheme === "http" || scheme === "https" || scheme === "ftp") && parsed.username !== "") return true;
    } catch {
      // An unparseable configured URL is never accepted by the safe Review
      // path; Git can still be used directly from a terminal for it.
      return true;
    }
  }
  // Reject scp-like forms that embed a password/token before `@`, while
  // retaining ordinary SSH `git@host:path` destinations.
  return /^[^@/\\:]+:[^@/\\]+@/u.test(value);
}

function isNonFastForwardRejection(result: ProcessResult): boolean {
  return /non-fast-forward|fetch first|rejected.*\(fetch first\)|rejected.*\(non-fast-forward\)/iu
    .test(`${result.stdout}\n${result.stderr}`);
}

function isForceLeaseRejection(result: ProcessResult): boolean {
  return /stale info|rejected.*\(stale info\)/iu.test(`${result.stdout}\n${result.stderr}`);
}

function isRegularGitMode(value: string): boolean {
  return /^100[0-7]{3}$/u.test(value);
}

function isMissingFilesystemError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    ((error as { code?: unknown }).code === "ENOENT" || (error as { code?: unknown }).code === "ENOTDIR");
}

export function isUnmergedGitStatus(status: string): boolean {
  return status === "U" || status === "DD" || status === "AU" || status === "UD" || status === "UA" || status === "DU" || status === "AA" || status === "UU";
}

function normalizeBranchCandidateRef(value: string): string | undefined {
  const trimmed = value.trim();
  const normalized = trimmed.startsWith("refs/remotes/")
    ? trimmed.slice("refs/remotes/".length)
    : trimmed.startsWith("remotes/") ? trimmed.slice("remotes/".length) : trimmed;
  return normalized === "" || !isSafeGitRevision(normalized, false) ? undefined : normalized;
}

function imageMediaType(path: string): string | undefined {
  return reviewImageRasterMimeByExtension.get(extname(path).toLowerCase());
}

function missingImageSide(path: string, mediaType = imageMediaType(path)): WorkspaceGitImageSide {
  return {
    present: false,
    tooLarge: false,
    path,
    ...(mediaType === undefined ? {} : { mediaType })
  };
}

function safeUtf8Prefix(bytes: Buffer, maximumBytes: number): Buffer {
  let end = Math.min(bytes.byteLength, maximumBytes);
  for (let attempts = 0; attempts < 4 && end >= 0; attempts += 1, end -= 1) {
    const candidate = bytes.subarray(0, end);
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(candidate);
      return candidate;
    } catch {
      // A UTF-8 code point occupies at most four bytes.
    }
  }
  throw new WorkspaceGitReviewError("The selected diff is not valid UTF-8 text.", "unsupported");
}

function uniquePaths(oldPath: string | undefined, path: string): readonly string[] {
  return [...new Set([oldPath, path].filter((value): value is string => value !== undefined && value !== ""))];
}

export function selectDiffFilePatch(raw: string, path?: string): string {
  const lines = raw.split("\n");
  const starts = lines.flatMap((line, index) => line.startsWith("diff --git ") ? [index] : []);
  const typeChange = starts.length === 2 && path !== undefined && gitTypeChangePath(lines, starts[0]!, starts[1]!) === path;
  if (starts.length !== 1 && !typeChange) {
    throw new WorkspaceGitReviewError("The selected file diff is stale or ambiguous.", "stale");
  }
  return raw.endsWith("\n") ? raw : `${raw}\n`;
}

export function selectDiffHunkPatch(raw: string, hunkIndex: number, reverse = false): string {
  const fileStarts: number[] = [];
  const lines = raw.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]?.startsWith("diff --git ") === true) fileStarts.push(index);
  }
  if (lines.some(line => /^(?:deleted file mode |old mode |new mode |(?:rename|copy) from |new file mode 160000$|index [a-f0-9]+\.\.[a-f0-9]+ 160000$)/u.test(line))) {
    throw new WorkspaceGitReviewError("This Git change requires a whole-file action.", "unsupported");
  }
  if (fileStarts.length !== 1) {
    throw new WorkspaceGitReviewError("The selected file diff is stale or ambiguous.", "stale");
  }
  const hunkStarts: number[] = [];
  for (let index = fileStarts[0]!; index < lines.length; index += 1) {
    if (lines[index]?.startsWith("@@ ") === true) hunkStarts.push(index);
  }
  const selectedStart = hunkStarts[hunkIndex];
  if (selectedStart === undefined) throw new WorkspaceGitReviewError("The selected hunk is stale.", "stale");
  const selectedEnd = hunkStarts[hunkIndex + 1] ?? lines.length;
  const header = lines.slice(fileStarts[0], hunkStarts[0]);
  const selected = lines.slice(selectedStart, selectedEnd);
  const range = /^@@ -(\d+)(,\d+)? \+(\d+)(,\d+)?( @@.*)$/su.exec(selected[0]!);
  if (range === null) throw new WorkspaceGitReviewError("The selected hunk is stale.", "stale");
  const [, oldStart, oldCount = "", newStart, newCount = "", heading] = range;
  // An isolated hunk has no earlier edits. Keep the applied preimage position
  // and rebase the other side. Empty ranges count the line before the hunk.
  const oldOffset = oldCount === ",0" ? 0 : 1;
  const newOffset = newCount === ",0" ? 0 : 1;
  const start = reverse ? Number(newStart) - newOffset : Number(oldStart) - oldOffset;
  selected[0] = `@@ -${start + oldOffset}${oldCount} +${start + newOffset}${newCount}${heading}`;
  while (selected.at(-1) === "") selected.pop();
  return `${[...header, ...selected].join("\n")}\n`;
}

function workspaceMediaPreviewLimit(path: string): number | undefined {
  const extension = extname(path).toLowerCase();
  if (workspaceRasterMediaTypes.has(extension)) return WORKSPACE_RASTER_PREVIEW_MAXIMUM_BYTES;
  if (extension === ".pdf") return WORKSPACE_PDF_PREVIEW_MAXIMUM_BYTES;
  return undefined;
}

function isGeneratedPath(path: string): boolean {
  return /(^|\/)(dist|build|coverage|generated|\.next|\.vite)(\/|$)/i.test(toSlash(path));
}

function toSlash(value: string): string {
  return value.split(sep).join("/");
}

function normalizeRelativePath(value: string): string {
  const slash = toSlash(value);
  return slash.replace(/^(?:\.\/)+/u, "");
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}

export function fileHash(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export function newWorkspaceId(): string {
  return randomUUID();
}

function remoteNameFromRef(ref: string): string | undefined {
  const slash = ref.indexOf("/");
  return slash > 0 ? ref.slice(0, slash) : undefined;
}

function parseGitReviewCommitLog(stdout: string): WorkspaceGitReviewCommit[] {
  const commits: WorkspaceGitReviewCommit[] = [];
  for (const record of stdout.split(/\r?\n/u)) {
    const trimmed = record.trim();
    if (trimmed === "") continue;
    const firstSep = trimmed.indexOf("\0");
    const secondSep = firstSep === -1 ? -1 : trimmed.indexOf("\0", firstSep + 1);
    if (firstSep === -1 || secondSep === -1) continue;
    const oid = trimmed.slice(0, firstSep).trim();
    if (!isImmutableGitObjectId(oid)) continue;
    const rawTime = Number(trimmed.slice(firstSep + 1, secondSep).trim());
    const title = trimmed.slice(secondSep + 1);
    commits.push({
      oid,
      shortOid: oid.slice(0, 7),
      title,
      authorTimeSeconds: Number.isSafeInteger(rawTime) && rawTime >= 0 ? rawTime : 0
    });
  }
  return commits;
}
