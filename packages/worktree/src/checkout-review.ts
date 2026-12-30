import { createHash } from "node:crypto";
import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { fetchTrackingBranch, withLocalBranchMutation } from "./branch-sync.js";
import { WorktreeServiceError } from "./errors.js";
import { defaultExecGit, hasTrackedPathsMaskedByIndex, normalizeComparablePath, type GitExecFn } from "./idle-cleanup.js";
import {
  applyReviewedStash, checkoutMainBranch, inspectMainCheckout, isBranchOccupiedByLinkedWorktree,
  resolveCheckoutTargetBranch, undoMainBranchCheckout, type MainBranchCheckoutStrategy, type MainCheckoutStatus
} from "./main-checkout.js";
import { WorktreeOperationControl } from "./operation.js";
import { assertReadOnlyGitReady, READ_ONLY_GIT_ENV, readOnlyStatusConfig } from "./read-only-git.js";
import { withWorktreeSourceLock } from "./source-use.js";

export interface CheckoutFile {
  readonly path: string;
  readonly status: string;
  readonly added?: number;
  readonly removed?: number;
}
export interface BranchCheckoutReview {
  readonly revision: string;
  readonly sourceRef: string;
  readonly destination: string;
  readonly status: MainCheckoutStatus;
  readonly files: readonly CheckoutFile[];
  readonly ignoredCollisions: readonly string[];
  readonly carryAllowed: boolean;
  readonly blocked?: string;
  readonly stashes: readonly { readonly branch: string; readonly commit: string }[];
}
export type BranchCheckoutAction =
  | { readonly kind: "switch"; readonly sourceRef: string; readonly strategy: MainBranchCheckoutStrategy }
  | { readonly kind: "undo"; readonly previousBranch: string; readonly previousHead: string; readonly stashCommit?: string }
  | { readonly kind: "restore"; readonly stashCommit: string };
export interface BranchCheckoutResult {
  readonly ok: boolean;
  readonly review: BranchCheckoutReview;
  readonly conflictCode?: string;
  readonly previousBranch?: string;
  readonly previousHead?: string;
  readonly stashCommit?: string;
  readonly undoApplied?: boolean;
  readonly fetchedCommits?: number;
}
interface Options {
  readonly isBusy?: () => Promise<boolean> | boolean;
  readonly signal?: AbortSignal;
}

const invalid = () => new WorktreeServiceError("INVALID_ARGUMENT", "Select an exact project branch and review its local changes.");
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
async function checkoutGit(root: string, signal?: AbortSignal): Promise<GitExecFn> {
  const control = new WorktreeOperationControl({ signal }, 30_000);
  await assertReadOnlyGitReady(root, control);
  const config = await readOnlyStatusConfig(root, control);
  return (cwd, args, options) => options?.readOnly === false
    ? defaultExecGit(cwd, ["-c", "core.fsmonitor=false", ...args], options)
    : defaultExecGit(cwd, [...config, ...args], { ...options, extraEnv: READ_ONLY_GIT_ENV });
}
const lines = (raw: string) => raw.split("\0").filter(Boolean);
const overlaps = (a: string, b: string) => a === b || a.startsWith(b + "/") || b.startsWith(a + "/");

