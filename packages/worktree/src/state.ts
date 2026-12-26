import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { WorktreeServiceError, type WorktreeErrorCode } from "./errors.js";
import { WorktreeOperationControl } from "./operation.js";
import { validSparseSelection } from "./sparse-profiles.js";
import { validateWorktreeRemovalEvidence, type WorktreeRemovalEvidence } from "./removal-evidence.js";
import type { WorktreeRecyclePolicy, WorktreeSourceResolution } from "./types.js";

const STATE_FILE_NAME = "state.json";
const MAXIMUM_STATE_BYTES = 10 * 1024 * 1024;
export const WORKTREE_STATE_SIZE_ERROR = "The worktree state exceeds its safe limit.";
const ENTRY_ID_PATTERN = /^[a-f0-9]{24}$/u;
const REPOSITORY_ID_PATTERN = /^repo-[a-f0-9]{20}$/u;
const SLOT_ID_PATTERN = /^wt-[a-f0-9]{24}$/u;

export type ManagedWorktreeStatus =
  | "reserved"
  | "active"
  | "creating"
  | "destroying"
  | "failed"
  | "preserved"
  | "restored"
  | "restoring";

/** Private checkout history never leaves the local owner store. Its Git pin
 * protects the referenced objects without copying log contents into Git. */
export interface HibernationHistory {
  readonly pinSha: string;
  readonly files: readonly (string | null)[];
}

interface ArchivedCheckout {
  readonly branchHeadSha: string;
  readonly lfsReceipt?: string;
  readonly history?: HibernationHistory;
}

export type ManagedWorktreeArchiveSnapshot =
  | (ArchivedCheckout & { readonly kind: "clean" })
  | (ArchivedCheckout & { readonly kind: "dirty"; readonly sha: string })
  | OperationCheckoutArchive;

/** Git continues to own the interrupted operation in this exact linked checkout. */
export interface OperationCheckoutArchive {
  readonly kind: "operation";
  readonly pinSha: string;
  readonly branchHeadSha: string;
  readonly headSha: string;
  readonly detached: boolean;
  readonly directoryId: string;
  readonly gitDirectoryId: string;
}

export interface ManagedWorktreeOwnerRefTransition {
  readonly sha: string;
  readonly previousSha?: string;
}

export interface ManagedWorktreeDeletionTransfer {
  readonly stashSha: string;
}

export interface ManagedWorktreeCheckoutCleanup {
  readonly sha: string;
}

export interface CheckoutReservation {
  readonly phase: "creating" | "ready" | "activating" | "prepared" | "releasing";
  /** Physical directory at the original slot, including on Windows. */
  readonly directory?: string;
}

export interface ManagedWorktreeEntry {
  readonly reservation?: CheckoutReservation;
  readonly id: string;
  readonly repositoryId: string;
  readonly slotId: string;
  readonly path: string;
  readonly repositoryRoot: string;
  readonly branch: string;
  readonly source: WorktreeSourceResolution;
  readonly sessionId: string;
  readonly status: ManagedWorktreeStatus;
  /** A retired checkout is never an active Session lease. Record a pending
   * branch rename before Git changes HEAD so recovery can reconcile either name. */
  readonly pool?: { readonly owner: string; readonly fingerprint: string; readonly nextBranch?: string };
  /** Cleanup requires a confirmed exit from the original Git mutation. */
  readonly creationGitExitUnconfirmed?: true;
  /** Durable evidence distinguishing a clean archive from one that requires
   * an exact owner-ref object for tracked/index/untracked recovery. */
  readonly archiveSnapshot?: ManagedWorktreeArchiveSnapshot;
  /** State-first fence for creating or moving the owner ref. When previousSha
   * is absent the exact owner ref is expected not to exist yet. */
  readonly pendingOwnerRefTransition?: ManagedWorktreeOwnerRefTransition;
  /** Exact owner snapshot protecting a destructive reset/clean phase. */
  readonly checkoutCleanup?: ManagedWorktreeCheckoutCleanup;
  /** Original clean checkout identity retained until Git finishes removing its path. */
  readonly checkoutRemoval?: WorktreeRemovalEvidence;
  /** State-first transfer of a deleted worktree snapshot into the user's stash.
   * The exact object, never its subject or position, authorizes ref retirement. */
  readonly deletionTransfer?: ManagedWorktreeDeletionTransfer;
  /** Present only after this exact checkout's Product lifecycle requests release. */
  readonly recycle?: WorktreeRecyclePolicy;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface PersistedWorktreeState {
  readonly format: 1;
  readonly entries: readonly ManagedWorktreeEntry[];
}

export class WorktreeStateStore {
  readonly root: string;
  readonly statePath: string;
  #entries = new Map<string, ManagedWorktreeEntry>();

