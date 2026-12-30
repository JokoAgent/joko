import { createHash } from "node:crypto";
import { access, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { inspectDivergence, rebaseCheckout } from "./branch-rebase.js";
import { GitCommandError, runGit } from "./git.js";
import { WorktreeServiceError } from "./errors.js";
import { WorktreeOperationControl } from "./operation.js";
import {
  READ_ONLY_GIT_ENV,
  ReadOnlyGitUnavailableError,
  assertReadOnlyGitReady,
  readOnlyStatusArgs
} from "./read-only-git.js";
import { probeWorktreeCwd } from "./repository.js";
import type { WorktreeCallOptions, WorktreeCwdDetection } from "./types.js";

export interface WorktreeBranchStatus {
  readonly branch: string;
  readonly remoteOnly: boolean;
  readonly remote?: string;
  readonly remoteBranch?: string;
  readonly ahead: number;
  readonly behind: number;
  readonly dirtyFiles: number;
  readonly canRebase?: boolean;
  readonly conflictFiles?: string[];
  readonly blocked?: "no-remote" | "missing-remote" | "not-local" | "multiple-checkouts" | "diverged" | "conflict" | "changed";
  readonly revision: string;
}
export interface WorktreeBranchSyncResult {
  readonly status: WorktreeBranchStatus;
  readonly updated: number;
  readonly errorCode?: "busy" | "rebase-conflict";
}
export type AutoFastForwardResult =
  | { readonly status: "updated"; readonly branch: string; readonly updated: number }
  | { readonly status: "skipped"; readonly reason: string };
const GIT_IN_PROGRESS_MARKERS = [
  "MERGE_HEAD",
  "REBASE_HEAD",
  "rebase-merge",
  "rebase-apply",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG"
] as const;
interface Inspection {
  readonly detection: WorktreeCwdDetection;
  readonly repositoryIdentity: string;
  readonly status: WorktreeBranchStatus;
  readonly localRef?: string;
  readonly localCommit?: string;
  readonly remoteRef?: string;
  readonly remoteCommit?: string;
  readonly remoteUrls: readonly string[];
  readonly checkout?: string;
}
const mutations = new Set<string>();

/** Share one repository write exclusion with explicit sync and automatic updates. */
export async function withLocalBranchMutation<T>(common: string, action: () => Promise<T>): Promise<T> {
  if (mutations.has(common)) throw new WorktreeServiceError("SESSION_CONFLICT", "The repository already has a branch update in progress.");
  mutations.add(common);
  try { return await action(); }
  finally { mutations.delete(common); }
}
const environment = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never", LC_ALL: "C" };
const fingerprint = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Read local refs only. Status and task creation never implicitly fetch. */
export async function readWorktreeBranchStatus(cwd: string, sourceRef: string, options?: WorktreeCallOptions): Promise<WorktreeBranchStatus> {
  return (await inspect(cwd, sourceRef, new WorktreeOperationControl(options, 30_000))).status;
}

/** Fetch only the selected remote-tracking ref. The caller owns the
 * repository mutation lock and checks its observed branch before and after. */
export async function fetchTrackingBranch(root: string, remote: string, branch: string, trackingRef: string,
  control: WorktreeOperationControl): Promise<void> {
  await runGit(["-c", "fetch.unpackLimit=1", "fetch", "--progress", "--no-tags", "--no-prune", "--refmap=", "--recurse-submodules=no", "--",
    remote, `+refs/heads/${branch}:${trackingRef}`], root, control,
    { environment, timeoutCapMs: 6 * 60_000, idleTimeoutMs: 60_000 });
}

/** An explicit, source-bound update. Fast forward unless the user confirmed an
 * eligible diverged checkout at this exact revision. Unknown native outcomes belong to the
 * caller's durable effect receipt and must not be automatically retried. */
export async function syncWorktreeBranch(input: {
  readonly cwd: string;
  readonly sourceRef: string;
  readonly expectedRevision: string;
  readonly rebase?: boolean;
  readonly assertCurrent: () => void;
}, options?: WorktreeCallOptions): Promise<WorktreeBranchSyncResult> {
  const control = new WorktreeOperationControl(options, 6 * 60_000);
  input.assertCurrent();
  const before = await inspect(input.cwd, input.sourceRef, control);
  input.assertCurrent(); control.check();
  if (before.status.revision !== input.expectedRevision) return changed(before);
  if (input.rebase ? !before.status.canRebase : before.status.blocked) return { status: before.status, updated: 0 };
  const key = before.detection.gitCommonDirectory;
  if (mutations.has(key)) return { status: before.status, updated: 0, errorCode: "busy" };
  mutations.add(key);
  try {
    // Repeat the complete observation after acquiring the repository lane.
    const locked = await inspect(input.cwd, input.sourceRef, control);
    input.assertCurrent(); control.check();
    if (locked.status.revision !== before.status.revision) return changed(locked);
    const remote = locked.status.remote!, remoteBranch = locked.status.remoteBranch!, remoteRef = locked.remoteRef!;
    try {
      await fetchTrackingBranch(locked.detection.repositoryRoot, remote, remoteBranch, remoteRef, control);
    } catch (error) {
      input.assertCurrent();
      if (error instanceof GitCommandError && /could(?:n.t| not) find remote ref/iu.test(error.stderr)) {
        return { status: { ...locked.status, blocked: "missing-remote" }, updated: 0 };
      }
      throw error;
    }
    input.assertCurrent(); control.check();
    const fetched = await inspect(input.cwd, input.sourceRef, control);
    input.assertCurrent(); control.check();
    if (!sameSource(locked, fetched)) return changed(fetched);
    if (input.rebase && fetched.status.revision !== locked.status.revision) return changed(fetched);
    if (fetched.status.blocked && !(input.rebase && fetched.status.canRebase)) return { status: fetched.status, updated: 0 };
    if (fetched.status.remoteOnly) {
      const updated = await count(fetched.detection.repositoryRoot,
        locked.remoteCommit ? `${locked.remoteCommit}..${fetched.remoteCommit}` : fetched.remoteCommit!, control);
      input.assertCurrent();
      return { status: fetched.status, updated };
    }
    if (!fetched.status.behind) return { status: fetched.status, updated: 0 };
    if (!input.rebase) await git(fetched.detection.repositoryRoot, ["merge-base", "--is-ancestor", fetched.localCommit!, fetched.remoteCommit!], control);
    input.assertCurrent(); control.check();
    const writeObservation = await inspect(input.cwd, input.sourceRef, control);
    input.assertCurrent(); control.check();
    if (writeObservation.status.revision !== fetched.status.revision) return changed(writeObservation);
    try {
      if (fetched.checkout) {
        const head = await optional(fetched.checkout, ["rev-parse", "--verify", "HEAD^{commit}"], control);
        const branch = await optional(fetched.checkout, ["symbolic-ref", "--quiet", "HEAD"], control);
        input.assertCurrent(); control.check();
        if (head !== fetched.localCommit || branch !== fetched.localRef) {
          const current = await inspect(input.cwd, input.sourceRef, control);
          input.assertCurrent();
          return changed(current);
        }
        if (input.rebase) {
          const rebased = await rebaseCheckout(fetched.checkout, fetched.localRef!, fetched.localCommit!, fetched.remoteCommit!, control, input.assertCurrent);
          if (!rebased) {
            input.assertCurrent();
            const refreshed = await inspect(input.cwd, input.sourceRef, control);
            input.assertCurrent();
            return { status: { ...refreshed.status, canRebase: false }, updated: 0, errorCode: "rebase-conflict" };
          }
        } else {
          await runGit(["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", fetched.remoteCommit!],
            fetched.checkout, control, { environment, timeoutCapMs: 6 * 60_000 });
        }
      } else {
        // Local fetch also refuses a branch checked out by another process
        // at write time. update-ref alone does not supply that protection.
        await runGit(["fetch", "--no-tags", "--recurse-submodules=no", ".", `${fetched.remoteCommit}:` + fetched.localRef],
          fetched.detection.repositoryRoot, control, { environment, timeoutCapMs: 6 * 60_000 });
      }
    } catch (error) {
      input.assertCurrent();
      const refreshed = await inspect(input.cwd, input.sourceRef, control); input.assertCurrent();
      if (refreshed.status.blocked && !input.rebase) return { status: refreshed.status, updated: 0 };
      if (error instanceof GitCommandError && /would be overwritten|local changes/iu.test(error.stderr)) {
        return { status: { ...refreshed.status, blocked: "conflict" }, updated: 0 };
      }
      if (refreshed.checkout !== fetched.checkout) return changed(refreshed);
      throw error;
    }
    input.assertCurrent(); control.check();
    const completed = await inspect(input.cwd, input.sourceRef, control); input.assertCurrent();
    if (!sameSource(fetched, completed, true) || completed.remoteCommit !== fetched.remoteCommit
      || (input.rebase ? completed.status.behind !== 0 || !completed.localCommit : completed.localCommit !== fetched.remoteCommit)) return changed(completed);
    return { status: completed.status, updated: fetched.status.behind };
  } finally { mutations.delete(key); }
}

/** Read origin's default remote-tracking branch ref without mutating the repo. */
export async function readOriginDefaultBranch(
  cwd: string,
  options?: WorktreeCallOptions
): Promise<string | undefined> {
  const control = new WorktreeOperationControl(options, 15_000);
  try {
    await assertReadOnlyGitReady(cwd, control);
  } catch (error) {
    if (error instanceof ReadOnlyGitUnavailableError) throw new WorktreeServiceError("REPOSITORY_UNSAFE", error.message);
    throw error;
  }
  const symbolic = await optional(cwd, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], control);
  for (const candidate of [symbolic, "refs/remotes/origin/main", "refs/remotes/origin/master"]) {
    if (
      candidate !== undefined
      && candidate.startsWith("refs/remotes/origin/")
      && !candidate.endsWith("/HEAD")
      && await optional(cwd, ["rev-parse", "--verify", `${candidate}^{commit}`], control) !== undefined
    ) {
      return candidate;
    }
  }
  return undefined;
}

