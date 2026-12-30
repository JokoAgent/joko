import { createHash } from "node:crypto";
import { readdir, realpath } from "node:fs/promises";
import { basename } from "node:path";

import { WorktreeServiceError } from "./errors.js";
import { inspectGitLink } from "./git-link.js";
import {
  countPorcelainStatusEntries,
  defaultExecGit,
  GIT_LISTING_MAX_BUFFER_BYTES,
  hasTrackedPathsMaskedByIndex,
  listPorcelainWorktrees,
  mapWithConcurrency,
  normalizeComparablePath,
  parsePorcelainWorktreeRecords,
  resolveMainRepoRoot,
  resolveWorktreeGitDir,
  type GitExecFn,
  type IsManagedWorktreePathFn
} from "./idle-cleanup.js";
import { withWorktreeSourceLock } from "./source-use.js";

export const LINKED_WORKTREE_DIRTY_PROBE_MAX = 12;
export const LINKED_WORKTREE_DIRTY_PROBE_CONCURRENCY = 4;
export const LINKED_WORKTREE_DIRTY_PROBE_TIMEOUT_MS = 1_500;

const COMMIT_HEX_RE = /^[a-f0-9]{40,64}$/iu;

export type MainCheckoutGitOperation =
  | "merge"
  | "rebase"
  | "cherry-pick"
  | "revert"
  | "bisect"
  | "sequencer"
  | "";

export interface MainCheckoutStatus {
  readonly branch: string;
  readonly headCommit: string;
  readonly dirtyFiles: number;
  readonly conflicts: number;
  readonly gitOperation: MainCheckoutGitOperation;
  readonly busy: boolean;
}

export interface InspectMainCheckoutOptions {
  readonly isBusy?: () => Promise<boolean> | boolean;
  readonly execGit?: GitExecFn;
  readonly realpath?: (p: string) => Promise<string>;
  readonly signal?: AbortSignal;
}

async function detectMainCheckoutGitOperation(
  physicalMainRepo: string,
  execGit: GitExecFn,
  signal?: AbortSignal
): Promise<MainCheckoutGitOperation> {
  const gitDir = await resolveWorktreeGitDir(physicalMainRepo, execGit, signal);
  const names = new Set(await readdir(gitDir));

  if (names.has("rebase-merge") || names.has("rebase-apply") || names.has("REBASE_HEAD")) {
    return "rebase";
  }
  if (names.has("MERGE_HEAD") || names.has("MERGE_AUTOSTASH")) {
    return "merge";
  }
  if (names.has("CHERRY_PICK_HEAD")) {
    return "cherry-pick";
  }
  if (names.has("REVERT_HEAD")) {
    return "revert";
  }
  if (names.has("BISECT_START") || names.has("BISECT_LOG")) {
    return "bisect";
  }
  if (names.has("sequencer")) {
    return "sequencer";
  }
  return "";
}

async function optionalGitTrimmed(
  cwd: string,
  args: readonly string[],
  execGit: GitExecFn,
  signal?: AbortSignal
): Promise<string | null> {
  try {
    const res = await execGit(cwd, args, {
      readOnly: true,
      timeoutMs: 5_000,
      signal
    });
    return res.stdout.trim();
  } catch {
    return null;
  }
}