  private constructor(root: string, state: PersistedWorktreeState) {
    this.root = root;
    this.statePath = join(root, STATE_FILE_NAME);
    for (const entry of state.entries) this.#entries.set(entry.id, freezeEntry(entry));
  }

  static async open(storageRoot: string, control: WorktreeOperationControl): Promise<WorktreeStateStore> {
    const root = await prepareStorageRoot(storageRoot, control);
    const statePath = join(root, STATE_FILE_NAME);
    let state: PersistedWorktreeState;
    try {
      const info = await lstat(statePath);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAXIMUM_STATE_BYTES) {
        throw new WorktreeServiceError("STATE_CORRUPT", "The worktree state file is unsafe.");
      }
      const canonical = await realpath(statePath);
      if (!samePath(canonical, statePath)) {
        throw new WorktreeServiceError("STATE_CORRUPT", "The worktree state file contains a path alias.");
      }
      const flags = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW);
      const handle = await open(statePath, flags);
      let text: string;
      try {
        const openedInfo = await handle.stat();
        if (!openedInfo.isFile() || openedInfo.size > MAXIMUM_STATE_BYTES) {
          throw new WorktreeServiceError("STATE_CORRUPT", "The opened worktree state file is unsafe.");
        }
        text = await handle.readFile({ encoding: "utf8" });
      } finally {
        await handle.close();
      }
      if (Buffer.byteLength(text, "utf8") > MAXIMUM_STATE_BYTES) {
        throw new WorktreeServiceError("STATE_CORRUPT", "The worktree state file exceeds its safe limit.");
      }
      state = validateWorktreeState(JSON.parse(text) as unknown);
    } catch (error) {
      if (isMissing(error)) state = { format: 1, entries: [] };
      else if (error instanceof WorktreeServiceError) throw error;
      else throw new WorktreeServiceError("STATE_CORRUPT", "The worktree state file is invalid.");
    }
    const store = new WorktreeStateStore(root, state);
    if (!(await fileExists(statePath))) await store.persist(control);
    return store;
  }

  entries(): readonly ManagedWorktreeEntry[] {
    return [...this.#entries.values()].sort((left, right) => left.createdAt - right.createdAt);
  }

  get(id: string): ManagedWorktreeEntry | undefined {
    return this.#entries.get(id);
  }

  async set(entry: ManagedWorktreeEntry, control: WorktreeOperationControl, assertCurrent?: () => void): Promise<void> {
    control.check();
    assertCurrent?.();
    const accepted = validateEntry(entry);
    const next = new Map(this.#entries);
    next.set(accepted.id, freezeEntry(accepted));
    await this.persist(control, next, assertCurrent);
  }

  async replaceLease(previous: ManagedWorktreeEntry, replacement: ManagedWorktreeEntry, control: WorktreeOperationControl, assertCurrent?: () => void): Promise<void> {
    const accepted = validateEntry(replacement);
    if (!previous.pool || this.#entries.get(previous.id) !== previous || this.#entries.has(accepted.id)
      || !samePath(previous.path, accepted.path) || !samePath(previous.repositoryRoot, accepted.repositoryRoot)
      || this.entries().some(entry => entry.sessionId === accepted.sessionId)) {
      throw new WorktreeServiceError("SESSION_CONFLICT", "The pooled worktree lease changed.");
    }
    const next = new Map(this.#entries);
    next.delete(previous.id);
    next.set(accepted.id, freezeEntry(accepted));
    await this.persist(control, next, assertCurrent);
  }

  async delete(id: string, control: WorktreeOperationControl): Promise<void> {
    control.check();
    if (!this.#entries.has(id)) return;
    const next = new Map(this.#entries);
    next.delete(id);
    await this.persist(control, next);
  }

  private async persist(control: WorktreeOperationControl, next = this.#entries, assertCurrent?: () => void): Promise<void> {
    control.check();
    await validateOrdinaryDirectory(
      this.root,
      "STORAGE_UNSAFE",
      "The worktree storage root changed unsafely."
    );
    const state: PersistedWorktreeState = { format: 1, entries: [...next.values()].sort((left, right) => left.createdAt - right.createdAt) };
    const serialized = `${JSON.stringify(state)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > MAXIMUM_STATE_BYTES) {
      throw new WorktreeServiceError("STATE_CORRUPT", WORKTREE_STATE_SIZE_ERROR);
    }
    const temporary = join(this.root, `.state-${randomUUID()}.tmp`);
    let renamed = false;
    try {
      const handle = await open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(serialized, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      control.check();
      assertCurrent?.();
      await rename(temporary, this.statePath);
      renamed = true;
      this.#entries = next;
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    if (!renamed) throw new WorktreeServiceError("INTERNAL", "The worktree state was not committed.");
    try {
      const directory = await open(this.root, "r");
      try { await directory.sync(); } finally { await directory.close(); }
    } catch {
      // Some Windows filesystems do not support directory fsync; the file rename remains atomic.
    }
  }
}

export async function validateOrdinaryDirectory(
  candidate: string,
  code: WorktreeErrorCode,
  message: string
): Promise<string> {
  let info;
  try {
    info = await lstat(candidate);
  } catch {
    throw new WorktreeServiceError(code, message);
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new WorktreeServiceError(code, message);
  let canonical: string;
  try {
    canonical = await realpath(candidate);
  } catch {
    throw new WorktreeServiceError(code, message);
  }
  if (!samePath(canonical, resolve(candidate))) throw new WorktreeServiceError(code, message);
  return resolve(candidate);
}

export function samePath(left: string, right: string): boolean {
  const normalizedLeft = resolve(left).replace(/[\\/]+$/u, "");
  const normalizedRight = resolve(right).replace(/[\\/]+$/u, "");
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

export function pathInside(parent: string, candidate: string): boolean {
  const rel = relative(resolve(parent), resolve(candidate));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function isEntryLayoutSafe(root: string, entry: ManagedWorktreeEntry): boolean {
  if (!REPOSITORY_ID_PATTERN.test(entry.repositoryId) || !SLOT_ID_PATTERN.test(entry.slotId)) return false;
  return samePath(entry.path, join(root, entry.repositoryId, entry.slotId)) && pathInside(root, entry.path);
}

export function validEntryId(value: string): boolean {
  return ENTRY_ID_PATTERN.test(value);
}

async function prepareStorageRoot(storageRoot: string, control: WorktreeOperationControl): Promise<string> {
  if (typeof storageRoot !== "string" || storageRoot.length === 0 || storageRoot.length > 32_768
    || storageRoot.includes("\0") || !isAbsolute(storageRoot)) {
    throw new WorktreeServiceError("INVALID_ARGUMENT", "storageRoot must be an absolute bounded path.", {
      field: "storageRoot"
    });
  }
  const root = resolve(storageRoot);
  if (dirname(root) === root) {
    throw new WorktreeServiceError("STORAGE_UNSAFE", "A filesystem root cannot be used for worktree storage.");
  }
  control.check();
  await mkdir(root, { recursive: true });
  return validateOrdinaryDirectory(root, "STORAGE_UNSAFE", "The worktree storage root is unsafe.");
}

export function validateWorktreeState(value: unknown): PersistedWorktreeState {
  if (!isRecord(value) || value["format"] !== 1 || !Array.isArray(value["entries"])) {
    throw new WorktreeServiceError("STATE_CORRUPT", "The worktree state has an unsupported format.");
  }
  if (value["entries"].length > 100_000) {
    throw new WorktreeServiceError("STATE_CORRUPT", "The worktree state contains too many entries.");
  }
  const entries = value["entries"].map(validateEntry);
  const ids = new Set<string>();
  const sessions = new Set<string>();
  const paths = new Set<string>();
  for (const entry of entries) {
    const pathKey = process.platform === "win32" ? entry.path.toLowerCase() : entry.path;
    if (ids.has(entry.id) || paths.has(pathKey) || sessions.has(entry.sessionId)) {
      throw new WorktreeServiceError("STATE_CORRUPT", "The worktree state contains duplicate ownership.");
    }
    ids.add(entry.id);
    paths.add(pathKey);
    sessions.add(entry.sessionId);
  }
  return { format: 1, entries };
}

function validateEntry(value: unknown): ManagedWorktreeEntry {
  if (!isRecord(value)) throw new WorktreeServiceError("STATE_CORRUPT", "A worktree state entry is invalid.");
  const id = stringField(value, "id");
  const repositoryId = stringField(value, "repositoryId");
  const slotId = stringField(value, "slotId");
  const path = stringField(value, "path");
  const repositoryRoot = stringField(value, "repositoryRoot");
  const branch = stringField(value, "branch");
  const sessionId = stringField(value, "sessionId");
  const status = value["status"];
  const createdAt = value["createdAt"];
  const updatedAt = value["updatedAt"];
  if (!validEntryId(id) || !REPOSITORY_ID_PATTERN.test(repositoryId) || !SLOT_ID_PATTERN.test(slotId)
    || !isAbsolute(path) || !isAbsolute(repositoryRoot) || path.includes("\0") || repositoryRoot.includes("\0")
    || !isStatus(status) || !Number.isSafeInteger(createdAt) || !Number.isSafeInteger(updatedAt)
    || (createdAt as number) < 0 || (updatedAt as number) < (createdAt as number)) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A worktree state entry contains invalid fields.");
  }
  const source = validateSource(value["source"]);
  const creationGitExitUnconfirmed = value["creationGitExitUnconfirmed"];
  if (creationGitExitUnconfirmed !== undefined && (status !== "creating" || creationGitExitUnconfirmed !== true)) {
    throw new WorktreeServiceError("STATE_CORRUPT", "Unconfirmed creation Git exit has no pending checkout.");
  }
  const archiveSnapshot = validateArchiveSnapshot(value["archiveSnapshot"]);
  const pendingOwnerRefTransition = validateOwnerRefTransition(value["pendingOwnerRefTransition"]);
  const checkoutCleanup = validateCheckoutCleanup(value["checkoutCleanup"]);
  const checkoutRemoval = validateWorktreeRemovalEvidence(value["checkoutRemoval"]);
  const deletionTransfer = validateDeletionTransfer(value["deletionTransfer"]);
  const recycle = validateRecyclePolicy(value["recycle"]);
  const reserved = value["reservation"];
  let reservation: CheckoutReservation | undefined;
  if (status === "reserved" || reserved !== undefined) {
    if (status !== "reserved" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(source.commit) || archiveSnapshot || recycle
      || pendingOwnerRefTransition || checkoutCleanup || checkoutRemoval
      || deletionTransfer || !isRecord(reserved) || Object.keys(reserved).some(key => key !== "phase" && key !== "directory")) {
      throw new WorktreeServiceError("STATE_CORRUPT", "The checkout reservation conflicts with another operation.");
    }
    const phase = reserved["phase"], directory = reserved["directory"];
    if ((phase !== "creating" && phase !== "ready" && phase !== "activating" && phase !== "prepared" && phase !== "releasing")
      || (phase !== "creating" && directory === undefined)
      || (directory !== undefined && (typeof directory !== "string" || !/^\d{1,32}:\d{1,32}:\d{1,32}$/u.test(directory)))) {
      throw new WorktreeServiceError("STATE_CORRUPT", "The checkout reservation lost its directory identity.");
    }
    reservation = { phase, ...(directory === undefined ? {} : { directory }) };
  }
  const parked = value["pool"];
  let pool: ManagedWorktreeEntry["pool"];
  if (parked !== undefined) {
    if (status !== "active" || archiveSnapshot || recycle || checkoutRemoval || !isRecord(parked)
      || typeof parked["owner"] !== "string" || !/^[0-9a-f]{64}$/u.test(parked["owner"])
      || typeof parked["fingerprint"] !== "string" || !/^[0-9a-f]{64}$/u.test(parked["fingerprint"])
      || (parked["nextBranch"] !== undefined && (typeof parked["nextBranch"] !== "string"
        || !/^joko\/ephemeral\/[a-f0-9]{12}-[a-f0-9]{8}$/u.test(parked["nextBranch"])))) {
      throw new WorktreeServiceError("STATE_CORRUPT", "The parked checkout has invalid ownership metadata.");
    }
    pool = { owner: parked["owner"], fingerprint: parked["fingerprint"],
      ...(parked["nextBranch"] === undefined ? {} : { nextBranch: parked["nextBranch"] }) };
  }
  if (pendingOwnerRefTransition !== undefined
    && (archiveSnapshot?.kind !== "dirty" || archiveSnapshot.sha !== pendingOwnerRefTransition.sha)) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A pending owner ref does not match its dirty archive identity.");
  }
  if (deletionTransfer !== undefined
    && (archiveSnapshot?.kind !== "dirty" || archiveSnapshot.sha !== deletionTransfer.stashSha)) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A deletion transfer does not match its dirty archive identity.");
  }
  if (checkoutCleanup !== undefined
    && (archiveSnapshot?.kind !== "dirty" || archiveSnapshot.sha !== checkoutCleanup.sha)) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A checkout cleanup does not match its dirty archive identity.");
  }
  if ([pendingOwnerRefTransition, checkoutCleanup, checkoutRemoval, deletionTransfer]
    .filter((candidate) => candidate !== undefined).length > 1) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A worktree has conflicting durable transition phases.");
  }
  if (status === "preserved" && archiveSnapshot === undefined) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A preserved worktree has no clean-or-dirty archive identity.");
  }
  if (archiveSnapshot?.kind === "operation" && (status !== "preserved" || checkoutRemoval !== undefined)) {
    throw new WorktreeServiceError("STATE_CORRUPT", "An interrupted Git checkout has incompatible removal state.");
  }
  if (checkoutRemoval !== undefined && (archiveSnapshot === undefined || (status !== "preserved" && status !== "destroying"))) {
    throw new WorktreeServiceError("STATE_CORRUPT", "The pending checkout removal has no durable archive identity.");
  }
  if ((status === "restoring" || status === "restored") && archiveSnapshot?.kind !== "dirty"
    && !(status === "restoring" && archiveSnapshot?.kind === "clean" && archiveSnapshot.lfsReceipt)) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A restoring worktree has no dirty archive identity.");
  }
  if (!/^joko\/ephemeral\/[a-f0-9]{12}-[a-f0-9]{8}$/u.test(branch)
    || sessionId.length === 0 || sessionId.includes("\0") || /[\r\n]/u.test(sessionId)) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A worktree state entry has invalid ownership metadata.");
  }
  return {
    id,
    repositoryId,
    slotId,
    path: resolve(path),
    repositoryRoot: resolve(repositoryRoot),
    branch,
    source,
    sessionId,
    status,
    ...(creationGitExitUnconfirmed === true ? { creationGitExitUnconfirmed } : {}),
    ...(archiveSnapshot === undefined ? {} : { archiveSnapshot }),
    ...(pendingOwnerRefTransition === undefined ? {} : { pendingOwnerRefTransition }),
    ...(checkoutCleanup === undefined ? {} : { checkoutCleanup }),
    ...(checkoutRemoval === undefined ? {} : { checkoutRemoval }),
    ...(deletionTransfer === undefined ? {} : { deletionTransfer }),
    ...(recycle === undefined ? {} : { recycle }),
    ...(pool === undefined ? {} : { pool }),
    ...(reservation === undefined ? {} : { reservation }),
    createdAt: createdAt as number,
    updatedAt: updatedAt as number
  };
}

function validateRecyclePolicy(value: unknown): WorktreeRecyclePolicy | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.keys(value).length !== 7
    || typeof value["generation"] !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(value["generation"])
    || typeof value["retainForRestore"] !== "boolean"
    || !["retrying", "waiting", "paused", "kept"].includes(String(value["state"]))
    || !["pending", "in_use", "changed", "kept", "integrity", "storage", "identity", "failed"].includes(String(value["reason"]))
    || !["failures", "failedWorkMs", "nextAttemptAt"].every(key => Number.isSafeInteger(value[key]) && Number(value[key]) >= 0)
    || Number(value["failures"]) > 1_000_000
    || ((value["state"] === "kept") !== (value["reason"] === "kept"))
    || (value["state"] !== "retrying" && value["nextAttemptAt"] !== 0)) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A worktree recycle policy is invalid.");
  }
  return {
    generation: value["generation"], retainForRestore: value["retainForRestore"],
    state: value["state"] as WorktreeRecyclePolicy["state"], reason: value["reason"] as WorktreeRecyclePolicy["reason"],
    failures: value["failures"] as number, failedWorkMs: value["failedWorkMs"] as number,
    nextAttemptAt: value["nextAttemptAt"] as number
  };
}

function validateSource(value: unknown): WorktreeSourceResolution {
  if (!isRecord(value)) throw new WorktreeServiceError("STATE_CORRUPT", "A worktree source record is invalid.");
  const ref = stringField(value, "ref");
  const commit = stringField(value, "commit");
  const strategy = value["strategy"];
  const refreshed = value["refreshed"];
  const remote = optionalStringField(value, "remote");
  const reason = optionalStringField(value, "reason");
  const sparseProfile = value["sparseProfile"];
  if (sparseProfile !== undefined && !validSparseSelection(sparseProfile, true)) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A worktree sparse profile identity is invalid.");
  }
  if (!/^[a-f0-9]{40,64}$/u.test(commit) || typeof refreshed !== "boolean" || !isStrategy(strategy)) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A worktree source record contains invalid fields.");
  }
  return {
    ref,
    commit,
    refreshed,
    strategy,
    ...(remote === undefined ? {} : { remote }),
    ...(sparseProfile === undefined ? {} : { sparseProfile: Object.freeze({ ...sparseProfile }) }),
    ...(reason === undefined ? {} : { reason })
  };
}

function validateArchiveSnapshot(value: unknown): ManagedWorktreeArchiveSnapshot | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A worktree archive snapshot record is invalid.");
  }
  const branchHeadSha = validateOptionalObjectId(value["branchHeadSha"]);
  if (branchHeadSha === undefined) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A worktree archive snapshot has no branch-tip identity.");
  }
  const receipt = value["lfsReceipt"];
  if (receipt !== undefined && (value["kind"] === "operation" || typeof receipt !== "string" || !/^[a-f0-9]{64}$/u.test(receipt))) {
    throw new WorktreeServiceError("STATE_CORRUPT", "The Git LFS recovery receipt is invalid.");
  }
  const raw = value["history"];
  let history: HibernationHistory | undefined;
  if (raw !== undefined) {
    const pinSha = isRecord(raw) ? validateOptionalObjectId(raw["pinSha"]) : undefined;
    if (!isRecord(raw) || !pinSha || value["kind"] === "operation" || Object.keys(raw).length !== 2
      || !Array.isArray(raw["files"]) || raw["files"].length !== 3
      || !raw["files"].every((file: unknown) => file === null || typeof file === "string" && Buffer.from(file, "base64").toString("base64") === file)
      || raw["files"].reduce((n: number, file: string | null) => n + (file ? Buffer.byteLength(file, "base64") : 0), 0) > 2 * 1024 * 1024) {
      throw new WorktreeServiceError("STATE_CORRUPT", "The hibernated checkout history is invalid.");
    }
    history = Object.freeze({ pinSha, files: Object.freeze([...raw["files"]]) });
  }
  const recovery = { ...(receipt === undefined ? {} : { lfsReceipt: receipt }), ...(history && { history }) };
  const keys = Object.keys(value).length - Object.keys(recovery).length;
  if (value["kind"] === "clean" && keys === 2) {
    return { kind: "clean", branchHeadSha, ...recovery };
  }
  if (value["kind"] === "operation" && Object.keys(value).length === 7 && typeof value["detached"] === "boolean") {
    const headSha = validateOptionalObjectId(value["headSha"]);
    const pinSha = validateOptionalObjectId(value["pinSha"]);
    const directoryId = value["directoryId"], gitDirectoryId = value["gitDirectoryId"];
    const identity = /^\d+:[1-9]\d*:-?\d+$/u;
    if (pinSha && headSha && typeof directoryId === "string" && identity.test(directoryId)
      && typeof gitDirectoryId === "string" && identity.test(gitDirectoryId)) {
      return { kind: "operation", pinSha, branchHeadSha, headSha, detached: value["detached"], directoryId, gitDirectoryId };
    }
  }
  if (value["kind"] === "dirty" && keys === 3
    && typeof value["sha"] === "string" && /^[a-f0-9]{40,64}$/u.test(value["sha"])) {
    return { kind: "dirty", sha: value["sha"], branchHeadSha, ...recovery };
  }
  throw new WorktreeServiceError("STATE_CORRUPT", "A worktree archive snapshot record is invalid.");
}

function validateOptionalObjectId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[a-f0-9]{40,64}$/u.test(value)) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A worktree cleanup snapshot identity is invalid.");
  }
  return value;
}

function validateOwnerRefTransition(value: unknown): ManagedWorktreeOwnerRefTransition | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "sha" && key !== "previousSha")) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A pending owner-ref transition is invalid.");
  }
  const sha = validateOptionalObjectId(value["sha"]);
  const previousSha = validateOptionalObjectId(value["previousSha"]);
  if (sha === undefined || previousSha === sha) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A pending owner-ref transition is invalid.");
  }
  return { sha, ...(previousSha === undefined ? {} : { previousSha }) };
}

function validateDeletionTransfer(value: unknown): ManagedWorktreeDeletionTransfer | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.keys(value).length !== 1) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A worktree deletion transfer is invalid.");
  }
  const stashSha = validateOptionalObjectId(value["stashSha"]);
  if (stashSha === undefined) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A worktree deletion transfer is invalid.");
  }
  return { stashSha };
}

function validateCheckoutCleanup(value: unknown): ManagedWorktreeCheckoutCleanup | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.keys(value).length !== 1) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A worktree checkout cleanup is invalid.");
  }
  const sha = validateOptionalObjectId(value["sha"]);
  if (sha === undefined) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A worktree checkout cleanup is invalid.");
  }
  return { sha };
}

function freezeEntry(entry: ManagedWorktreeEntry): ManagedWorktreeEntry {
  return Object.freeze({
    ...entry,
    source: Object.freeze({ ...entry.source }),
    ...(entry.pool === undefined ? {} : { pool: Object.freeze({ ...entry.pool }) }),
    ...(entry.reservation === undefined ? {} : { reservation: Object.freeze({ ...entry.reservation }) }),
    ...(entry.archiveSnapshot === undefined
      ? {}
      : { archiveSnapshot: Object.freeze({ ...entry.archiveSnapshot }) }),
    ...(entry.pendingOwnerRefTransition === undefined
      ? {}
      : { pendingOwnerRefTransition: Object.freeze({ ...entry.pendingOwnerRefTransition }) }),
    ...(entry.checkoutCleanup === undefined
      ? {}
      : { checkoutCleanup: Object.freeze({ ...entry.checkoutCleanup }) }),
    ...(entry.deletionTransfer === undefined
      ? {}
      : { deletionTransfer: Object.freeze({ ...entry.deletionTransfer }) }),
    ...(entry.recycle === undefined ? {} : { recycle: Object.freeze({ ...entry.recycle }) })
  });
}

function stringField(value: Readonly<Record<string, unknown>>, field: string): string {
  const selected = value[field];
  if (typeof selected !== "string" || selected.length === 0 || selected.length > 32_768 || selected.includes("\0")) {
    throw new WorktreeServiceError("STATE_CORRUPT", "A worktree state string field is invalid.", { field });
  }
  return selected;
}

function optionalStringField(value: Readonly<Record<string, unknown>>, field: string): string | undefined {
  return value[field] === undefined ? undefined : stringField(value, field);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && (error as { readonly code?: unknown }).code === "ENOENT";
}

function isStatus(value: unknown): value is ManagedWorktreeStatus {
  return value === "reserved" || value === "active" || value === "creating" || value === "destroying"
    || value === "failed" || value === "preserved" || value === "restored" || value === "restoring";
}

function isStrategy(value: unknown): value is WorktreeSourceResolution["strategy"] {
  return value === "explicit" || value === "remote_default_refreshed"
    || value === "remote_default_local" || value === "current_branch"
    || value === "local_default" || value === "head";
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw new WorktreeServiceError("STATE_CORRUPT", "The worktree state file could not be inspected safely.");
  }
}