/** Non-destructive post-merge fast-forward of the local repository's origin default branch.
 * Never mutates dirty, diverged, ahead, busy, or mid-operation checkouts. */
export async function tryFastForwardDefaultBranchAfterMerge(
  baseRepo: string,
  options?: WorktreeCallOptions & {
    readonly hasRunningTaskInCheckout?: (checkoutPath: string) => Promise<boolean>;
  }
): Promise<AutoFastForwardResult> {
  if (!isAbsolute(baseRepo)) {
    return { status: "skipped", reason: "invalid-path" };
  }
  const hasRunningTaskInCheckout = options?.hasRunningTaskInCheckout ?? (async () => false);
  const control = new WorktreeOperationControl(options, 6 * 60_000);
  let originDefault: string | undefined;
  try {
    originDefault = await readOriginDefaultBranch(baseRepo, {
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
      timeoutMs: Math.min(options?.timeoutMs ?? 15_000, 15_000)
    });
  } catch (error) {
    if (error instanceof WorktreeServiceError) {
      return { status: "skipped", reason: "unsafe" };
    }
    return { status: "skipped", reason: "error" };
  }
  if (!originDefault) {
    return { status: "skipped", reason: "no-origin-default" };
  }
  const branch = originDefault.slice("refs/remotes/origin/".length);
  const sourceRef = `refs/heads/${branch}`;
  let before: Inspection;
  try {
    before = await inspect(baseRepo, sourceRef, control);
  } catch (error) {
    if (error instanceof WorktreeServiceError) {
      return { status: "skipped", reason: error.code === "INVALID_ARGUMENT" ? "invalid-branch" : "unsafe" };
    }
    return { status: "skipped", reason: "error" };
  }
  const key = before.detection.gitCommonDirectory;
  if (mutations.has(key)) {
    return { status: "skipped", reason: "busy" };
  }
  mutations.add(key);
  try {
    const locked = await inspect(baseRepo, sourceRef, control);
    control.check();
    if (locked.status.blocked || locked.status.remoteOnly) {
      return { status: "skipped", reason: locked.status.blocked ?? "remote-only" };
    }
    if (locked.status.ahead > 0) {
      return { status: "skipped", reason: "ahead" };
    }
    if (locked.checkout) {
      if (await hasRunningTaskInCheckout(locked.checkout)) {
        return { status: "skipped", reason: "busy" };
      }
      if (locked.status.dirtyFiles > 0) {
        return { status: "skipped", reason: "dirty" };
      }
      if (await hasGitOperationInProgress(locked.checkout, control)) {
        return { status: "skipped", reason: "in-progress" };
      }
    }
    const remote = locked.status.remote!;
    const remoteBranch = locked.status.remoteBranch!;
    const remoteRef = locked.remoteRef!;
    try {
      await runGit(
        ["-c", "fetch.unpackLimit=1", "fetch", "--no-tags", "--recurse-submodules=no", "--",
          remote, `+refs/heads/${remoteBranch}:${remoteRef}`],
        locked.detection.repositoryRoot,
        control,
        { environment, timeoutCapMs: 6 * 60_000, idleTimeoutMs: 60_000 }
      );
    } catch (error) {
      if (error instanceof GitCommandError && /could(?:n.t| not) find remote ref/iu.test(error.stderr)) {
        return { status: "skipped", reason: "missing-remote" };
      }
      return { status: "skipped", reason: "error" };
    }
    control.check();
    const fetched = await inspect(baseRepo, sourceRef, control);
    control.check();
    if (!sameSource(locked, fetched)) {
      return { status: "skipped", reason: "changed" };
    }
    if (fetched.status.blocked || fetched.status.remoteOnly) {
      return { status: "skipped", reason: fetched.status.blocked ?? "remote-only" };
    }
    if (fetched.status.ahead > 0) {
      return { status: "skipped", reason: "ahead" };
    }
    if (!fetched.status.behind) {
      return { status: "skipped", reason: "up-to-date" };
    }
    if (fetched.checkout) {
      if (await hasRunningTaskInCheckout(fetched.checkout)) {
        return { status: "skipped", reason: "busy" };
      }
      if (fetched.status.dirtyFiles > 0) {
        return { status: "skipped", reason: "dirty" };
      }
      if (await hasGitOperationInProgress(fetched.checkout, control)) {
        return { status: "skipped", reason: "in-progress" };
      }
      const checkedOutRef = await optional(fetched.checkout, ["symbolic-ref", "--quiet", "HEAD"], control);
      if (checkedOutRef !== fetched.localRef) {
        return { status: "skipped", reason: "changed" };
      }
    }
    await git(fetched.detection.repositoryRoot, ["merge-base", "--is-ancestor", fetched.localCommit!, fetched.remoteCommit!], control);
    control.check();
    if (fetched.checkout) {
      if (await hasRunningTaskInCheckout(fetched.checkout)) {
        return { status: "skipped", reason: "busy" };
      }
      await runGit(
        ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", fetched.remoteCommit!],
        fetched.checkout,
        control,
        { environment, timeoutCapMs: 6 * 60_000 }
      );
    } else {
      await runGit(
        ["fetch", "--no-tags", "--recurse-submodules=no", ".", `${fetched.remoteCommit}:${fetched.localRef}`],
        fetched.detection.repositoryRoot,
        control,
        { environment, timeoutCapMs: 6 * 60_000 }
      );
    }
    return { status: "updated", branch, updated: fetched.status.behind };
  } catch {
    return { status: "skipped", reason: "error" };
  } finally {
    mutations.delete(key);
  }
}