export async function inspectMainCheckout(
  mainRepoRoot: string,
  options?: InspectMainCheckoutOptions
): Promise<MainCheckoutStatus> {
  const exec = options?.execGit ?? defaultExecGit;
  const physicalMainRepo = await resolveMainRepoRoot(mainRepoRoot, {
    execGit: exec,
    realpath: options?.realpath,
    signal: options?.signal
  });

  if (physicalMainRepo === null) {
    throw new WorktreeServiceError(
      "NOT_GIT_REPOSITORY",
      "Main checkout inspection requires a non-bare Git repository."
    );
  }

  const [headRaw, branchRaw, statusRes, gitOperation, busyValue] = await Promise.all([
    optionalGitTrimmed(
      physicalMainRepo,
      ["rev-parse", "--verify", "HEAD^{commit}"],
      exec,
      options?.signal
    ),
    optionalGitTrimmed(
      physicalMainRepo,
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      exec,
      options?.signal
    ),
    exec(
      physicalMainRepo,
      [
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=normal",
        "--ignore-submodules=none"
      ],
      {
        readOnly: true,
        maxBuffer: GIT_LISTING_MAX_BUFFER_BYTES,
        signal: options?.signal
      }
    ),
    detectMainCheckoutGitOperation(physicalMainRepo, exec, options?.signal),
    Promise.resolve(options?.isBusy !== undefined ? options.isBusy() : false)
  ]);

  const headCommit = headRaw !== null && COMMIT_HEX_RE.test(headRaw) ? headRaw.toLowerCase() : "";
  const branch = branchRaw ?? "";
  let { dirtyFiles, conflicts } = countPorcelainStatusEntries(statusRes.stdout);

  if (dirtyFiles === 0) {
    const masked = await hasTrackedPathsMaskedByIndex(physicalMainRepo, {
      execGit: exec,
      signal: options?.signal
    });
    if (masked) {
      dirtyFiles = 1;
    }
  }

  return Object.freeze({
    branch,
    headCommit,
    dirtyFiles,
    conflicts,
    gitOperation,
    busy: Boolean(busyValue)
  });
}

export function computeLinkedWorktreeKey(
  mainRepoRoot: string,
  wtPhysicalPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  return createHash("sha256")
    .update(`${normalizeComparablePath(mainRepoRoot, platform)}\0${normalizeComparablePath(wtPhysicalPath, platform)}`)
    .digest("hex");
}

export interface LinkedWorktreeSummary {
  readonly worktreeKey: string;
  readonly path: string;
  readonly name: string;
  readonly branch: string;
  readonly headCommit: string;
  readonly managed: boolean;
  readonly locked: boolean;
  readonly dirtyFiles: number;
}

export interface ListLinkedWorktreesWithDirtyProbeOptions {
  readonly isManagedWorktreePath?: IsManagedWorktreePathFn;
  readonly maxDirtyProbes?: number;
  readonly probeConcurrency?: number;
  readonly probeTimeoutMs?: number;
  readonly execGit?: GitExecFn;
  readonly realpath?: (p: string) => Promise<string>;
  readonly signal?: AbortSignal;
}

export async function listLinkedWorktreesWithDirtyProbe(
  mainRepoRoot: string,
  options?: ListLinkedWorktreesWithDirtyProbeOptions
): Promise<readonly LinkedWorktreeSummary[]> {
  const exec = options?.execGit ?? defaultExecGit;
  const physicalMainRepo = await resolveMainRepoRoot(mainRepoRoot, {
    execGit: exec,
    realpath: options?.realpath,
    signal: options?.signal
  });

  if (physicalMainRepo === null) {
    return Object.freeze([]);
  }

  const allLinked = await listPorcelainWorktrees(physicalMainRepo, {
    execGit: exec,
    realpath: options?.realpath,
    signal: options?.signal
  });

  const activeLinked = allLinked.filter(
    (entry) =>
      !entry.prunable
      && entry.pathExists
      && entry.isDirectory
      && !entry.isSymbolicLink
      && !entry.aliasedRegistration
  );

  if (activeLinked.length === 0) {
    return Object.freeze([]);
  }

  const maxProbes = Math.max(0, options?.maxDirtyProbes ?? LINKED_WORKTREE_DIRTY_PROBE_MAX);
  const probeConcurrency = options?.probeConcurrency ?? LINKED_WORKTREE_DIRTY_PROBE_CONCURRENCY;
  const probeTimeoutMs = options?.probeTimeoutMs ?? LINKED_WORKTREE_DIRTY_PROBE_TIMEOUT_MS;

  const toProbe = activeLinked.slice(0, maxProbes);
  const probedCounts = await mapWithConcurrency(
    toProbe,
    probeConcurrency,
    async (entry): Promise<number> => {
      try {
        if (await inspectGitLink(entry.physicalPath) === false) return -1;
        const statusRes = await exec(
          entry.physicalPath,
          [
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=normal",
            "--ignore-submodules=none"
          ],
          {
            readOnly: true,
            timeoutMs: probeTimeoutMs,
            maxBuffer: GIT_LISTING_MAX_BUFFER_BYTES,
            signal: options?.signal
          }
        );
        return countPorcelainStatusEntries(statusRes.stdout).dirtyFiles;
      } catch {
        return -1;
      }
    }
  );

  const items: LinkedWorktreeSummary[] = activeLinked.map((entry, idx) => {
    const dirtyFiles = idx < probedCounts.length ? (probedCounts[idx] ?? -1) : -1;
    const managed = options?.isManagedWorktreePath !== undefined
      ? options.isManagedWorktreePath(entry.physicalPath, entry.branch)
      : false;
    return Object.freeze({
      worktreeKey: computeLinkedWorktreeKey(physicalMainRepo, entry.physicalPath),
      path: entry.physicalPath,
      name: basename(entry.physicalPath),
      branch: entry.branch ?? "",
      headCommit: entry.headCommit,
      managed,
      locked: entry.locked,
      dirtyFiles
    });
  });

  return Object.freeze(items);
}

