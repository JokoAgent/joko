import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

import type { PersistedEvent } from "@joko/store";
import { readGitPatchPaths } from "./git-patch-paths.js";
import { workspaceGitArguments, workspaceGitEnvironment } from "./workspace-git-process.js";
import {
  isSensitiveReviewPath,
  MAX_REVIEW_SOURCE_DIFFS,
  type ReviewSourceBranchEvidence,
  type ReviewSourceDiffEvidence,
  type ReviewSourceGitSnapshot,
  type ReviewSourceWorkspaceEvidence
} from "./review-evidence.js";

export const MAX_ADDITIONAL_REVIEW_REPOSITORIES = 4;
const MAX_RESOLVED_TASK_DIRS = 40;
const MAX_MTIME_PROBES = 200;
const CLOCK_SKEW_MS = 2_000;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_ADDITIONAL_REPO_PATCH_CHARS = 250_000;
const MAX_UNTRACKED_PATCH_BYTES = 64 * 1024;
const MAX_ADDITIONAL_CONTENT_BYTES = 512 * 1024 * 1024;
const DIFF_ARGS = ["diff", "--full-index"];

const EDIT_TOOL_NAMES = new Set([
  "Edit", "Write", "MultiEdit", "NotebookEdit",
  "edit", "write", "file_change", "apply_patch"
]);
const SHELL_TOOL_NAMES = new Set(["Bash", "bash", "exec", "command"]);

export interface ReviewTouchedDir {
  readonly dir: string;
  readonly edited: boolean;
  readonly firstSeenAt: number | null;
}

export interface LoadedAdditionalReviewRepository {
  /** Safe display label (never a raw host path). */
  readonly label: string;
  readonly repoId: string;
  readonly workspace: ReviewSourceWorkspaceEvidence | null;
  readonly branch: ReviewSourceBranchEvidence | null;
  readonly branchUnavailableReason?: string;
  readonly git: ReviewSourceGitSnapshot;
}

export interface SkippedAdditionalReviewRepository {
  readonly label: string;
  readonly reason: "limit" | "unreadable";
}

export interface AdditionalReviewRepositoriesResult {
  readonly repos: readonly LoadedAdditionalReviewRepository[];
  readonly skipped: readonly SkippedAdditionalReviewRepository[];
  readonly uncheckedDirs: number;
}

interface CandidateRoot {
  readonly root: string;
  edited: boolean;
  firstSeenAt: number | null;
}