async function hasGitOperationInProgress(checkoutPath: string, control: WorktreeOperationControl): Promise<boolean> {
  const gitDirRaw = await optional(checkoutPath, ["rev-parse", "--git-dir"], control);
  if (!gitDirRaw) return false;
  const gitDir = isAbsolute(gitDirRaw) ? gitDirRaw : resolve(checkoutPath, gitDirRaw);
  for (const marker of GIT_IN_PROGRESS_MARKERS) {
    try {
      await access(join(gitDir, marker));
      return true;
    } catch {
      // Marker absent.
    }
  }
  return false;
}

async function inspect(cwd: string, sourceRef: string, control: WorktreeOperationControl): Promise<Inspection> {
  if (typeof sourceRef !== "string" || sourceRef.length > 1_024 || !/^refs\/(?:heads|remotes)\//u.test(sourceRef)
    || sourceRef.startsWith("refs/remotes/") && sourceRef.endsWith("/HEAD")
    || sourceRef.includes("\0") || /[\r\n]/u.test(sourceRef)) throw new WorktreeServiceError("INVALID_ARGUMENT", "Select a full local or remote branch ref.");
  const detection = await probeWorktreeCwd(cwd, control), root = detection.repositoryRoot;
  if (detection.isLinkedWorktree) throw new WorktreeServiceError("CWD_IS_WORKTREE", "Select the primary repository for branch updates.");
  try {
    await assertReadOnlyGitReady(root, control);
  } catch (error) {
    if (error instanceof ReadOnlyGitUnavailableError) throw new WorktreeServiceError("REPOSITORY_UNSAFE", error.message);
    throw error;
  }
  const identity = await Promise.all([root, detection.gitCommonDirectory].map(async path => {
    const value = await stat(path, { bigint: true }); return [value.dev.toString(), value.ino.toString(), value.birthtimeNs.toString()];
  }));
  control.check();
  const repositoryIdentity = fingerprint(identity);
  await git(root, ["check-ref-format", sourceRef], control);
  const remotes = (await git(root, ["remote"], control)).split(/\r?\n/u).filter(Boolean);
  const remoteOnly = sourceRef.startsWith("refs/remotes/");
  let remote = remoteOnly ? remotes.filter(name => sourceRef.startsWith(`refs/remotes/${name}/`)).sort((a, b) => b.length - a.length)[0] : "origin";
  let remoteBranch = remoteOnly && remote ? sourceRef.slice(`refs/remotes/${remote}/`.length) : sourceRef.slice("refs/heads/".length);
  const branch = remoteOnly ? sourceRef : sourceRef.slice("refs/heads/".length);
  const localRef = remoteOnly ? undefined : sourceRef;
  const localCommit = localRef ? await optional(root, ["rev-parse", "--verify", `${localRef}^{commit}`], control) : undefined;
  let checkout: string | undefined, dirtyFiles = 0, dirty = "", blocked: WorktreeBranchStatus["blocked"];
  if (!remoteOnly) {
    if (!localCommit) blocked = "not-local";
    const configuredRemote = await optional(root, ["config", "--get", `branch.${branch}.remote`], control);
    const configuredRef = await optional(root, ["config", "--get", `branch.${branch}.merge`], control);
    if (configuredRemote && configuredRef?.startsWith("refs/heads/")) {
      await git(root, ["check-ref-format", configuredRef], control); remote = configuredRemote;
      remoteBranch = configuredRef.slice("refs/heads/".length);
    }
    const worktrees = (await runGit(["-c", "core.fsmonitor=false", "worktree", "list", "--porcelain", "-z"], root, control, { environment: READ_ONLY_GIT_ENV })).stdout;
    const checkouts = worktrees.split("\0\0").flatMap(block => {
      const fields = block.split("\0");
      const path = fields.find(field => field.startsWith("worktree "))?.slice(9);
      return fields.includes(`branch ${localRef}`) && path ? [path] : [];
    });
    if (checkouts.length > 1) blocked = "multiple-checkouts";
    checkout = checkouts[0];
    if (checkout) {
      let statusArgs: string[];
      try {
        statusArgs = await readOnlyStatusArgs(checkout, control);
      } catch (error) {
        if (error instanceof ReadOnlyGitUnavailableError) throw new WorktreeServiceError("REPOSITORY_UNSAFE", error.message);
        throw error;
      }
      dirty = (await runGit(statusArgs, checkout, control, { environment: READ_ONLY_GIT_ENV })).stdout;
      dirtyFiles = dirtyPaths(dirty).files;
    }
  }
  if (!remote || !remotes.includes(remote)) blocked ??= "no-remote";
  const remoteUrls = remote && remotes.includes(remote)
    ? (await git(root, ["remote", "get-url", "--all", "--", remote], control)).split(/\r?\n/u) : [];
  const remoteRef = remote && remotes.includes(remote) ? `refs/remotes/${remote}/${remoteBranch}` : undefined;
  if (remoteRef && await optional(root, ["symbolic-ref", "--quiet", remoteRef], control)) {
    throw new WorktreeServiceError("REPOSITORY_UNSAFE", "A branch tracking ref must be direct.");
  }
  const remoteCommit = remoteRef ? await optional(root, ["rev-parse", "--verify", `${remoteRef}^{commit}`], control) : undefined;
  let ahead = 0, behind = 0;
  let divergence: Awaited<ReturnType<typeof inspectDivergence>> | undefined;
  if (!blocked && localCommit && remoteCommit) {
    const counts = (await git(root, ["rev-list", "--left-right", "--count", `${localCommit}...${remoteCommit}`], control)).split(/\s/u).filter(Boolean).map(Number);
    [ahead, behind] = [counts[0]!, counts[1]!];
    if (![ahead, behind].every(value => Number.isSafeInteger(value) && value >= 0 && value <= 0xffff_ffff)) throw new WorktreeServiceError("GIT_FAILED", "Invalid branch comparison.");
    if (ahead && behind) {
      blocked = "diverged";
      divergence = await inspectDivergence(root, localCommit, remoteCommit, checkout, dirtyFiles, control, detection.gitCommonDirectory);
    }
    if (!blocked && behind && dirtyFiles) {
      const changes = (await runGit(["-c", "core.fsmonitor=false", "diff", "--name-only", "-z", localCommit, remoteCommit], root, control, { environment: READ_ONLY_GIT_ENV })).stdout.split("\0").filter(Boolean);
      if (dirtyPaths(dirty).paths.some(path => changes.some(other => overlaps(path, other)))) blocked = "conflict";
    }
  }
  const revision = fingerprint([detection.repositoryRoot, detection.gitCommonDirectory, repositoryIdentity, sourceRef, localCommit ?? null,
    remote ?? null, remoteBranch, remoteRef ?? null, remoteCommit ?? null, remoteUrls, checkout ?? null, dirty, blocked ?? null,
    ...(divergence ? [divergence] : [])]);
  return { detection, repositoryIdentity, status: { branch, remoteOnly, ...(remote ? { remote } : {}), ...(remoteRef ? { remoteBranch } : {}),
    ahead, behind, dirtyFiles, ...divergence, ...(blocked ? { blocked } : {}), revision }, localRef, localCommit, remoteRef, remoteCommit, remoteUrls, checkout };
}
function sameSource(left: Inspection, right: Inspection, written = false): boolean {
  return left.detection.repositoryRoot === right.detection.repositoryRoot && left.detection.gitCommonDirectory === right.detection.gitCommonDirectory
    && left.repositoryIdentity === right.repositoryIdentity
    && left.localRef === right.localRef && (written || left.localCommit === right.localCommit) && left.remoteRef === right.remoteRef
    && left.status.remote === right.status.remote && left.status.remoteBranch === right.status.remoteBranch
    && JSON.stringify(left.remoteUrls) === JSON.stringify(right.remoteUrls) && left.checkout === right.checkout;
}
function changed(value: Inspection): WorktreeBranchSyncResult { return { status: { ...value.status, blocked: "changed" }, updated: 0 }; }
async function git(cwd: string, args: readonly string[], control: WorktreeOperationControl): Promise<string> {
  return (await runGit(["-c", "core.fsmonitor=false", ...args], cwd, control, { timeoutCapMs: 5_000, environment: READ_ONLY_GIT_ENV })).stdout.trim();
}
async function optional(cwd: string, args: readonly string[], control: WorktreeOperationControl): Promise<string | undefined> {
  try { return await git(cwd, args, control); }
  catch (error) { if (error instanceof GitCommandError && error.exitCode !== null) return undefined; throw error; }
}
async function count(cwd: string, range: string, control: WorktreeOperationControl): Promise<number> {
  const value = Number(await git(cwd, ["rev-list", "--count", range], control));
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) throw new WorktreeServiceError("GIT_FAILED", "Invalid updated commit count.");
  return value;
}
function overlaps(left: string, right: string): boolean { return left === right || left.startsWith(right + "/") || right.startsWith(left + "/"); }
function dirtyPaths(porcelain: string): { readonly paths: string[]; readonly files: number } {
  const fields = porcelain.split("\0"), paths: string[] = []; let files = 0;
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]; if (!field) continue;
    files++; paths.push(field.slice(3));
    if (/[RC]/u.test(field.slice(0, 2)) && fields[index + 1]) paths.push(fields[++index]!);
  }
  return { paths, files };
}