export type MainBranchCheckoutStrategy = "clean" | "carry" | "stash";

export type MainBranchCheckoutConflictCode =
  | "DIRTY_TREE"
  | "CHECKOUT_CONFLICT"
  | "BUSY"
  | "GIT_OPERATION";

export interface CheckoutMainBranchRequest {
  readonly branch: string;
  readonly strategy: MainBranchCheckoutStrategy;
  readonly isBusy?: () => Promise<boolean> | boolean;
  readonly execGit?: GitExecFn;
  readonly realpath?: (p: string) => Promise<string>;
  readonly signal?: AbortSignal;
}

export interface CheckoutMainBranchResult {
  readonly ok: boolean;
  readonly status: MainCheckoutStatus;
  readonly conflictCode?: MainBranchCheckoutConflictCode;
  readonly previousBranch?: string;
  readonly stashCommit?: string;
  readonly message?: string;
}

interface ResolvedTargetBranch {
  readonly localBranch: string;
  readonly localExists: boolean;
  readonly trackingRemoteRef?: string;
}

export async function resolveCheckoutTargetBranch(
  physicalMainRepo: string,
  rawInput: string,
  execGit: GitExecFn,
  signal?: AbortSignal
): Promise<ResolvedTargetBranch | null> {
  const input = rawInput.trim();
  if (
    input.length === 0
    || input.length > 1_024
    || input.startsWith("-")
    || input.includes("\0")
    || /[\r\n]/u.test(input)
  ) {
    return null;
  }

  const remotesOut = await optionalGitTrimmed(physicalMainRepo, ["remote"], execGit, signal);
  const remotes = (remotesOut ?? "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort((left, right) => right.length - left.length);

  const commitExists = async (ref: string): Promise<boolean> => {
    const rev = await optionalGitTrimmed(
      physicalMainRepo,
      ["rev-parse", "--verify", `${ref}^{commit}`],
      execGit,
      signal
    );
    return rev !== null && COMMIT_HEX_RE.test(rev);
  };

  const validBranchName = async (candidate: string): Promise<boolean> => {
    if (!candidate || candidate.startsWith("-") || candidate === "HEAD") {
      return false;
    }
    try {
      await execGit(
        physicalMainRepo,
        ["check-ref-format", "--branch", candidate],
        { readOnly: true, timeoutMs: 5_000, signal }
      );
      return true;
    } catch {
      return false;
    }
  };

  if (input.startsWith("refs/heads/")) {
    const localBranch = input.slice("refs/heads/".length);
    if (!(await validBranchName(localBranch))) {
      return null;
    }
    if (await commitExists(`refs/heads/${localBranch}`)) {
      return { localBranch, localExists: true };
    }
    return null;
  }

  if (input.startsWith("refs/remotes/")) {
    if (input.endsWith("/HEAD")) {
      return null;
    }
    const matchedRemote = remotes.find((remote) => input.startsWith(`refs/remotes/${remote}/`));
    const remotePrefix = matchedRemote !== undefined
      ? `refs/remotes/${matchedRemote}/`
      : input.startsWith("refs/remotes/origin/")
        ? "refs/remotes/origin/"
        : undefined;
    if (remotePrefix === undefined) {
      return null;
    }
    const localBranch = input.slice(remotePrefix.length);
    if (!(await validBranchName(localBranch)) || !(await commitExists(input))) {
      return null;
    }
    const localExists = await commitExists(`refs/heads/${localBranch}`);
    return {
      localBranch,
      localExists,
      ...(localExists ? {} : { trackingRemoteRef: input })
    };
  }

  // Short branch name (e.g. "feature/foo" or "origin/feature/foo").
  if ((await validBranchName(input)) && (await commitExists(`refs/heads/${input}`))) {
    return { localBranch: input, localExists: true };
  }

  // Check if input is "<remote>/<branch>" matching an existing remote tracking ref.
  for (const remote of remotes.length > 0 ? remotes : ["origin"]) {
    if (input.startsWith(`${remote}/`)) {
      const subBranch = input.slice(remote.length + 1);
      const remoteRef = `refs/remotes/${remote}/${subBranch}`;
      if (subBranch !== "HEAD" && (await validBranchName(subBranch)) && (await commitExists(remoteRef))) {
        const localExists = await commitExists(`refs/heads/${subBranch}`);
        return {
          localBranch: subBranch,
          localExists,
          ...(localExists ? {} : { trackingRemoteRef: remoteRef })
        };
      }
    }
  }

  // Check if "refs/remotes/origin/<input>" (or a unique remote tracking ref) exists for "<input>".
  if (await validBranchName(input)) {
    const originRef = `refs/remotes/origin/${input}`;
    if (await commitExists(originRef)) {
      return {
        localBranch: input,
        localExists: false,
        trackingRemoteRef: originRef
      };
    }
    const matchingRemoteRefs: string[] = [];
    for (const remote of remotes) {
      if (remote === "origin") {
        continue;
      }
      const candidateRef = `refs/remotes/${remote}/${input}`;
      if (await commitExists(candidateRef)) {
        matchingRemoteRefs.push(candidateRef);
      }
    }
    if (matchingRemoteRefs.length === 1 && matchingRemoteRefs[0] !== undefined) {
      return {
        localBranch: input,
        localExists: false,
        trackingRemoteRef: matchingRemoteRefs[0]
      };
    }
  }

  return null;
}

export async function isBranchOccupiedByLinkedWorktree(
  physicalMainRepo: string,
  localBranch: string,
  execGit: GitExecFn,
  signal?: AbortSignal
): Promise<boolean> {
  const res = await execGit(
    physicalMainRepo,
    ["worktree", "list", "--porcelain", "-z"],
    {
      readOnly: true,
      maxBuffer: GIT_LISTING_MAX_BUFFER_BYTES,
      signal
    }
  );
  const records = parsePorcelainWorktreeRecords(res.stdout);
  return records.slice(1).some((record) => record.branch === localBranch);
}

async function buildStashIdentityArgs(
  physicalMainRepo: string,
  execGit: GitExecFn,
  signal?: AbortSignal
): Promise<readonly string[]> {
  const [name, email] = await Promise.all([
    optionalGitTrimmed(physicalMainRepo, ["config", "--get", "user.name"], execGit, signal),
    optionalGitTrimmed(physicalMainRepo, ["config", "--get", "user.email"], execGit, signal)
  ]);
  const prefix: string[] = [];
  if (!name) {
    prefix.push("-c", "user.name=Joko");
  }
  if (!email) {
    prefix.push("-c", "user.email=worktree@joko.local");
  }
  return prefix;
}

// The two halves of a Joko stash round trip must agree on working-tree
// bytes. Host defaults can otherwise rewrite LF drafts on Windows. Keep
// repository attributes and the user's config for all ordinary Git commands.
const stashOptions = ["-c", "core.autocrlf=false"] as const;

export async function applyReviewedStash(
  physicalMainRepo: string,
  stashCommit: string,
  execGit: GitExecFn,
  signal?: AbortSignal
): Promise<void> {
  await execGit(physicalMainRepo, [...stashOptions, "stash", "apply", "--index", stashCommit], {
    readOnly: false,
    signal
  });
  const ids = await execGit(physicalMainRepo, ["stash", "list", "--format=%H"], { readOnly: true, signal });
  const position = ids.stdout.split(/\r?\n/u).indexOf(stashCommit);
  if (position < 0) return;
  const ref = `stash@{${position}}`;
  const current = await optionalGitTrimmed(physicalMainRepo, ["rev-parse", "--verify", ref], execGit, signal);
  if (current === stashCommit) await execGit(physicalMainRepo, ["stash", "drop", ref], { readOnly: false, signal });
}

export async function checkoutMainBranch(
  mainRepoRoot: string,
  request: CheckoutMainBranchRequest
): Promise<CheckoutMainBranchResult> {
  if (
    request.strategy !== "clean"
    && request.strategy !== "carry"
    && request.strategy !== "stash"
  ) {
    throw new WorktreeServiceError("INVALID_ARGUMENT", "Unsupported branch checkout strategy.");
  }

  const exec = request.execGit ?? defaultExecGit;
  const realpathFn = request.realpath ?? realpath;
  const physicalMainRepo = await resolveMainRepoRoot(mainRepoRoot, {
    execGit: exec,
    realpath: realpathFn,
    signal: request.signal
  });

  if (physicalMainRepo === null) {
    throw new WorktreeServiceError(
      "NOT_GIT_REPOSITORY",
      "Main branch checkout requires a non-bare Git repository."
    );
  }

  return withWorktreeSourceLock(
    physicalMainRepo,
    async (): Promise<CheckoutMainBranchResult> => {
      const before = await inspectMainCheckout(physicalMainRepo, {
        isBusy: request.isBusy,
        execGit: exec,
        realpath: realpathFn,
        signal: request.signal
      });

      if (before.busy) {
        return Object.freeze({
          ok: false,
          conflictCode: "BUSY",
          status: before,
          message: "Main workspace has an active task running."
        });
      }

      if (before.gitOperation !== "" || before.conflicts > 0) {
        return Object.freeze({
          ok: false,
          conflictCode: "GIT_OPERATION",
          status: before,
          message: "Main workspace has an unfinished Git operation or merge conflict."
        });
      }

      const resolvedTarget = await resolveCheckoutTargetBranch(
        physicalMainRepo,
        request.branch,
        exec,
        request.signal
      );

      if (resolvedTarget === null) {
        return Object.freeze({
          ok: false,
          conflictCode: "CHECKOUT_CONFLICT",
          status: before,
          message: `Target branch '${request.branch}' could not be resolved.`
        });
      }

      const previousBranch = before.branch || before.headCommit;

      // An explicit origin refresh may still fast-forward the current branch.
      // Honor the reviewed stash choice before that merge touches the worktree.
      const saveCurrent = request.branch.startsWith("refs/remotes/origin/")
        && request.strategy === "stash" && before.dirtyFiles > 0;
      if (resolvedTarget.localExists && before.branch === resolvedTarget.localBranch && !saveCurrent) {
        return Object.freeze({
          ok: true,
          status: before,
          previousBranch
        });
      }

      if (
        await isBranchOccupiedByLinkedWorktree(
          physicalMainRepo,
          resolvedTarget.localBranch,
          exec,
          request.signal
        )
      ) {
        return Object.freeze({
          ok: false,
          conflictCode: "CHECKOUT_CONFLICT",
          status: before,
          message: `Branch '${resolvedTarget.localBranch}' is already checked out in a linked worktree.`
        });
      }

      if (request.strategy === "clean" && before.dirtyFiles > 0) {
        return Object.freeze({
          ok: false,
          conflictCode: "DIRTY_TREE",
          status: before,
          message: "Main workspace has uncommitted changes."
        });
      }

      const switchArgs: string[] = resolvedTarget.localExists
        ? ["switch", "--no-overwrite-ignore", resolvedTarget.localBranch]
        : [
            "switch",
            "--no-overwrite-ignore",
            "-c",
            resolvedTarget.localBranch,
            "--track",
            resolvedTarget.trackingRemoteRef!
          ];

      let stashCommit: string | undefined;
      if (request.strategy === "stash" && before.dirtyFiles > 0) {
        if (
          await hasTrackedPathsMaskedByIndex(physicalMainRepo, {
            execGit: exec,
            signal: request.signal
          })
        ) {
          return Object.freeze({
            ok: false,
            conflictCode: "CHECKOUT_CONFLICT",
            status: before,
            message: "Cannot stash files masked by assume-unchanged or skip-worktree index flags."
          });
        }

        const previousTopStash = (
          await optionalGitTrimmed(
            physicalMainRepo,
            ["rev-parse", "--verify", "refs/stash^{commit}"],
            exec,
            request.signal
          )
        )?.toLowerCase();

        const identityArgs = await buildStashIdentityArgs(physicalMainRepo, exec, request.signal);
        const stashMessage = `joko-branch-switch:${previousBranch}`;

        try {
          await exec(
            physicalMainRepo,
            [...identityArgs, ...stashOptions, "stash", "push", "--include-untracked", "-m", stashMessage],
            { readOnly: false, signal: request.signal }
          );
        } catch (error) {
          const refreshed = await inspectMainCheckout(physicalMainRepo, {
            isBusy: request.isBusy,
            execGit: exec,
            realpath: realpathFn,
            signal: request.signal
          });
          return Object.freeze({
            ok: false,
            conflictCode: "CHECKOUT_CONFLICT",
            status: refreshed,
            message: error instanceof Error ? error.message : String(error)
          });
        }

        const newTopStash = (
          await optionalGitTrimmed(
            physicalMainRepo,
            ["rev-parse", "--verify", "refs/stash^{commit}"],
            exec,
            request.signal
          )
        )?.toLowerCase();

        const postStashStatus = await inspectMainCheckout(physicalMainRepo, {
          isBusy: request.isBusy,
          execGit: exec,
          realpath: realpathFn,
          signal: request.signal
        });

        if (
          !newTopStash
          || !COMMIT_HEX_RE.test(newTopStash)
          || newTopStash === previousTopStash
          || postStashStatus.dirtyFiles > 0
        ) {
          return Object.freeze({
            ok: false,
            conflictCode: "CHECKOUT_CONFLICT",
            status: postStashStatus,
            message: "Unable to stash all uncommitted changes cleanly before switching."
          });
        }
        stashCommit = newTopStash;
      }

      try {
        await exec(physicalMainRepo, switchArgs, {
          readOnly: false,
          signal: request.signal
        });
      } catch (error) {
        // If we stashed changes and switch failed while still on the original branch, restore the stash!
        if (stashCommit !== undefined) {
          const currentBranch = await optionalGitTrimmed(
            physicalMainRepo,
            ["symbolic-ref", "--quiet", "--short", "HEAD"],
            exec,
            request.signal
          );
          if ((currentBranch ?? "") === before.branch) {
            await applyReviewedStash(
              physicalMainRepo,
              stashCommit,
              exec,
              request.signal
            ).catch(() => undefined);
          }
        }
        const afterFailure = await inspectMainCheckout(physicalMainRepo, {
          isBusy: request.isBusy,
          execGit: exec,
          realpath: realpathFn,
          signal: request.signal
        });
        return Object.freeze({
          ok: false,
          conflictCode: "CHECKOUT_CONFLICT",
          status: afterFailure,
          message: error instanceof Error ? error.message : String(error)
        });
      }

      const after = await inspectMainCheckout(physicalMainRepo, {
        isBusy: request.isBusy,
        execGit: exec,
        realpath: realpathFn,
        signal: request.signal
      });

      return Object.freeze({
        ok: true,
        status: after,
        previousBranch,
        ...(stashCommit !== undefined ? { stashCommit } : {})
      });
    },
    request.signal
  );
}

export interface UndoMainBranchCheckoutRequest {
  readonly previousBranch: string;
  readonly stashCommit?: string;
  readonly isBusy?: () => Promise<boolean> | boolean;
  readonly execGit?: GitExecFn;
  readonly realpath?: (p: string) => Promise<string>;
  readonly signal?: AbortSignal;
}

export interface UndoMainBranchCheckoutResult {
  readonly ok: boolean;
  readonly status: MainCheckoutStatus;
  readonly conflictCode?: MainBranchCheckoutConflictCode;
  readonly message?: string;
}

export async function undoMainBranchCheckout(
  mainRepoRoot: string,
  request: UndoMainBranchCheckoutRequest
): Promise<UndoMainBranchCheckoutResult> {
  const previousTarget = request.previousBranch.trim();
  if (
    previousTarget.length === 0
    || previousTarget.startsWith("-")
    || previousTarget.includes("\0")
    || /[\r\n]/u.test(previousTarget)
  ) {
    throw new WorktreeServiceError("INVALID_ARGUMENT", "previousBranch is invalid.");
  }
  if (request.stashCommit !== undefined && !COMMIT_HEX_RE.test(request.stashCommit.trim())) {
    throw new WorktreeServiceError("INVALID_ARGUMENT", "stashCommit must be a valid commit SHA.");
  }

  const exec = request.execGit ?? defaultExecGit;
  const realpathFn = request.realpath ?? realpath;
  const physicalMainRepo = await resolveMainRepoRoot(mainRepoRoot, {
    execGit: exec,
    realpath: realpathFn,
    signal: request.signal
  });

  if (physicalMainRepo === null) {
    throw new WorktreeServiceError(
      "NOT_GIT_REPOSITORY",
      "Main branch checkout undo requires a non-bare Git repository."
    );
  }

  return withWorktreeSourceLock(
    physicalMainRepo,
    async (): Promise<UndoMainBranchCheckoutResult> => {
      const before = await inspectMainCheckout(physicalMainRepo, {
        isBusy: request.isBusy,
        execGit: exec,
        realpath: realpathFn,
        signal: request.signal
      });

      if (before.busy) {
        return Object.freeze({
          ok: false,
          conflictCode: "BUSY",
          status: before,
          message: "Main workspace has an active task running."
        });
      }

      if (before.gitOperation !== "" || before.conflicts > 0) {
        return Object.freeze({
          ok: false,
          conflictCode: "GIT_OPERATION",
          status: before,
          message: "Main workspace has an unfinished Git operation or merge conflict."
        });
      }

      if (before.dirtyFiles > 0) {
        return Object.freeze({
          ok: false,
          conflictCode: "DIRTY_TREE",
          status: before,
          message: "Main workspace has uncommitted changes on the current branch."
        });
      }

      const normalizedStash = request.stashCommit?.trim().toLowerCase();
      if (normalizedStash !== undefined) {
        const verifiedStash = await optionalGitTrimmed(
          physicalMainRepo,
          ["rev-parse", "--verify", `${normalizedStash}^{commit}`],
          exec,
          request.signal
        );
        if (verifiedStash === null || verifiedStash.toLowerCase() !== normalizedStash) {
          return Object.freeze({
            ok: false,
            conflictCode: "CHECKOUT_CONFLICT",
            status: before,
            message: "Stash commit is no longer present in the repository."
          });
        }
      }

      const localRefCommit = await optionalGitTrimmed(
        physicalMainRepo,
        ["rev-parse", "--verify", `refs/heads/${previousTarget}^{commit}`],
        exec,
        request.signal
      );

      if (localRefCommit !== null) {
        if (
          await isBranchOccupiedByLinkedWorktree(
            physicalMainRepo,
            previousTarget,
            exec,
            request.signal
          )
        ) {
          return Object.freeze({
            ok: false,
            conflictCode: "CHECKOUT_CONFLICT",
            status: before,
            message: `Branch '${previousTarget}' is checked out in a linked worktree.`
          });
        }
      } else if (!COMMIT_HEX_RE.test(previousTarget)) {
        return Object.freeze({
          ok: false,
          conflictCode: "CHECKOUT_CONFLICT",
          status: before,
          message: `Previous branch '${previousTarget}' no longer exists.`
        });
      }

      const switchBackArgs = localRefCommit !== null
        ? ["switch", "--no-overwrite-ignore", previousTarget]
        : ["switch", "--no-overwrite-ignore", "--detach", previousTarget];

      try {
        await exec(physicalMainRepo, switchBackArgs, {
          readOnly: false,
          signal: request.signal
        });

        if (normalizedStash !== undefined) {
          await applyReviewedStash(
            physicalMainRepo,
            normalizedStash,
            exec,
            request.signal
          );
        }
      } catch (error) {
        const refreshed = await inspectMainCheckout(physicalMainRepo, {
          isBusy: request.isBusy,
          execGit: exec,
          realpath: realpathFn,
          signal: request.signal
        });
        return Object.freeze({
          ok: false,
          conflictCode: "CHECKOUT_CONFLICT",
          status: refreshed,
          message: error instanceof Error ? error.message : String(error)
        });
      }

      const after = await inspectMainCheckout(physicalMainRepo, {
        isBusy: request.isBusy,
        execGit: exec,
        realpath: realpathFn,
        signal: request.signal
      });

      return Object.freeze({
        ok: true,
        status: after
      });
    },
    request.signal
  );
}