export function extractLeadingCdDir(
  command: string,
  primaryRoot: string,
  pathPlatform: NodeJS.Platform = process.platform
): string | null {
  const match = /^\s*cd\s+(?:--\s+)?(?:'([^'\n]+)'|"([^"\n]+)"|([^\s;&|]+))\s*&&/u.exec(command);
  const dir = match?.[1] ?? match?.[2] ?? match?.[3];
  const remaining = match ? command.slice(match[0].length) : "";
  const hasLaterSwitch = /(?:^|[\s;&|()'"])(?:cd|pushd|popd)(?=[\s;&|()'"]|$)/u.test(remaining);
  if (!dir || hasLaterSwitch || /[\x00-\x1f$`*?{}]/u.test(dir)) return null;
  const normalized = posixDriveToWin32(dir, pathPlatform);
  return isAbsolute(normalized) ? resolve(normalized) : resolve(primaryRoot, normalized);
}

function posixDriveToWin32(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32" || !value) return value;
  const match = /^\/([a-zA-Z])\/(.*)$/u.exec(value);
  return match ? `${match[1]!.toUpperCase()}:\\${match[2]!.replace(/\//gu, "\\")}` : value;
}

function resolveTouchedPath(candidate: string, primaryRoot: string, platform: NodeJS.Platform): string | null {
  const trimmed = candidate.trim();
  if (!trimmed || /[\0\r\n]/u.test(trimmed)) return null;
  const normalized = posixDriveToWin32(trimmed, platform);
  return isAbsolute(normalized) ? resolve(normalized) : resolve(primaryRoot, normalized);
}

export function collectSessionTouchedDirs(
  events: readonly PersistedEvent[],
  primaryRoot: string,
  platform: NodeJS.Platform = process.platform
): readonly ReviewTouchedDir[] {
  const byDir = new Map<string, { dir: string; edited: boolean; firstSeenAt: number | null }>();
  const add = (candidate: string | null, edited: boolean, emittedAt: number): void => {
    if (!candidate) return;
    let resolved: string;
    try { resolved = resolve(candidate); } catch { return; }
    const at = Number.isFinite(emittedAt) ? emittedAt : null;
    const existing = byDir.get(resolved);
    if (!existing) {
      byDir.set(resolved, { dir: resolved, edited, firstSeenAt: at });
      return;
    }
    existing.edited ||= edited;
    if (at !== null && (existing.firstSeenAt === null || at < existing.firstSeenAt)) {
      existing.firstSeenAt = at;
    }
  };

  for (const event of events) {
    if (event.payload.type !== "tool_start") continue;
    const toolName = event.payload.name;
    let parsed: Record<string, unknown> | undefined;
    try {
      const value = JSON.parse(event.payload.input) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      parsed = undefined;
    }
    if (!parsed) continue;
    if (EDIT_TOOL_NAMES.has(toolName)) {
      for (const field of ["file_path", "filePath", "path"] as const) {
        const raw = parsed[field];
        if (typeof raw === "string") {
          const full = resolveTouchedPath(raw, primaryRoot, platform);
          if (full) add(dirname(full), true, event.emittedAt);
        }
      }
      if (Array.isArray(parsed["changes"])) {
        for (const entry of parsed["changes"]) {
          if (entry && typeof entry === "object" && typeof (entry as { path?: unknown }).path === "string") {
            const full = resolveTouchedPath((entry as { path: string }).path, primaryRoot, platform);
            if (full) add(dirname(full), true, event.emittedAt);
          }
        }
      }
    }
    if (SHELL_TOOL_NAMES.has(toolName)) {
      if (typeof parsed["cwd"] === "string") {
        add(resolveTouchedPath(parsed["cwd"], primaryRoot, platform), false, event.emittedAt);
      }
      if (typeof parsed["command"] === "string") {
        add(extractLeadingCdDir(parsed["command"], primaryRoot, platform), false, event.emittedAt);
      }
    }
  }
  return [...byDir.values()];
}

export function isWithinDirectory(root: string, candidate: string): boolean {
  const fromRoot = relative(root, candidate);
  return fromRoot === "" || (!isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`));
}

function isSensitiveAbsoluteDir(candidate: string): boolean {
  const normalized = candidate.replace(/\\/gu, "/").replace(/^[A-Za-z]:/u, "").replace(/^\/+/u, "");
  if (!normalized) return false;
  return isSensitiveReviewPath(normalized);
}

function safeAdditionalRepoLabel(repoRoot: string, primaryRoot: string, index: number): string {
  if (isWithinDirectory(primaryRoot, repoRoot)) {
    const rel = relative(primaryRoot, repoRoot).split(sep).join("/");
    if (rel && rel !== "." && !rel.startsWith("..")) return rel;
  }
  const leaf = basename(repoRoot).replace(/[^\p{L}\p{N}._+-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 64) || "repo";
  return `[additional-repo]/${String(index + 1).padStart(2, "0")}-${leaf}`;
}

async function runGit(cwd: string, args: readonly string[], allowedExitCodes: readonly number[] = [0]): Promise<{ readonly exitCode: number; readonly stdout: string }> {
  return await new Promise((resolvePromise, rejectPromise) => {
    execFile(
      "git",
      workspaceGitArguments(args),
      { cwd, env: workspaceGitEnvironment(), timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_STDOUT_BYTES, encoding: "utf8", windowsHide: true },
      (error, stdout) => {
        if (!error) {
          resolvePromise({ exitCode: 0, stdout: typeof stdout === "string" ? stdout : "" });
          return;
        }
        const code = typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : -1;
        if (allowedExitCodes.includes(code)) {
          resolvePromise({ exitCode: code, stdout: typeof stdout === "string" ? stdout : "" });
          return;
        }
        rejectPromise(error);
      }
    );
  });
}

export async function resolveReviewRepoRoot(dir: string): Promise<string | null> {
  try {
    const info = await stat(dir);
    if (!info.isDirectory()) return null;
    const { stdout } = await runGit(dir, ["rev-parse", "--show-toplevel"]);
    const root = stdout.trim();
    if (!root) return null;
    return await realpath(root).catch(() => resolve(root));
  } catch {
    return null;
  }
}

export function additionalRepositoryHasChanges(repo: Pick<LoadedAdditionalReviewRepository, "workspace" | "branch">): boolean {
  return repo.workspace?.dirty === true || (repo.branch !== null && repo.branch.fileCount > 0);
}

export async function reviewRepositoryChangedSince(
  repoRoot: string,
  repo: Pick<LoadedAdditionalReviewRepository, "workspace" | "branch">,
  since: number | null
): Promise<boolean> {
  if (since === null) return false;
  const threshold = since - CLOCK_SKEW_MS;
  const paths = (repo.workspace?.diffs ?? []).map((item) => item.relativePath);
  for (const relativePath of paths.slice(0, MAX_MTIME_PROBES)) {
    const info = await lstat(resolve(repoRoot, relativePath)).catch(() => null);
    if (info && info.mtimeMs >= threshold) return true;
  }
  if (repo.branch && repo.branch.fileCount > 0) {
    try {
      const { stdout } = await runGit(repoRoot, ["log", "-1", "--format=%ct", "HEAD"]);
      const committedAt = Number(stdout.trim()) * 1000;
      if (Number.isFinite(committedAt) && committedAt >= threshold) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function loadAdditionalReviewRepositories(input: {
  readonly primaryRoot: string;
  readonly allowedRoots: readonly string[];
  readonly touchedDirs: readonly ReviewTouchedDir[];
  readonly assertCurrent?: () => void;
  readonly resolveRepoRoot?: (dir: string) => Promise<string | null>;
  readonly changedSince?: (repoRoot: string, repo: Pick<LoadedAdditionalReviewRepository, "workspace" | "branch">, since: number | null) => Promise<boolean>;
}): Promise<AdditionalReviewRepositoriesResult> {
  const resolveRoot = input.resolveRepoRoot ?? resolveReviewRepoRoot;
  const changedSince = input.changedSince ?? reviewRepositoryChangedSince;
  const primary = await realpath(input.primaryRoot).catch(() => resolve(input.primaryRoot));
  const authorizedRoots: string[] = [primary];
  for (const allowed of input.allowedRoots) {
    const resolved = await realpath(allowed).catch(() => resolve(allowed));
    if (!authorizedRoots.includes(resolved)) authorizedRoots.push(resolved);
  }
  const isAuthorizedRoot = (repoRoot: string): boolean =>
    authorizedRoots.some((root) => isWithinDirectory(root, repoRoot));

  const declaredRoots = [input.primaryRoot, ...input.allowedRoots, ...authorizedRoots];
  const usableDirs = input.touchedDirs.filter(({ dir }) =>
    declaredRoots.some(root => isWithinDirectory(root, dir)) && !isSensitiveAbsoluteDir(dir));
  const candidates = new Map<string, CandidateRoot>();
  for (const touched of usableDirs.slice(0, MAX_RESOLVED_TASK_DIRS)) {
    const dir = await realpath(touched.dir).catch(() => undefined);
    if (!dir || !isAuthorizedRoot(dir) || isSensitiveAbsoluteDir(dir)) continue;
    input.assertCurrent?.();
    const root = await resolveRoot(dir);
    input.assertCurrent?.();
    if (!root) continue;
    const canonicalRoot = await realpath(root).catch(() => resolve(root));
    if (canonicalRoot === primary || isSensitiveAbsoluteDir(canonicalRoot) || !isAuthorizedRoot(canonicalRoot)) continue;
    const existing = candidates.get(canonicalRoot);
    if (!existing) {
      candidates.set(canonicalRoot, { root: canonicalRoot, edited: touched.edited, firstSeenAt: touched.firstSeenAt });
      continue;
    }
    existing.edited ||= touched.edited;
    if (touched.firstSeenAt !== null && (existing.firstSeenAt === null || touched.firstSeenAt < existing.firstSeenAt)) {
      existing.firstSeenAt = touched.firstSeenAt;
    }
  }

  const repos: LoadedAdditionalReviewRepository[] = [];
  const skipped: SkippedAdditionalReviewRepository[] = [];
  const content = { bytes: MAX_ADDITIONAL_CONTENT_BYTES, files: MAX_REVIEW_SOURCE_DIFFS };
  let labelIndex = 0;
  for (const candidate of candidates.values()) {
    const label = safeAdditionalRepoLabel(candidate.root, primary, labelIndex++);
    if (repos.length >= MAX_ADDITIONAL_REVIEW_REPOSITORIES) {
      skipped.push({ label, reason: "limit" });
      continue;
    }
    input.assertCurrent?.();
    try {
      const loaded = await captureAdditionalRepository(candidate.root, label, content);
      if (!loaded || !additionalRepositoryHasChanges(loaded)) continue;
      if (!candidate.edited && !(await changedSince(candidate.root, loaded, candidate.firstSeenAt))) continue;
      repos.push(loaded);
    } catch {
      skipped.push({ label, reason: "unreadable" });
    }
  }

  input.assertCurrent?.();
  return {
    repos,
    skipped,
    uncheckedDirs: Math.max(0, usableDirs.length - MAX_RESOLVED_TASK_DIRS)
  };
}

interface ContentBudget { bytes: number; files: number }

async function captureAdditionalRepository(repoRoot: string, label: string, content: ContentBudget): Promise<LoadedAdditionalReviewRepository | null> {
  if (relative(repoRoot, await realpath(repoRoot)) !== "") throw new Error("The additional Review repository changed.");
  const statusResult = await runGit(repoRoot, ["status", "--porcelain=v1", "-z", "-uall"]);
  const entries = parsePorcelainStatus(statusResult.stdout);
  const headResult = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"], [0, 128]);
  const headOid = headResult.exitCode === 0 && /^[0-9a-f]{40,64}$/iu.test(headResult.stdout.trim())
    ? headResult.stdout.trim()
    : null;

  const stagedResult = await runGit(repoRoot, [...DIFF_ARGS, "--cached"], headOid === null ? [0, 128] : [0]);
  const unstagedResult = await runGit(repoRoot, DIFF_ARGS);

  const budget = { remaining: MAX_ADDITIONAL_REPO_PATCH_CHARS };
  let branch: ReviewSourceBranchEvidence | null = null;
  let branchUnavailableReason: string | undefined;
  let baseOid: string | null = null;
  let mergeBaseOid: string | null = null;
  if (headOid !== null) {
    const resolvedBase = await resolveDefaultBase(repoRoot);
    if (resolvedBase !== null) {
      baseOid = resolvedBase.oid;
      const mergeBaseResult = await runGit(repoRoot, ["merge-base", resolvedBase.oid, headOid], [0, 1, 128]);
      if (mergeBaseResult.exitCode === 0 && /^[0-9a-f]{40,64}$/iu.test(mergeBaseResult.stdout.trim())) {
        mergeBaseOid = mergeBaseResult.stdout.trim();
        if (mergeBaseOid !== headOid) {
          const branchDiffResult = await runGit(repoRoot, [...DIFF_ARGS, mergeBaseOid, headOid]);
          const branchBudget = { remaining: entries.length > 0 ? Math.floor(budget.remaining / 2) : budget.remaining };
          const branchDiffs = parseUnifiedDiffs(branchDiffResult.stdout, "branch", branchBudget);
          budget.remaining -= (entries.length > 0 ? Math.floor(MAX_ADDITIONAL_REPO_PATCH_CHARS / 2) : MAX_ADDITIONAL_REPO_PATCH_CHARS) - branchBudget.remaining;
          if (branchDiffs.length > 0) {
            branch = {
              baseRefLabel: resolvedBase.ref,
              fileCount: new Set(branchDiffs.map((item) => item.relativePath)).size,
              diffs: branchDiffs
            };
          }
        }
      }
    }
  }

  const diffs: ReviewSourceDiffEvidence[] = [
    ...parseUnifiedDiffs(stagedResult.stdout, "staged", budget),
    ...parseUnifiedDiffs(unstagedResult.stdout, "unstaged", budget)
  ];
  const seenPaths = new Set(diffs.map((item) => item.relativePath));
  const untrackedContent: [string, string][] = [];
  for (const entry of entries) {
    if (entry.index !== "?" || entry.worktree !== "?" || entry.path.endsWith("/")) continue;
    if (isSensitiveReviewPath(entry.path) || seenPaths.has(entry.path)) continue;
    const { diff, identity } = await readUntrackedPreview(repoRoot, entry.path, budget, content);
    untrackedContent.push([entry.path, identity]);
    if (diffs.length < MAX_REVIEW_SOURCE_DIFFS) diffs.push(diff);
    seenPaths.add(entry.path);
  }

  const dirty = entries.length > 0;
  const workspace: ReviewSourceWorkspaceEvidence = {
    dirty,
    totalFiles: entries.length,
    stagedFiles: entries.filter((item) => item.index !== " " && item.index !== "?").length,
    unstagedFiles: entries.filter((item) => item.worktree !== " ").length,
    untrackedFiles: entries.filter((item) => item.index === "?" || item.worktree === "?").length,
    diffs
  };

  const worktreeRevision = sha256(JSON.stringify({
    headOid,
    entries,
    stagedSha: sha256(stagedResult.stdout),
    unstagedSha: sha256(unstagedResult.stdout),
    ...(untrackedContent.length && { untrackedContent }),
    baseOid,
    mergeBaseOid
  }));

  return {
    label,
    repoId: sha256(repoRoot),
    workspace,
    branch,
    ...(branchUnavailableReason === undefined ? {} : { branchUnavailableReason }),
    git: {
      headOid,
      indexTreeOid: sha256(stagedResult.stdout),
      worktreeRevision,
      baseOid,
      mergeBaseOid
    }
  };
}

async function resolveDefaultBase(repoRoot: string): Promise<{ readonly ref: string; readonly oid: string } | null> {
  const currentBranch = (await runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], [0, 1, 128])).stdout.trim();
  const originHead = (await runGit(repoRoot, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], [0, 1, 128])).stdout.trim();
  const candidates = [
    originHead.startsWith("refs/remotes/") ? originHead.slice("refs/remotes/".length) : "",
    "origin/main",
    "origin/master",
    "main",
    "master"
  ].filter((ref) => ref !== "" && ref !== currentBranch);
  for (const ref of candidates) {
    const resolved = await runGit(repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`], [0, 128]);
    const oid = resolved.stdout.trim();
    if (resolved.exitCode === 0 && /^[0-9a-f]{40,64}$/iu.test(oid)) {
      return { ref, oid };
    }
  }
  return null;
}

interface PorcelainEntry {
  readonly index: string;
  readonly worktree: string;
  readonly path: string;
  readonly originalPath?: string;
}

function parsePorcelainStatus(stdout: string): readonly PorcelainEntry[] {
  const tokens = stdout.split("\0");
  const entries: PorcelainEntry[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const index = token[0]!;
    const worktree = token[1]!;
    const filePath = token.slice(3);
    if (index === "R" || index === "C" || worktree === "R" || worktree === "C") {
      const originalPath = tokens[i + 1] ?? "";
      i += 1;
      entries.push({ index, worktree, path: filePath, ...(originalPath ? { originalPath } : {}) });
    } else {
      entries.push({ index, worktree, path: filePath });
    }
  }
  return entries;
}

function parseUnifiedDiffs(
  unified: string,
  source: "staged" | "unstaged" | "branch",
  budget: { remaining: number }
): ReviewSourceDiffEvidence[] {
  const result: ReviewSourceDiffEvidence[] = [];
  const trimmed = unified.trim();
  if (!trimmed) return result;
  for (const block of trimmed.split(/(?=^diff --git )/mu)) {
    if (result.length >= MAX_REVIEW_SOURCE_DIFFS) break;
    const lines = block.split(/\r?\n/u);
    const parsedPaths = readGitPatchPaths(lines, 0);
    if (!parsedPaths) continue;
    const relativePath = parsedPaths.path.replace(/\\/gu, "/");
    if (isSensitiveReviewPath(relativePath)) continue;
    const oldRelativePath = parsedPaths.oldPath?.replace(/\\/gu, "/");
    if (oldRelativePath && isSensitiveReviewPath(oldRelativePath)) continue;
    const binary = block.includes("Binary files ") || block.includes("GIT binary patch");
    let additions = 0;
    let deletions = 0;
    for (const line of lines) {
      if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
      else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
    }
    const status = block.includes("new file mode ") ? "created"
      : block.includes("deleted file mode ") ? "deleted"
        : block.includes("rename from ") ? "renamed" : "modified";
    let patch: string | undefined;
    if (!binary && budget.remaining > 0) {
      patch = block.length <= budget.remaining ? block : `${block.slice(0, budget.remaining)}\n... (truncated)`;
      budget.remaining = Math.max(0, budget.remaining - patch.length);
    }
    result.push({
      relativePath,
      ...(oldRelativePath && oldRelativePath !== relativePath ? { oldRelativePath } : {}),
      source,
      status,
      additions,
      deletions,
      ...(patch === undefined ? {} : { patch }),
      ...(binary ? { binary: true } : {})
    });
  }
  return result;
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.nlink === right.nlink
    && left.mode === right.mode && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

// The patch budget limits what the reviewer sees. Freshness still depends on the
// complete bytes, including binary files and content beyond the visible excerpt.
async function readUntrackedPreview(
  repoRoot: string,
  relativePath: string,
  budget: { remaining: number },
  content: ContentBudget
): Promise<{ diff: ReviewSourceDiffEvidence; identity: string }> {
  const fullPath = resolve(repoRoot, relativePath);
  const placeholder: ReviewSourceDiffEvidence = { relativePath, source: "unstaged", status: "untracked", additions: 0, deletions: 0 };
  const changed = () => new Error("An additional Review file changed during capture.");
  if (--content.files < 0 || !isWithinDirectory(repoRoot, fullPath)
    || relative(dirname(fullPath), await realpath(dirname(fullPath))) !== "") throw changed();
  const before = await lstat(fullPath, { bigint: true });
  if (before.isSymbolicLink()) {
    const target = await readlink(fullPath, { encoding: "buffer" });
    if (!sameFile(before, await lstat(fullPath, { bigint: true }))) throw changed();
    return { diff: { ...placeholder, binary: true }, identity: "link:" + createHash("sha256").update(target).digest("hex") };
  }
  if (!before.isFile() || before.nlink !== 1n) {
    return { diff: { ...placeholder, binary: true }, identity: "unavailable" };
  }
  if (before.size > BigInt(content.bytes)) throw new Error("Additional Review content exceeded its byte limit.");
  const length = Number(before.size);
  content.bytes -= length;
  const handle = await open(fullPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameFile(before, await handle.stat({ bigint: true }))) throw changed();
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(Math.min(length, 256 * 1024));
    let offset = 0;
    while (offset < length) {
      const start = length <= buffer.length ? offset : 0;
      const { bytesRead } = await handle.read(buffer, start, Math.min(buffer.length - start, length - offset), offset);
      if (bytesRead === 0) throw changed();
      hash.update(buffer.subarray(start, start + bytesRead));
      offset += bytesRead;
    }
    if (!sameFile(before, await handle.stat({ bigint: true })) || !sameFile(before, await lstat(fullPath, { bigint: true }))
      || relative(fullPath, await realpath(fullPath)) !== "") throw changed();
    const identity = hash.digest("hex");
    if (length > MAX_UNTRACKED_PATCH_BYTES || budget.remaining <= 0) return { diff: placeholder, identity };
    if (buffer.includes(0)) return { diff: { ...placeholder, binary: true }, identity };
    const lines = buffer.toString("utf8").split(/\r?\n/u);
    const patch = `--- /dev/null\n+++ b/${relativePath}\n${lines.map((line) => `+${line}`).join("\n")}`;
    const bounded = patch.length <= budget.remaining ? patch : `${patch.slice(0, budget.remaining)}\n... (truncated)`;
    budget.remaining = Math.max(0, budget.remaining - bounded.length);
    return { diff: { ...placeholder, additions: lines.length, patch: bounded }, identity };
  } finally {
    await handle.close();
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