async function describeChanges(root: string, raw: string, git: GitExecFn, signal?: AbortSignal) {
  const files: CheckoutFile[] = [];
  const hash = createHash("sha256").update(raw);
  // Porcelain v2 with renames disabled includes both HEAD and index blob
  // identities. Bind working bytes as well, including untracked files.
  let budget = 32 * 1024 * 1024;
  for (const line of lines(raw)) {
    signal?.throwIfAborted();
    const parts = line.split(" ");
    const path = parts.slice(parts[0] === "1" ? 8 : parts[0] === "u" ? 10 : 1).join(" ");
    if (!path || path.includes("\ufffd") || path.split("/").some(part => part === "." || part === "..")) throw invalid();
    const status = parts[0] === "?" ? "??" : parts[1]!.replaceAll(".", " ");
    files.push({ path, status });
    const full = join(root, path);
    try {
      const info = await lstat(full, { bigint: true });
      const parent = relative(root, await realpath(dirname(full)));
      if (parent === ".." || parent.startsWith(".." + sep) || parent !== relative(root, dirname(full))) throw invalid();
      hash.update([path, info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join("\0"));
      if (info.isSymbolicLink()) hash.update(await readlink(full));
      else if (info.isFile() && info.size <= budget) {
        budget -= Number(info.size);
        hash.update(await readFile(full, { signal }));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      hash.update("missing");
    }
  }
  if (files.length && !files.some(file => file.status.includes("U"))) {
    const stats = await git(root, ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
      "--numstat", "-z", "HEAD", "--", ...files.slice(0, 3).map(file => file.path)], { signal });
    for (const line of lines(stats.stdout)) {
      const match = /^(\d+)\t(\d+)\t([\s\S]+)$/u.exec(line);
      const index = match ? files.findIndex(file => file.path === match[3]) : -1;
      if (match && index >= 0) files[index] = { ...files[index]!, added: Number(match[1]), removed: Number(match[2]) };
    }
  }
  return { files, fingerprint: hash.digest("hex") };
}

async function repository(root: string, signal?: AbortSignal) {
  const dir = await realpath(root);
  const git = await checkoutGit(dir, signal);
  const common = await realpath((await git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { signal })).stdout.trim());
  if (normalizeComparablePath(common) !== normalizeComparablePath(join(dir, ".git"))) throw invalid();
  const identity = await Promise.all([dir, common].map(async path => {
    const stat = await lstat(path, { bigint: true });
    return [path, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
  }));
  const log = await lstat(join(common, "logs", "HEAD"), { bigint: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  });
  if (log) identity.push([String(log.ino), String(log.size), String(log.mtimeNs)]);
  return { dir, common, identity, git };
}

export async function reviewMainBranchCheckout(root: string, sourceRef: string, options: Options = {}): Promise<BranchCheckoutReview> {
  return (await inspectCheckout(root, sourceRef, options)).review;
}

async function inspectCheckout(root: string, sourceRef: string, options: Options) {
  const { dir, identity, git } = await repository(root, options.signal);
  const { signal } = options;
  const read = async (...args: string[]) => (await git(dir, args, { signal, readOnly: true })).stdout;
  if (sourceRef && !/^refs\/(heads|remotes)\/[^\p{Cc}]+$/u.test(sourceRef)) throw invalid();
  const [status, raw, stashList, target] = await Promise.all([
    inspectMainCheckout(dir, { ...options, execGit: git }),
    read("status", "--porcelain=v2", "--no-renames", "-z", "--untracked-files=all", "--ignore-submodules=none"),
    read("stash", "list", "--format=%H%x00%gs", "-z"),
    sourceRef ? resolveCheckoutTargetBranch(dir, sourceRef, git, signal) : undefined
  ]);
  const stashes: { branch: string; commit: string }[] = [];
  const records = stashList.split("\0");
  for (let i = 0; i + 1 < records.length; i += 2) {
    const match = /: joko-branch-switch:(\S+)$/u.exec(records[i + 1]!);
    if (match && sha.test(records[i]!)) stashes.push({ commit: records[i]!, branch: match[1]! });
  }
  let blocked = status.busy ? "BUSY" : status.gitOperation || status.conflicts ? "GIT_OPERATION"
    : !status.headCommit || target === null ? "MISSING" : undefined;
  const { files, fingerprint } = status.headCommit ? await describeChanges(dir, raw, git, signal) : { files: [], fingerprint: raw };
  if (!blocked && status.dirtyFiles && await hasTrackedPathsMaskedByIndex(dir, { execGit: git, signal })) blocked = "MASKED";
  const destination = target?.localBranch ?? "";
  let carryAllowed = true;
  let commit = "";
  let remoteCommit = "", originUrls = "", fastForward = "", diverged = false;
  const origin = !!target && sourceRef === "refs/remotes/origin/" + destination;
  const ignoredCollisions: string[] = [];
  if (target && !blocked) {
    const ref = target.localExists ? "refs/heads/" + destination : target.trackingRemoteRef!;
    commit = (await read("rev-parse", "--verify", ref + "^{commit}")).trim();
    if (sourceRef.startsWith("refs/remotes/")) {
      remoteCommit = (await read("rev-parse", "--verify", sourceRef + "^{commit}")).trim();
      if (origin) {
        const remote = await read("for-each-ref", "--format=%(symref)", sourceRef);
        originUrls = (await read("remote", "get-url", "--all", "--", "origin")).trim();
        if (remote.trim() || !originUrls || !sha.test(remoteCommit)) throw invalid();
      }
      if (remoteCommit !== commit) {
        const [ahead, behind] = (await read("rev-list", "--left-right", "--count", commit + "..." + remoteCommit))
          .trim().split(/\s+/u).map(Number);
        if (!Number.isSafeInteger(ahead) || !Number.isSafeInteger(behind)) throw invalid();
        // The tracking ref may still show an old divergence after an upstream
        // resolution. Decide only against the result of the explicit fetch.
        if (!origin) blocked = "DIVERGED";
        else if (ahead && behind) diverged = true;
        else if (behind) fastForward = remoteCommit;
      }
    }
    if (await isBranchOccupiedByLinkedWorktree(dir, destination, git, signal)) blocked = "OCCUPIED";
    const incoming = lines(await read("diff", "--name-only", "--no-renames", "-z", status.headCommit, commit, "--"));
    if (fastForward) incoming.push(...lines(await read("diff", "--name-only", "--no-renames", "-z", commit, fastForward, "--")));
    if (incoming.length) {
      carryAllowed = !files.some(file => incoming.some(path => overlaps(file.path, path)));
      const ignored = lines(await read("ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"));
      const candidates = incoming.filter(path => ignored.some(entry => overlaps(entry.replace(/\/$/u, ""), path)));
      for (let i = 0; i < candidates.length; i += 64) {
        const paths = candidates.slice(i, i + 64);
        ignoredCollisions.push(...lines(await read("--literal-pathspecs", "ls-files", "-z", "--others", "--ignored",
          "--exclude-standard", "--", ...paths)));
      }
      if (ignoredCollisions.length) blocked = "IGNORED_COLLISION";
    }
  }
  const localRevision = createHash("sha256").update(JSON.stringify([identity, status, sourceRef, destination,
    target?.localExists ? commit : null, originUrls, fingerprint, stashes])).digest("hex");
  const revision = createHash("sha256").update(JSON.stringify([localRevision, remoteCommit, blocked,
    ignoredCollisions, carryAllowed])).digest("hex");
  const review: BranchCheckoutReview = { revision, sourceRef, destination, status, files, ignoredCollisions,
    carryAllowed: carryAllowed && !blocked, ...(blocked && { blocked }), stashes };
  return { review, localRevision, origin, commit, remoteCommit, fastForward, diverged };
}

export async function applyMainBranchCheckout(root: string, input: Options & {
  readonly action: BranchCheckoutAction;
  readonly expectedRevision: string;
  readonly assertCurrent: () => void;
}): Promise<BranchCheckoutResult> {
  const { dir, common, git } = await repository(root, input.signal);
  const { action, signal } = input;
  if (action.kind === "restore" && !sha.test(action.stashCommit)) throw invalid();
  return withLocalBranchMutation(common, () => withWorktreeSourceLock(dir, async () => {
    const source = action.kind === "switch" ? action.sourceRef : "";
    let selected = await inspectCheckout(dir, source, input);
    let before = selected.review;
    input.assertCurrent();
    const reject = (conflictCode: string) => ({ ok: false, conflictCode, review: before });
    if (before.blocked) return reject(before.blocked);
    if (before.revision !== input.expectedRevision) return reject("CHANGED");
    let started = false;
    const guarded: GitExecFn = async (cwd, args, options) => {
      if (options?.readOnly === false) {
        if (!started) {
          const latest = await reviewMainBranchCheckout(dir, source, input);
          if (latest.blocked || latest.revision !== before.revision) throw invalid();
          started = true;
        }
        if (await input.isBusy?.()) throw new WorktreeServiceError("SESSION_CONFLICT", "The project is running a task.");
        input.assertCurrent();
      }
      return git(cwd, args, options);
    };
    const options = { isBusy: input.isBusy, execGit: guarded, signal };
    const refresh = async () => {
      input.assertCurrent();
      return reviewMainBranchCheckout(dir, "", input);
    };
    if (action.kind === "switch") {
      if (!source || !before.destination) return reject("MISSING");
      if (action.strategy === "carry" && !before.carryAllowed) return reject("CHECKOUT_CONFLICT");
      if (action.strategy === "clean" && before.status.dirtyFiles) return reject("DIRTY_TREE");
      let fetchedCommits = 0;
      if (selected.origin) {
        const control = new WorktreeOperationControl({ signal, assertCurrent: input.assertCurrent }, 6 * 60_000);
        try {
          input.assertCurrent();
          await fetchTrackingBranch(dir, "origin", before.destination, source, control);
        } catch {
          input.assertCurrent();
          return reject("FETCH_FAILED");
        }
        const fetched = await inspectCheckout(dir, source, input);
        input.assertCurrent();
        before = fetched.review;
        if (before.blocked) return reject(before.blocked);
        if (!fetched.origin || fetched.localRevision !== selected.localRevision) return reject("CHANGED");
        if (fetched.diverged) return reject("DIVERGED");
        if (action.strategy === "carry" && !before.carryAllowed) return reject("CHECKOUT_CONFLICT");
        fetchedCommits = Number((await git(dir, ["rev-list", "--count", selected.remoteCommit + ".." + fetched.remoteCommit],
          { signal })).stdout.trim());
        if (!Number.isSafeInteger(fetchedCommits) || fetchedCommits < 0 || fetchedCommits > 0xffff_ffff) throw invalid();
        selected = fetched;
      }
      const result = await checkoutMainBranch(dir, { ...options, branch: source, strategy: action.strategy });
      if (result.ok && selected.fastForward) {
        const live = await inspectCheckout(dir, source, input);
        if (live.review.blocked || live.review.status.branch !== before.destination || live.review.status.headCommit !== selected.commit
          || live.fastForward !== selected.fastForward || live.remoteCommit !== selected.remoteCommit || !live.review.carryAllowed) {
          return { ok: false, conflictCode: live.review.blocked ?? "CHANGED", review: await refresh() };
        }
        try {
          await guarded(dir, ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", selected.fastForward],
            { readOnly: false, signal });
        } catch {
          return { ok: false, conflictCode: "CHECKOUT_CONFLICT", review: await refresh() };
        }
      }
      const review = await refresh();
      if (!result.ok || review.status.branch !== before.destination || review.status.headCommit !== (selected.fastForward || selected.commit)) {
        return { ok: false, conflictCode: result.conflictCode ?? "CHANGED", review };
      }
      return { ok: true, review, fetchedCommits, previousBranch: result.previousBranch, previousHead: before.status.headCommit,
        ...(result.stashCommit && { stashCommit: result.stashCommit }) };
    }
    const original = action.kind === "undo" ? action.previousBranch : before.status.branch || before.status.headCommit;
    if (action.stashCommit && !before.stashes.some(row => row.branch === original && row.commit === action.stashCommit)) {
      return reject("CHANGED");
    }
    if (action.kind === "restore") {
      if (before.status.dirtyFiles) return reject("DIRTY_TREE");
      try { await applyReviewedStash(dir, action.stashCommit, guarded, signal); }
      catch { return { ok: false, conflictCode: "CHECKOUT_CONFLICT", review: await refresh() }; }
      return { ok: true, review: await refresh() };
    }
    if (original !== action.previousHead) {
      const current = await git(dir, ["rev-parse", "--verify", "refs/heads/" + original + "^{commit}"], { signal })
        .catch(() => undefined);
      if (current?.stdout.trim() !== action.previousHead) return reject("CHANGED");
    }
    // A carried edit can return with the same ordinary switch, provided the
    // post-switch fingerprint and previous ref still match the receipt.
    const result = before.status.dirtyFiles && !action.stashCommit && original !== action.previousHead
      ? await checkoutMainBranch(dir, { ...options, branch: "refs/heads/" + original, strategy: "carry" })
      : await undoMainBranchCheckout(dir, { ...options, previousBranch: original, stashCommit: action.stashCommit });
    const review = await refresh();
    const undoApplied = (review.status.branch || review.status.headCommit) === original && review.status.headCommit === action.previousHead;
    return { ok: result.ok && undoApplied, review, undoApplied,
      ...(!result.ok || !undoApplied ? { conflictCode: result.conflictCode ?? "CHANGED" } : {}) };
  }, signal));
}
