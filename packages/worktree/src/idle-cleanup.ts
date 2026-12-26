import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdtemp,
  opendir,
  readdir,
  realpath,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve, win32 } from "node:path";

import {
  DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY,
  type WorktreeAutoCleanupPolicy
} from "./auto-cleanup-policy.js";
import { WorktreeServiceError } from "./errors.js";
import { inspectGitLink } from "./git-link.js";
import { hasGitOperation } from "./operation-checkout.js";
import { readGitStateFile } from "./operation-pins.js";
import { WorktreeOperationControl } from "./operation.js";
import { withWorktreeSourceLock } from "./source-use.js";

export const WORKTREE_DIRECT_CLEANUP_MAX_PATHS = 200;
export const WORKTREE_DIRECT_CLEANUP_RECOVERY_REF_PREFIX = "refs/joko/worktree-recovery/direct-cleanup/";
export const GIT_LISTING_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

const DEFAULT_GIT_TIMEOUT_MS = 15_000;
const DISK_CACHE_TTL_MS = 60_000;
const DISK_CACHE_MAX_ENTRIES = 512;
const DU_TIMEOUT_MS = 2_000;
const WALK_TIME_BUDGET_MS = 1_500;
const WALK_MAX_ENTRIES = 40_000;
const DEFAULT_PROBE_CONCURRENCY = 4;
const MS_PER_DAY = 86_400_000;

const OPERATION_WORKTREE_PATH_RE = /[/\\]operation-[a-f0-9]{24}(?:[/\\]|$)/iu;
const REPOSITORY_DIR_RE = /^repo-[a-f0-9]{20}$/iu;
const WORKTREE_SLOT_DIR_RE = /^wt-[a-f0-9]{24}$/iu;
const JOKO_MANAGED_BRANCH_RE = /^joko\/ephemeral\/.+/u;
const COMMIT_HEX_RE = /^[a-f0-9]{40,64}$/iu;

const EXTRA_GIT_OPERATION_MARKERS = new Set([
  "MERGE_HEAD",
  "MERGE_AUTOSTASH",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_START",
  "BISECT_LOG",
  "rebase-merge",
  "rebase-apply",
  "sequencer"
]);

const SANITIZED_GIT_ENV_KEYS = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_WORK_TREE"
] as const;

const RECOVERY_SNAPSHOT_IDENTITY_ENV: Readonly<Record<string, string>> = Object.freeze({
  GIT_AUTHOR_NAME: "Joko Worktree Recovery",
  GIT_AUTHOR_EMAIL: "worktree-recovery@joko.local",
  GIT_COMMITTER_NAME: "Joko Worktree Recovery",
  GIT_COMMITTER_EMAIL: "worktree-recovery@joko.local"
});

export interface GitExecOptions {
  readonly timeoutMs?: number;
  readonly maxBuffer?: number;
  readonly readOnly?: boolean;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface GitExecOutput {
  readonly stdout: string;
  readonly stderr: string;
}

export type GitExecFn = (
  cwd: string,
  args: readonly string[],
  options?: GitExecOptions
) => Promise<GitExecOutput>;

export class CleanupGitError extends Error {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;

  constructor(
    message: string,
    details: {
      readonly exitCode: number | null;
      readonly stdout: string;
      readonly stderr: string;
      readonly timedOut?: boolean;
    }
  ) {
    super(message);
    this.name = "CleanupGitError";
    this.exitCode = details.exitCode;
    this.stdout = details.stdout;
    this.stderr = details.stderr;
    this.timedOut = details.timedOut === true;
  }
}

export async function defaultExecGit(
  cwd: string,
  args: readonly string[],
  options?: GitExecOptions
): Promise<GitExecOutput> {
  options?.signal?.throwIfAborted();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "Never"
  };
  for (const key of SANITIZED_GIT_ENV_KEYS) {
    delete env[key];
  }
  if (options?.readOnly !== false) {
    env["GIT_OPTIONAL_LOCKS"] = "0";
  }
  if (options?.extraEnv !== undefined) {
    for (const [k, v] of Object.entries(options.extraEnv)) {
      env[k] = v;
    }
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxBuffer = options?.maxBuffer ?? GIT_LISTING_MAX_BUFFER_BYTES;

  return new Promise<GitExecOutput>((resolvePromise, rejectPromise) => {
    const child = execFile(
      "git",
      ["-C", cwd, ...args],
      {
        env,
        timeout: timeoutMs,
        maxBuffer,
        windowsHide: true,
        encoding: "utf8",
        ...(options?.signal === undefined ? {} : { signal: options.signal })
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const execErr = error as NodeJS.ErrnoException & {
            readonly killed?: boolean;
            readonly code?: number | string;
          };
          const exitCode = typeof execErr.code === "number" ? execErr.code : null;
          const timedOut = execErr.killed === true && options?.signal?.aborted !== true;
          rejectPromise(
            new CleanupGitError(
              stderr.trim() || execErr.message || `git ${args[0] ?? ""} failed`,
              {
                exitCode,
                stdout: stdout ?? "",
                stderr: stderr ?? "",
                timedOut
              }
            )
          );
          return;
        }
        resolvePromise({ stdout: stdout ?? "", stderr: stderr ?? "" });
      }
    );
    child.stdin?.end();
  });
}

export function createConcurrencyLimiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  const cap = Math.max(1, Math.floor(limit));
  let active = 0;
  const queue: Array<() => void> = [];

  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= cap) {
      await new Promise<void>((resume) => {
        queue.push(resume);
      });
    }
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      const next = queue.shift();
      if (next !== undefined) {
        next();
      }
    }
  };
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, Math.floor(concurrency)), items.length);
  let cursor = 0;

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        const item = items[index];
        if (item !== undefined) {
          results[index] = await mapper(item, index);
        }
      }
    })
  );

  return results;
}

export function normalizeComparablePath(
  inputPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === "win32") {
    const resolved = platform === process.platform ? resolve(inputPath) : win32.resolve(inputPath);
    const root = win32.parse(resolved).root;
    const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/u, "") : resolved;
    return trimmed.toLowerCase();
  }
  const resolved = platform === process.platform && !inputPath.startsWith("/")
    ? resolve(inputPath)
    : posix.resolve(inputPath);
  const root = posix.parse(resolved).root;
  return resolved.length > root.length ? resolved.replace(/\/+$/u, "") : resolved;
}

export async function resolvePhysicalOrMissingPath(
  targetPath: string,
  realpathFn: (p: string) => Promise<string> = realpath
): Promise<string> {
  let cursor = resolve(targetPath);
  const missingSegments: string[] = [];

  for (;;) {
    try {
      const physicalBase = await realpathFn(cursor);
      return missingSegments.length === 0
        ? physicalBase
        : join(physicalBase, ...missingSegments);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return resolve(targetPath);
      }
      const parent = dirname(cursor);
      if (parent === cursor) {
        return resolve(targetPath);
      }
      missingSegments.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

export interface ResolveMainRepoRootOptions {
  readonly execGit?: GitExecFn;
  readonly realpath?: (p: string) => Promise<string>;
  readonly signal?: AbortSignal;
}

export async function resolveMainRepoRoot(
  dir: string,
  options?: ResolveMainRepoRootOptions
): Promise<string | null> {
  if (typeof dir !== "string" || dir.length === 0 || dir.includes("\0")) {
    return null;
  }
  const exec = options?.execGit ?? defaultExecGit;
  const realpathFn = options?.realpath ?? realpath;

  let physicalDir: string;
  try {
    const dirStat = await stat(dir);
    if (!dirStat.isDirectory()) {
      return null;
    }
    physicalDir = await realpathFn(dir);
  } catch {
    return null;
  }

  let commonDirRaw: string;
  let isBareRaw: string;
  try {
    const [commonRes, bareRes] = await Promise.all([
      exec(
        physicalDir,
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        { readOnly: true, timeoutMs: 5_000, signal: options?.signal }
      ),
      exec(
        physicalDir,
        ["rev-parse", "--is-bare-repository"],
        { readOnly: true, timeoutMs: 5_000, signal: options?.signal }
      )
    ]);
    commonDirRaw = commonRes.stdout.trim();
    isBareRaw = bareRes.stdout.trim();
  } catch {
    return null;
  }

  if (!commonDirRaw) {
    return null;
  }

  const candidateCommon = isAbsolute(commonDirRaw)
    ? commonDirRaw
    : resolve(physicalDir, commonDirRaw);
  const physicalCommonDir = await resolvePhysicalOrMissingPath(candidateCommon, realpathFn);
  const commonBaseLower = basename(physicalCommonDir).toLowerCase();

  if (isBareRaw === "true" && commonBaseLower !== ".git") {
    return null;
  }

  if (commonBaseLower !== ".git") {
    // Guard linked worktrees attached to a bare repository (`--is-bare-repository`
    // inside the linked worktree reports "false", while its common dir is bare).
    try {
      const commonBareRes = await exec(
        physicalCommonDir,
        ["rev-parse", "--is-bare-repository"],
        { readOnly: true, timeoutMs: 5_000, signal: options?.signal }
      );
      if (commonBareRes.stdout.trim() === "true") {
        return null;
      }
      const topRes = await exec(
        physicalDir,
        ["rev-parse", "--show-toplevel"],
        { readOnly: true, timeoutMs: 5_000, signal: options?.signal }
      );
      const topRaw = topRes.stdout.trim();
      if (!topRaw) {
        return null;
      }
      return await realpathFn(isAbsolute(topRaw) ? topRaw : resolve(physicalDir, topRaw));
    } catch {
      return null;
    }
  }

  if (isBareRaw === "true") {
    // Also reject a bare repository literally named `.git` with `core.bare = true`.
    try {
      const coreBare = await exec(
        physicalCommonDir,
        ["config", "--bool", "--get", "core.bare"],
        { readOnly: true, timeoutMs: 5_000, signal: options?.signal }
      );
      if (coreBare.stdout.trim() === "true") {
        return null;
      }
    } catch {
      // `core.bare` unset means normal `.git` subdir when its parent exists.
    }
  }

  try {
    return await realpathFn(dirname(physicalCommonDir));
  } catch {
    return null;
  }
}

export interface PorcelainLinkedWorktree {
  readonly physicalPath: string;
  readonly rawPaths: readonly string[];
  readonly comparableKey: string;
  readonly headCommit: string;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
  readonly aliasedRegistration: boolean;
  readonly pathExists: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
}

export interface ListPorcelainWorktreesOptions {
  readonly execGit?: GitExecFn;
  readonly realpath?: (p: string) => Promise<string>;
  readonly signal?: AbortSignal;
}

interface RawPorcelainRecord {
  readonly rawPath: string;
  readonly headCommit: string;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
}

export function parsePorcelainWorktreeRecords(porcelainOutput: string): RawPorcelainRecord[] {
  if (!porcelainOutput) {
    return [];
  }
  const hasNul = porcelainOutput.includes("\0");
  const rawBlocks = hasNul
    ? porcelainOutput.split("\0\0")
    : porcelainOutput.split(/\r?\n\r?\n/u);

  const records: RawPorcelainRecord[] = [];
  for (const block of rawBlocks) {
    if (block.trim().length === 0) {
      continue;
    }
    const lines = hasNul ? block.split("\0") : block.split(/\r?\n/u);
    let rawPath = "";
    let headCommit = "";
    let branch: string | null = null;
    let detached = false;
    let locked = false;
    let prunable = false;

    for (const line of lines) {
      if (line.startsWith("worktree ")) {
        const value = line.slice("worktree ".length);
        rawPath = hasNul ? value : value.trim();
      } else if (line.startsWith("HEAD ")) {
        headCommit = line.slice("HEAD ".length).trim().toLowerCase();
      } else if (line.startsWith("branch refs/heads/")) {
        branch = line.slice("branch refs/heads/".length).trim();
      } else if (line === "detached") {
        detached = true;
      } else if (line === "locked" || line.startsWith("locked ")) {
        locked = true;
      } else if (line === "prunable" || line.startsWith("prunable ")) {
        prunable = true;
      }
    }

    if (rawPath.length > 0) {
      records.push({
        rawPath,
        headCommit,
        branch,
        detached: detached || branch === null,
        locked,
        prunable
      });
    }
  }
  return records;
}

export async function listPorcelainWorktrees(
  mainRepoRoot: string,
  options?: ListPorcelainWorktreesOptions
): Promise<readonly PorcelainLinkedWorktree[]> {
  const exec = options?.execGit ?? defaultExecGit;
  const realpathFn = options?.realpath ?? realpath;
  const physicalMainRepo = await resolvePhysicalOrMissingPath(mainRepoRoot, realpathFn);
  const mainRepoKey = normalizeComparablePath(physicalMainRepo);

  const res = await exec(
    physicalMainRepo,
    ["worktree", "list", "--porcelain", "-z"],
    {
      readOnly: true,
      maxBuffer: GIT_LISTING_MAX_BUFFER_BYTES,
      signal: options?.signal
    }
  );

  const rawRecords = parsePorcelainWorktreeRecords(res.stdout);
  if (rawRecords.length <= 1) {
    return [];
  }

  // Skip primary checkout (index 0).
  const linkedRaw = rawRecords.slice(1);

  interface ResolvedLinkedEntry extends RawPorcelainRecord {
    readonly physicalPath: string;
    readonly comparableKey: string;
    readonly pathExists: boolean;
    readonly isDirectory: boolean;
    readonly isSymbolicLink: boolean;
  }

  const resolvedEntries = await mapWithConcurrency(
    linkedRaw,
    16,
    async (record): Promise<ResolvedLinkedEntry | null> => {
      if (OPERATION_WORKTREE_PATH_RE.test(record.rawPath)) {
        return null;
      }
      let rawIsSymlink = false;
      try {
        const rawInfo = await lstat(record.rawPath);
        rawIsSymlink = rawInfo.isSymbolicLink();
      } catch {
        rawIsSymlink = false;
      }

      const physicalPath = await resolvePhysicalOrMissingPath(record.rawPath, realpathFn);
      if (OPERATION_WORKTREE_PATH_RE.test(physicalPath)) {
        return null;
      }

      const comparableKey = normalizeComparablePath(physicalPath);
      if (comparableKey === mainRepoKey) {
        return null;
      }

      let pathExists = false;
      let isDirectory = false;
      let physicalIsSymlink = false;
      try {
        const info = await lstat(physicalPath);
        pathExists = true;
        physicalIsSymlink = info.isSymbolicLink();
        isDirectory = info.isDirectory() && !physicalIsSymlink;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
          pathExists = false;
        } else {
          // Unstatable existing path -> mark existing non-directory so fail-closed check catches it.
          pathExists = true;
          isDirectory = false;
        }
      }

      return {
        ...record,
        physicalPath,
        comparableKey,
        pathExists,
        isDirectory: isDirectory && !rawIsSymlink,
        isSymbolicLink: rawIsSymlink || physicalIsSymlink
      };
    }
  );

  const grouped = new Map<string, ResolvedLinkedEntry[]>();
  for (const entry of resolvedEntries) {
    if (entry === null) {
      continue;
    }
    const existing = grouped.get(entry.comparableKey);
    if (existing !== undefined) {
      existing.push(entry);
    } else {
      grouped.set(entry.comparableKey, [entry]);
    }
  }

  const output: PorcelainLinkedWorktree[] = [];
  for (const [comparableKey, group] of grouped) {
    const primary = group[0];
    if (primary === undefined) {
      continue;
    }
    output.push(
      Object.freeze({
        physicalPath: primary.physicalPath,
        rawPaths: Object.freeze(group.map((g) => g.rawPath)),
        comparableKey,
        headCommit: primary.headCommit,
        branch: group.find((g) => g.branch !== null)?.branch ?? null,
        detached: group.every((g) => g.detached),
        locked: group.some((g) => g.locked),
        prunable: group.every((g) => g.prunable),
        aliasedRegistration: group.length > 1,
        pathExists: group.some((g) => g.pathExists),
        isDirectory: group.some((g) => g.isDirectory),
        isSymbolicLink: group.every((g) => g.isSymbolicLink)
      })
    );
  }

  return Object.freeze(output);
}

export function isJokoManagedBranch(branch: string): boolean {
  return JOKO_MANAGED_BRANCH_RE.test(branch);
}

export type IsManagedWorktreePathFn = (wtPhysicalPath: string, branch: string | null) => boolean;

function tryRealpathSync(inputPath: string): string {
  try {
    return realpathSync.native(inputPath);
  } catch {
    return resolve(inputPath);
  }
}

export function createJokoManagedWorktreeMatcher(
  worktreesStorageRoot: string,
  extraManagedPaths?: ReadonlySet<string>
): IsManagedWorktreePathFn {
  const rootKeys = new Set<string>([
    normalizeComparablePath(worktreesStorageRoot),
    normalizeComparablePath(tryRealpathSync(worktreesStorageRoot))
  ]);

  const extraKeys = new Set<string>();
  if (extraManagedPaths !== undefined) {
    for (const extra of extraManagedPaths) {
      if (!extra || OPERATION_WORKTREE_PATH_RE.test(extra)) {
        continue;
      }
      extraKeys.add(normalizeComparablePath(extra));
      extraKeys.add(normalizeComparablePath(tryRealpathSync(extra)));
    }
  }

  return (wtPhysicalPath: string, _branch: string | null): boolean => {
    if (!wtPhysicalPath || OPERATION_WORKTREE_PATH_RE.test(wtPhysicalPath)) {
      return false;
    }
    const wtKey = normalizeComparablePath(wtPhysicalPath);
    const slotName = basename(wtKey);
    const repoParentKey = dirname(wtKey);
    const repoDirName = basename(repoParentKey);
    const storageKey = dirname(repoParentKey);

    if (
      WORKTREE_SLOT_DIR_RE.test(slotName)
      && REPOSITORY_DIR_RE.test(repoDirName)
      && rootKeys.has(storageKey)
    ) {
      return true;
    }

    return extraKeys.has(wtKey);
  };
}

export function countPorcelainStatusEntries(porcelainOutput: string): {
  readonly dirtyFiles: number;
  readonly conflicts: number;
} {
  if (!porcelainOutput) {
    return { dirtyFiles: 0, conflicts: 0 };
  }
  const tokens = porcelainOutput.split("\0");
  let dirtyFiles = 0;
  let conflicts = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) {
      continue;
    }
    dirtyFiles += 1;
    const statusXY = token.slice(0, 2);
    if (/^(?:.U|U.|AA|DD)$/u.test(statusXY)) {
      conflicts += 1;
    }
    if (/[RC]/u.test(statusXY)) {
      i += 1;
    }
  }

  return { dirtyFiles, conflicts };
}

export async function resolveWorktreeGitDir(
  wtPath: string,
  execGit: GitExecFn = defaultExecGit,
  signal?: AbortSignal
): Promise<string> {
  const dotGitPath = join(wtPath, ".git");
  const info = await inspectGitLink(wtPath);
  if (info === false) throw new WorktreeServiceError("PATH_UNSAFE", "The worktree .git entry could not be verified.");

  if (info !== null) {
    if (info.isDirectory()) {
      return dotGitPath;
    }
    if (info.isFile()) {
      const raw = (await readGitStateFile(dotGitPath, 32_768)).toString("utf8").replace(/\r?\n$/u, "");
      if (!raw.startsWith("gitdir: ")) {
        throw new Error(`Invalid .git pointer in ${wtPath}`);
      }
      return resolve(wtPath, raw.slice("gitdir: ".length));
    }
  }

  const res = await execGit(
    wtPath,
    ["rev-parse", "--path-format=absolute", "--git-dir"],
    { readOnly: true, timeoutMs: 5_000, signal }
  );
  const gitDir = res.stdout.trim();
  if (!gitDir) {
    throw new Error(`Unable to resolve git dir for ${wtPath}`);
  }
  return isAbsolute(gitDir) ? gitDir : resolve(wtPath, gitDir);
}

async function detectActiveGitOperationInWorktree(
  wtPath: string,
  execGit: GitExecFn,
  signal?: AbortSignal
): Promise<boolean> {
  if (execGit === defaultExecGit) {
    const control = new WorktreeOperationControl({ signal, timeoutMs: 10_000 }, 10_000);
    if (await hasGitOperation(wtPath, control)) {
      return true;
    }
  }
  const gitDir = await resolveWorktreeGitDir(wtPath, execGit, signal);
  const entries = await readdir(gitDir);
  return entries.some((name) => EXTRA_GIT_OPERATION_MARKERS.has(name));
}

export interface DirtyFilesCheckOptions {
  readonly execGit?: GitExecFn;
  readonly signal?: AbortSignal;
}

export async function hasTrackedPathsMaskedByIndex(
  wtPath: string,
  options?: DirtyFilesCheckOptions
): Promise<boolean> {
  if (await inspectGitLink(wtPath) === false) return true;
  const exec = options?.execGit ?? defaultExecGit;
  const res = await exec(
    wtPath,
    ["ls-files", "-v", "-z"],
    {
      readOnly: true,
      maxBuffer: GIT_LISTING_MAX_BUFFER_BYTES,
      signal: options?.signal
    }
  );

  const stdout = res.stdout;
  let cursor = 0;
  while (cursor < stdout.length) {
    const nulIndex = stdout.indexOf("\0", cursor);
    const end = nulIndex === -1 ? stdout.length : nulIndex;
    const nextCursor = nulIndex === -1 ? stdout.length : nulIndex + 1;

    if (end - cursor >= 3 && stdout[cursor + 1] === " ") {
      const tag = stdout[cursor]!;
      if (tag >= "a" && tag <= "z") {
        return true;
      }
      if (tag === "S") {
        const relPath = stdout.slice(cursor + 2, end);
        try {
          await lstat(join(wtPath, relPath));
          // File exists on disk despite uppercase skip-worktree flag -> dirty!
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
            // Any non-ENOENT lstat error -> treat as dirty (fail-safe)!
            return true;
          }
        }
      }
    }

    cursor = nextCursor;
  }

  return false;
}

export async function readCleanupDirtyFiles(
  wtPath: string,
  options?: DirtyFilesCheckOptions
): Promise<number | null> {
  if (await inspectGitLink(wtPath) === false) return null;
  const exec = options?.execGit ?? defaultExecGit;
  try {
    const statusRes = await exec(
      wtPath,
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
    );
    const { dirtyFiles } = countPorcelainStatusEntries(statusRes.stdout);
    if (dirtyFiles > 0) {
      return dirtyFiles;
    }

    if (await detectActiveGitOperationInWorktree(wtPath, exec, options?.signal)) {
      return 1;
    }

    if (await hasTrackedPathsMaskedByIndex(wtPath, options)) {
      return 1;
    }

    return 0;
  } catch {
    return null;
  }
}

export interface ComputeIdleDaysOptions {
  readonly now?: number;
  readonly minIdleDaysForGitCheck?: number;
  readonly execGit?: GitExecFn;
  readonly signal?: AbortSignal;
}

async function readWorktreeStatLatestMs(wtPath: string): Promise<number> {
  let latestMs = 0;
  try {
    const dirInfo = await lstat(wtPath);
    if (Number.isFinite(dirInfo.mtimeMs) && dirInfo.mtimeMs > latestMs) {
      latestMs = dirInfo.mtimeMs;
    }
  } catch {
    // Ignore missing/unstatable dir here; git reflog check will fail-closed to 0.
  }
  try {
    const gitInfo = await lstat(join(wtPath, ".git"));
    if (Number.isFinite(gitInfo.mtimeMs) && gitInfo.mtimeMs > latestMs) {
      latestMs = gitInfo.mtimeMs;
    }
  } catch {
    // Ignore missing .git pointer here; git reflog check will fail-closed to 0.
  }
  return latestMs;
}

export async function computeIdleDays(
  wtPath: string,
  options?: ComputeIdleDaysOptions
): Promise<number> {
  if (await inspectGitLink(wtPath) === false) return 0;
  const now = options?.now ?? Date.now();
  const statLatestMs = await readWorktreeStatLatestMs(wtPath);

  if (options?.minIdleDaysForGitCheck !== undefined && statLatestMs > 0) {
    const statIdleDays = Math.max(0, Math.floor((now - statLatestMs) / MS_PER_DAY));
    if (statIdleDays < options.minIdleDaysForGitCheck) {
      return statIdleDays;
    }
  }

  const exec = options?.execGit ?? defaultExecGit;
  let commitMs = 0;
  try {
    const logRes = await exec(
      wtPath,
      ["log", "-1", "--format=%ct"],
      { readOnly: true, timeoutMs: 5_000, signal: options?.signal }
    );
    const sec = Number(logRes.stdout.trim());
    if (Number.isFinite(sec) && sec > 0) {
      commitMs = sec * 1000;
    }
  } catch {
    commitMs = 0;
  }

  let reflogMs = 0;
  try {
    const reflogRes = await exec(
      wtPath,
      ["reflog", "show", "-1", "--date=unix", "--format=%gd", "HEAD"],
      { readOnly: true, timeoutMs: 5_000, signal: options?.signal }
    );
    const match = /@\{(\d+)\}/u.exec(reflogRes.stdout.trim());
    const sec = match?.[1] !== undefined ? Number(match[1]) : Number.NaN;
    if (!Number.isSafeInteger(sec) || sec <= 0) {
      return 0;
    }
    reflogMs = sec * 1000;
  } catch {
    return 0;
  }

  const latestActivityMs = Math.max(statLatestMs, commitMs, reflogMs);
  if (latestActivityMs <= 0) {
    return 0;
  }
  return Math.max(0, Math.floor((now - latestActivityMs) / MS_PER_DAY));
}

export interface DirectoryDiskEstimate {
  readonly bytes: number;
  readonly approximate: boolean;
}

interface CachedDiskEstimate {
  readonly bytes: number;
  readonly approximate: boolean;
  readonly expiresAt: number;
}

const diskEstimateCache = new Map<string, CachedDiskEstimate>();

function evictDiskEstimateCacheIfNeeded(now: number): void {
  if (diskEstimateCache.size < DISK_CACHE_MAX_ENTRIES) {
    return;
  }
  for (const [key, entry] of diskEstimateCache) {
    if (entry.expiresAt <= now) {
      diskEstimateCache.delete(key);
    }
  }
  while (diskEstimateCache.size >= DISK_CACHE_MAX_ENTRIES) {
    const oldestKey = diskEstimateCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    diskEstimateCache.delete(oldestKey);
  }
}

async function estimateViaPosixDu(wtPath: string): Promise<DirectoryDiskEstimate | null> {
  if (process.platform === "win32") {
    return null;
  }
  return new Promise<DirectoryDiskEstimate | null>((resolvePromise) => {
    execFile(
      "du",
      ["-sk", wtPath],
      { timeout: DU_TIMEOUT_MS, maxBuffer: 64 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error !== null || !stdout) {
          resolvePromise(null);
          return;
        }
        const match = /^\s*(\d+)/u.exec(stdout);
        if (match?.[1] === undefined) {
          resolvePromise(null);
          return;
        }
        const kib = Number(match[1]);
        if (!Number.isFinite(kib) || kib < 0) {
          resolvePromise(null);
          return;
        }
        resolvePromise({ bytes: kib * 1024, approximate: false });
      }
    );
  });
}

async function estimateViaBoundedJsWalk(
  wtPath: string,
  budget?: { readonly maxEntries?: number; readonly timeBudgetMs?: number }
): Promise<DirectoryDiskEstimate> {
  const maxEntries = budget?.maxEntries ?? WALK_MAX_ENTRIES;
  const deadline = performance.now() + (budget?.timeBudgetMs ?? WALK_TIME_BUDGET_MS);
  const stack: string[] = [wtPath];
  let totalBytes = 0n;
  let seenEntries = 0;
  let approximate = false;

  while (stack.length > 0) {
    if (seenEntries >= maxEntries || performance.now() >= deadline) {
      approximate = true;
      break;
    }
    const currentDir = stack.pop();
    if (currentDir === undefined) {
      break;
    }
    try {
      const dir = await opendir(currentDir);
      for await (const dirent of dir) {
        seenEntries += 1;
        if (seenEntries > maxEntries || performance.now() >= deadline) {
          approximate = true;
          break;
        }
        if (dirent.isSymbolicLink()) {
          continue;
        }
        const childPath = join(currentDir, dirent.name);
        if (dirent.isDirectory()) {
          stack.push(childPath);
          continue;
        }
        try {
          const info = await lstat(childPath, { bigint: true });
          if (!info.isSymbolicLink() && info.isFile()) {
            totalBytes += info.size;
          }
        } catch {
          // Ignore transient vanished file during walk.
        }
      }
    } catch {
      // Ignore unreadable subdirectory during estimation.
    }
  }

  const clamped = totalBytes > BigInt(Number.MAX_SAFE_INTEGER)
    ? Number.MAX_SAFE_INTEGER
    : Number(totalBytes);
  return { bytes: clamped, approximate };
}

export async function estimateDirectoryDiskBytes(
  wtPath: string
): Promise<DirectoryDiskEstimate | null> {
  const key = normalizeComparablePath(wtPath);
  const now = Date.now();
  const cached = diskEstimateCache.get(key);
  if (cached !== undefined && cached.expiresAt > now) {
    return { bytes: cached.bytes, approximate: cached.approximate };
  }

  try {
    const info = await lstat(wtPath);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      return null;
    }
  } catch {
    return null;
  }

  const estimate = (await estimateViaPosixDu(wtPath)) ?? (await estimateViaBoundedJsWalk(wtPath));
  evictDiskEstimateCacheIfNeeded(now);
  diskEstimateCache.set(key, {
    bytes: estimate.bytes,
    approximate: estimate.approximate,
    expiresAt: now + DISK_CACHE_TTL_MS
  });
  return estimate;
}

export function invalidateWorktreeDiskEstimateCache(wtPath?: string): void {
  if (wtPath === undefined) {
    diskEstimateCache.clear();
    return;
  }
  diskEstimateCache.delete(normalizeComparablePath(wtPath));
  diskEstimateCache.delete(normalizeComparablePath(tryRealpathSync(wtPath)));
}

export function computeWorktreeCleanupId(
  mainRepoRoot: string,
  wtPhysicalPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  return createHash("sha256")
    .update(`${normalizeComparablePath(mainRepoRoot, platform)}\0${normalizeComparablePath(wtPhysicalPath, platform)}`)
    .digest("hex");
}

export interface WorktreeSessionSummary {
  readonly sessionId: string;
  readonly title: string;
  readonly running: boolean;
}

export type WorktreeLiveProtectedReason =
  | "running-session"
  | "active-session"
  | "keep-sentinel"
  | "check-unavailable";

export type WorktreeProtectedReason =
  | WorktreeLiveProtectedReason
  | "locked";

export interface WorktreeLiveProtectionResult {
  readonly protectedReason: WorktreeLiveProtectedReason | null;
  readonly activeSessions?: readonly WorktreeSessionSummary[];
}

export type InspectLiveProtectionFn = (
  wtPhysicalPath: string
) => Promise<WorktreeLiveProtectionResult>;

export type WorktreeCleanupCategory = "protected" | "safe" | "caution";

export interface WorktreeCleanupCandidate {
  readonly cleanupId: string;
  readonly repoRoot: string;
  readonly path: string;
  readonly name: string;
  readonly branch: string | null;
  readonly headCommit: string;
  readonly managed: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
  readonly aliasedRegistration: boolean;
  readonly pathExists: boolean;
  readonly hasKeepSentinel: boolean;
  readonly dirtyFiles: number;
  readonly dirtyFilesKnown: boolean;
  readonly merged: boolean;
  readonly unpushedCommits: number;
  readonly idleDays: number;
  readonly estimatedBytes: number;
  readonly estimatedBytesKnown: boolean;
  readonly estimatedBytesApproximate: boolean;
  readonly category: WorktreeCleanupCategory;
  readonly protectedReason: WorktreeProtectedReason | null;
  readonly activeSessions: readonly WorktreeSessionSummary[];
}

/** Share one reporter across preview and removal for the lifetime of one cleanup owner. */
export function createGitLinkWarningReporter() {
  const reported = new Map<string, number>();
  return (repository: string, code: string): void => {
    const key = JSON.stringify([normalizeComparablePath(repository), code]);
    const now = Date.now();
    for (const [group, at] of reported) {
      if (now < at || now - at >= 600_000) reported.delete(group);
    }
    if (reported.has(key)) return;
    reported.set(key, now);
    console.warn("Managed worktree check failed. Cleanup refused.", { stage: "git-link-lstat", code });
  };
}

export interface InspectRepoWorktreeCandidatesOptions {
  readonly reportGitLinkError?: ReturnType<typeof createGitLinkWarningReporter>;
  readonly isManagedWorktreePath: IsManagedWorktreePathFn;
  readonly inspectLiveProtection?: InspectLiveProtectionFn;
  readonly skipDiskEstimate?: boolean;
  readonly skipProtectedDiskEstimate?: boolean;
  readonly minIdleDaysForGitCheck?: number;
  readonly probeConcurrency?: number;
  readonly maxConcurrentGit?: number;
  readonly now?: () => number;
  readonly baseRef?: string;
  readonly estimateDiskBytes?: (wtPath: string) => Promise<DirectoryDiskEstimate | null>;
  readonly execGit?: GitExecFn;
  readonly realpath?: (p: string) => Promise<string>;
  readonly signal?: AbortSignal;
}

export interface RepoWorktreeCandidatesInspection {
  readonly mainRepoRoot: string;
  readonly isBareOrInvalid: boolean;
  readonly candidates: readonly WorktreeCleanupCandidate[];
  readonly safeCount: number;
  readonly cautionCount: number;
  readonly protectedCount: number;
  readonly safeReclaimableBytes: number;
  readonly safeReclaimableApproximate: boolean;
  readonly totalIdleBytes: number;
  readonly totalIdleApproximate: boolean;
  readonly isMacOs: boolean;
  readonly scannedAtMs: number;
}

async function verifyCommitRef(
  repoRoot: string,
  ref: string,
  execGit: GitExecFn,
  signal?: AbortSignal
): Promise<boolean> {
  try {
    const res = await execGit(
      repoRoot,
      ["rev-parse", "--verify", `${ref}^{commit}`],
      { readOnly: true, timeoutMs: 5_000, signal }
    );
    return COMMIT_HEX_RE.test(res.stdout.trim());
  } catch {
    return false;
  }
}

export async function resolveRepoBaseRef(
  mainRepoPhysicalRoot: string,
  execGit: GitExecFn = defaultExecGit,
  signal?: AbortSignal
): Promise<string | undefined> {
  try {
    const sym = await execGit(
      mainRepoPhysicalRoot,
      ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
      { readOnly: true, timeoutMs: 5_000, signal }
    );
    const target = sym.stdout.trim();
    if (target.startsWith("refs/remotes/") && await verifyCommitRef(mainRepoPhysicalRoot, target, execGit, signal)) {
      return target;
    }
  } catch {
    // origin/HEAD symbolic ref not configured; fall through to standard defaults.
  }

  for (const candidate of [
    "refs/remotes/origin/main",
    "refs/remotes/origin/master",
    "refs/heads/main",
    "refs/heads/master"
  ]) {
    if (await verifyCommitRef(mainRepoPhysicalRoot, candidate, execGit, signal)) {
      return candidate;
    }
  }

  try {
    const mainSym = await execGit(
      mainRepoPhysicalRoot,
      ["symbolic-ref", "--quiet", "HEAD"],
      { readOnly: true, timeoutMs: 5_000, signal }
    );
    const headRef = mainSym.stdout.trim();
    if (headRef && await verifyCommitRef(mainRepoPhysicalRoot, headRef, execGit, signal)) {
      return headRef;
    }
  } catch {
    // Detached HEAD in primary checkout.
  }

  if (await verifyCommitRef(mainRepoPhysicalRoot, "HEAD", execGit, signal)) {
    return "HEAD";
  }
  return undefined;
}

async function inspectWorktreeMergeAndUnpushed(
  mainRepoPhysicalRoot: string,
  wtPhysicalPath: string,
  pathExistsAsDir: boolean,
  branch: string | null,
  headCommit: string,
  baseRef: string | undefined,
  execGit: GitExecFn,
  signal?: AbortSignal
): Promise<{ readonly merged: boolean; readonly unpushedCommits: number }> {
  const commitOrHead = COMMIT_HEX_RE.test(headCommit) ? headCommit : "HEAD";
  const gitTarget = pathExistsAsDir ? wtPhysicalPath : mainRepoPhysicalRoot;

  let merged = false;
  if (branch !== null && baseRef !== undefined && baseRef !== `refs/heads/${branch}`) {
    try {
      await execGit(
        mainRepoPhysicalRoot,
        ["merge-base", "--is-ancestor", commitOrHead, baseRef],
        { readOnly: true, timeoutMs: 5_000, signal }
      );
      merged = true;
    } catch {
      merged = false;
    }
  }

  if (merged) {
    return { merged: true, unpushedCommits: 0 };
  }

  let compareRef: string | undefined;
  if (branch !== null) {
    try {
      const upstreamRes = await execGit(
        mainRepoPhysicalRoot,
        ["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${branch}@{upstream}`],
        { readOnly: true, timeoutMs: 5_000, signal }
      );
      const upstream = upstreamRes.stdout.trim();
      if (upstream.length > 0) {
        compareRef = upstream;
      }
    } catch {
      compareRef = undefined;
    }
  }

  compareRef ??= baseRef;
  if (compareRef === undefined) {
    return { merged: false, unpushedCommits: 1 };
  }

  try {
    const countRes = await execGit(
      gitTarget,
      ["rev-list", "--count", `${compareRef}..${commitOrHead}`],
      { readOnly: true, timeoutMs: 5_000, signal }
    );
    const parsed = Number(countRes.stdout.trim());
    return {
      merged: false,
      unpushedCommits: Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 1
    };
  } catch {
    return { merged: false, unpushedCommits: 1 };
  }
}

async function checkWorktreeKeepSentinelFile(
  wtPhysicalPath: string,
  pathExists: boolean
): Promise<{ readonly hasKeepFile: boolean; readonly failed: boolean }> {
  if (!pathExists) {
    return { hasKeepFile: false, failed: false };
  }
  try {
    await lstat(join(wtPhysicalPath, ".worktree-keep"));
    return { hasKeepFile: true, failed: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { hasKeepFile: false, failed: false };
    }
    return { hasKeepFile: false, failed: true };
  }
}

export async function inspectRepoWorktreeCandidates(
  mainRepoRoot: string,
  options: InspectRepoWorktreeCandidatesOptions
): Promise<RepoWorktreeCandidatesInspection> {
  const nowMs = options.now?.() ?? Date.now();
  const rawExec = options.execGit ?? defaultExecGit;
  const exec = options.maxConcurrentGit !== undefined
    ? (() => {
        const limit = createConcurrencyLimiter(options.maxConcurrentGit);
        const wrapped: GitExecFn = (cwd, args, opts) => limit(() => rawExec(cwd, args, opts));
        return wrapped;
      })()
    : rawExec;

  const physicalMainRepo = await resolveMainRepoRoot(mainRepoRoot, {
    execGit: exec,
    realpath: options.realpath,
    signal: options.signal
  });

  if (physicalMainRepo === null) {
    return Object.freeze({
      mainRepoRoot: resolve(mainRepoRoot),
      isBareOrInvalid: true,
      candidates: Object.freeze([]),
      safeCount: 0,
      cautionCount: 0,
      protectedCount: 0,
      safeReclaimableBytes: 0,
      safeReclaimableApproximate: false,
      totalIdleBytes: 0,
      totalIdleApproximate: false,
      isMacOs: process.platform === "darwin",
      scannedAtMs: nowMs
    });
  }

  const linked = await listPorcelainWorktrees(physicalMainRepo, {
    execGit: exec,
    realpath: options.realpath,
    signal: options.signal
  });

  if (linked.length === 0) {
    return Object.freeze({
      mainRepoRoot: physicalMainRepo,
      isBareOrInvalid: false,
      candidates: Object.freeze([]),
      safeCount: 0,
      cautionCount: 0,
      protectedCount: 0,
      safeReclaimableBytes: 0,
      safeReclaimableApproximate: false,
      totalIdleBytes: 0,
      totalIdleApproximate: false,
      isMacOs: process.platform === "darwin",
      scannedAtMs: nowMs
    });
  }

  let baseRefPromise: Promise<string | undefined> | undefined;
  const getBaseRef = (): Promise<string | undefined> => {
    if (options.baseRef !== undefined) {
      return Promise.resolve(options.baseRef);
    }
    baseRefPromise ??= resolveRepoBaseRef(physicalMainRepo, exec, options.signal);
    return baseRefPromise;
  };

  const estimateDisk = options.estimateDiskBytes ?? estimateDirectoryDiskBytes;
  const probeConcurrency = options.probeConcurrency ?? DEFAULT_PROBE_CONCURRENCY;

  const candidates = await mapWithConcurrency(
    linked,
    probeConcurrency,
    async (entry): Promise<WorktreeCleanupCandidate> => {
      const cleanupId = computeWorktreeCleanupId(physicalMainRepo, entry.physicalPath);
      const managed = !entry.isSymbolicLink
        && options.isManagedWorktreePath(entry.physicalPath, entry.branch);

      const keepCheck = await checkWorktreeKeepSentinelFile(entry.physicalPath, entry.pathExists);
      let liveResult: WorktreeLiveProtectionResult = { protectedReason: null };
      if (options.inspectLiveProtection !== undefined) {
        try {
          liveResult = await options.inspectLiveProtection(entry.physicalPath);
        } catch {
          liveResult = { protectedReason: "check-unavailable" };
        }
      }

      const activeSessions = Object.freeze([...(liveResult.activeSessions ?? [])]);
      const hasKeepSentinel = keepCheck.hasKeepFile || liveResult.protectedReason === "keep-sentinel";

      const validDir = entry.pathExists && entry.isDirectory && !entry.isSymbolicLink;
      const unverified = validDir && liveResult.protectedReason !== "running-session"
        && await inspectGitLink(entry.physicalPath, managed ? code => options.reportGitLinkError?.(physicalMainRepo, code) : undefined) === false;
      let protectedReason: WorktreeProtectedReason | null = null;
      if (liveResult.protectedReason === "running-session") {
        protectedReason = "running-session";
      } else if (
        entry.aliasedRegistration
        || unverified
        || keepCheck.failed
        || liveResult.protectedReason === "check-unavailable"
      ) {
        protectedReason = "check-unavailable";
      } else if (liveResult.protectedReason === "active-session") {
        protectedReason = "active-session";
      } else if (hasKeepSentinel) {
        protectedReason = "keep-sentinel";
      } else if (entry.locked) {
        protectedReason = "locked";
      }

      if (protectedReason !== null) {
        let est: DirectoryDiskEstimate | null = null;
        if (!options.skipDiskEstimate && !options.skipProtectedDiskEstimate && validDir && !unverified) {
          est = await estimateDisk(entry.physicalPath).catch(() => null);
        }
        return Object.freeze({
          cleanupId,
          repoRoot: physicalMainRepo,
          path: entry.physicalPath,
          name: entry.branch ?? basename(entry.physicalPath),
          branch: entry.branch,
          headCommit: entry.headCommit,
          managed,
          locked: entry.locked,
          prunable: entry.prunable,
          aliasedRegistration: entry.aliasedRegistration,
          pathExists: entry.pathExists,
          hasKeepSentinel,
          dirtyFiles: 0,
          dirtyFilesKnown: false,
          merged: false,
          unpushedCommits: 0,
          idleDays: 0,
          estimatedBytes: est?.bytes ?? 0,
          estimatedBytesKnown: est !== null,
          estimatedBytesApproximate: est?.approximate ?? false,
          category: "protected",
          protectedReason,
          activeSessions
        });
      }

      let dirtyFiles = 0;
      let dirtyFilesKnown = !entry.pathExists;
      let idleDays = 0;

      if (validDir) {
        idleDays = await computeIdleDays(entry.physicalPath, {
          now: nowMs,
          minIdleDaysForGitCheck: options.minIdleDaysForGitCheck,
          execGit: exec,
          signal: options.signal
        });

        const skipExpensiveGitChecks =
          options.minIdleDaysForGitCheck !== undefined
          && (!managed || idleDays < options.minIdleDaysForGitCheck);

        if (!skipExpensiveGitChecks) {
          const inspectedDirty = await readCleanupDirtyFiles(entry.physicalPath, {
            execGit: exec,
            signal: options.signal
          });
          if (inspectedDirty === null) {
            return Object.freeze({
              cleanupId,
              repoRoot: physicalMainRepo,
              path: entry.physicalPath,
              name: entry.branch ?? basename(entry.physicalPath),
              branch: entry.branch,
              headCommit: entry.headCommit,
              managed,
              locked: entry.locked,
              prunable: entry.prunable,
              aliasedRegistration: entry.aliasedRegistration,
              pathExists: entry.pathExists,
              hasKeepSentinel,
              dirtyFiles: 0,
              dirtyFilesKnown: false,
              merged: false,
              unpushedCommits: 0,
              idleDays,
              estimatedBytes: 0,
              estimatedBytesKnown: false,
              estimatedBytesApproximate: false,
              category: "protected",
              protectedReason: "check-unavailable",
              activeSessions
            });
          }
          dirtyFiles = inspectedDirty;
          dirtyFilesKnown = true;
        }
      }

      let merged = false;
      let unpushedCommits = 0;
      const shouldInspectMerge =
        !entry.pathExists
        || (
          validDir
          && !(
            options.minIdleDaysForGitCheck !== undefined
            && (!managed || idleDays < options.minIdleDaysForGitCheck || dirtyFiles > 0)
          )
        );

      if (shouldInspectMerge) {
        const mergeState = await inspectWorktreeMergeAndUnpushed(
          physicalMainRepo,
          entry.physicalPath,
          validDir,
          entry.branch,
          entry.headCommit,
          await getBaseRef(),
          exec,
          options.signal
        );
        merged = mergeState.merged;
        unpushedCommits = mergeState.unpushedCommits;
      }

      let diskEstimate: DirectoryDiskEstimate | null = null;
      if (!options.skipDiskEstimate) {
        if (!entry.pathExists) {
          diskEstimate = { bytes: 0, approximate: false };
        } else if (validDir) {
          diskEstimate = await estimateDisk(entry.physicalPath).catch(() => null);
        }
      }

      const isSafe =
        managed
        && (!entry.pathExists || (validDir && dirtyFilesKnown && dirtyFiles === 0 && (merged || unpushedCommits === 0)))
        && (options.minIdleDaysForGitCheck === undefined || (validDir && idleDays >= options.minIdleDaysForGitCheck));

      const category: WorktreeCleanupCategory = isSafe ? "safe" : "caution";

      return Object.freeze({
        cleanupId,
        repoRoot: physicalMainRepo,
        path: entry.physicalPath,
        name: entry.branch ?? basename(entry.physicalPath),
        branch: entry.branch,
        headCommit: entry.headCommit,
        managed,
        locked: entry.locked,
        prunable: entry.prunable,
        aliasedRegistration: entry.aliasedRegistration,
        pathExists: entry.pathExists,
        hasKeepSentinel,
        dirtyFiles,
        dirtyFilesKnown,
        merged,
        unpushedCommits,
        idleDays,
        estimatedBytes: diskEstimate?.bytes ?? 0,
        estimatedBytesKnown: diskEstimate !== null,
        estimatedBytesApproximate: diskEstimate?.approximate ?? false,
        category,
        protectedReason: null,
        activeSessions
      });
    }
  );

  const categoryRank: Readonly<Record<WorktreeCleanupCategory, number>> = {
    safe: 0,
    caution: 1,
    protected: 2
  };
  candidates.sort((left, right) => {
    const rankDiff = categoryRank[left.category] - categoryRank[right.category];
    if (rankDiff !== 0) {
      return rankDiff;
    }
    return right.estimatedBytes - left.estimatedBytes || left.path.localeCompare(right.path);
  });

  let safeCount = 0;
  let cautionCount = 0;
  let protectedCount = 0;
  let safeReclaimableBytes = 0;
  let safeReclaimableApproximate = false;
  let totalIdleBytes = 0;
  let totalIdleApproximate = false;

  for (const item of candidates) {
    if (item.category === "safe") {
      safeCount += 1;
      safeReclaimableBytes += item.estimatedBytes;
      if (item.estimatedBytesApproximate) {
        safeReclaimableApproximate = true;
      }
      totalIdleBytes += item.estimatedBytes;
      if (item.estimatedBytesApproximate) {
        totalIdleApproximate = true;
      }
    } else if (item.category === "caution") {
      cautionCount += 1;
      totalIdleBytes += item.estimatedBytes;
      if (item.estimatedBytesApproximate) {
        totalIdleApproximate = true;
      }
    } else {
      protectedCount += 1;
    }
  }

  return Object.freeze({
    mainRepoRoot: physicalMainRepo,
    isBareOrInvalid: false,
    candidates: Object.freeze(candidates),
    safeCount,
    cautionCount,
    protectedCount,
    safeReclaimableBytes,
    safeReclaimableApproximate,
    totalIdleBytes,
    totalIdleApproximate,
    isMacOs: process.platform === "darwin",
    scannedAtMs: nowMs
  });
}

export interface WorktreeRecoverySnapshot {
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly ref: string;
  readonly commit: string;
  readonly tree: string;
  readonly headCommit: string;
}

export interface CaptureRecoverySnapshotOptions {
  readonly execGit?: GitExecFn;
  readonly signal?: AbortSignal;
}

export async function captureDirectCleanupRecoverySnapshot(
  wtPhysicalPath: string,
  mainRepoPhysicalRoot: string,
  branch: string | null,
  options?: CaptureRecoverySnapshotOptions
): Promise<WorktreeRecoverySnapshot> {
  if (await inspectGitLink(wtPhysicalPath) === false) {
    throw new WorktreeServiceError("PATH_UNSAFE", "The worktree .git entry could not be verified.");
  }
  const exec = options?.execGit ?? defaultExecGit;
  const tempDir = await mkdtemp(join(tmpdir(), "joko-wt-cleanup-idx-"));
  const tempIndex = join(tempDir, "index");

  try {
    const headRes = await exec(
      wtPhysicalPath,
      ["rev-parse", "--verify", "HEAD^{commit}"],
      { readOnly: true, timeoutMs: 5_000, signal: options?.signal }
    );
    const headCommit = headRes.stdout.trim().toLowerCase();
    if (!COMMIT_HEX_RE.test(headCommit)) {
      throw new Error("Worktree HEAD did not resolve to a valid commit.");
    }

    const indexPathRes = await exec(
      wtPhysicalPath,
      ["rev-parse", "--path-format=absolute", "--git-path", "index"],
      { readOnly: true, timeoutMs: 5_000, signal: options?.signal }
    );
    const liveIndexPath = indexPathRes.stdout.trim();
    if (liveIndexPath) {
      const resolvedLiveIndex = isAbsolute(liveIndexPath)
        ? liveIndexPath
        : resolve(wtPhysicalPath, liveIndexPath);
      await copyFile(resolvedLiveIndex, tempIndex).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
          throw error;
        }
      });
    }

    const extraEnv: Record<string, string> = {
      ...RECOVERY_SNAPSHOT_IDENTITY_ENV,
      GIT_INDEX_FILE: tempIndex
    };

    // Exclude any nested untracked git repositories so `git add -A` stages all files cleanly.
    const othersRes = await exec(
      wtPhysicalPath,
      ["ls-files", "--others", "--exclude-standard", "-z"],
      {
        readOnly: false,
        extraEnv,
        maxBuffer: GIT_LISTING_MAX_BUFFER_BYTES,
        signal: options?.signal
      }
    );
    const nestedRepos = othersRes.stdout
      .split("\0")
      .filter((entry) => entry.endsWith("/"))
      .map((entry) => entry.slice(0, -1));

    const runAdd = async (addArgs: readonly string[]): Promise<void> => {
      try {
        await exec(wtPhysicalPath, ["add", "--sparse", ...addArgs], {
          readOnly: false,
          extraEnv,
          signal: options?.signal
        });
      } catch (error) {
        if (error instanceof CleanupGitError && error.exitCode === 129) {
          await exec(wtPhysicalPath, ["add", ...addArgs], {
            readOnly: false,
            extraEnv,
            signal: options?.signal
          });
          return;
        }
        throw error;
      }
    };

    if (nestedRepos.length === 0) {
      await runAdd(["-A", "--", "."]);
    } else {
      const pathspecFile = join(tempDir, "pathspec");
      const specs = [".", ...nestedRepos.map((entry) => `:(exclude,literal)${entry}`)];
      await writeFile(pathspecFile, `${specs.join("\0")}\0`, "utf8");
      await runAdd(["-A", `--pathspec-from-file=${pathspecFile}`, "--pathspec-file-nul"]);
    }

    const treeRes = await exec(wtPhysicalPath, ["write-tree"], {
      readOnly: false,
      extraEnv,
      signal: options?.signal
    });
    const tree = treeRes.stdout.trim().toLowerCase();
    if (!COMMIT_HEX_RE.test(tree)) {
      throw new Error("git write-tree returned an invalid tree SHA.");
    }

    const message = branch
      ? `Joko direct worktree cleanup recovery snapshot (${branch})`
      : "Joko direct worktree cleanup recovery snapshot";
    const commitRes = await exec(
      wtPhysicalPath,
      ["commit-tree", tree, "-p", headCommit, "-m", message],
      {
        readOnly: false,
        extraEnv: RECOVERY_SNAPSHOT_IDENTITY_ENV,
        signal: options?.signal
      }
    );
    const commit = commitRes.stdout.trim().toLowerCase();
    if (!COMMIT_HEX_RE.test(commit)) {
      throw new Error("git commit-tree returned an invalid commit SHA.");
    }

    const ref = `${WORKTREE_DIRECT_CLEANUP_RECOVERY_REF_PREFIX}${randomUUID()}`;
    await exec(mainRepoPhysicalRoot, ["update-ref", ref, commit], {
      readOnly: false,
      signal: options?.signal
    });

    const verified = await exec(
      mainRepoPhysicalRoot,
      ["rev-parse", "--verify", `${ref}^{commit}`],
      { readOnly: true, timeoutMs: 5_000, signal: options?.signal }
    );
    if (verified.stdout.trim().toLowerCase() !== commit) {
      throw new Error("Failed to verify direct cleanup recovery snapshot ref.");
    }

    return Object.freeze({
      worktreePath: wtPhysicalPath,
      branch,
      ref,
      commit,
      tree,
      headCommit
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export type WorktreeCleanupMode = "manual" | "auto";

export type WorktreeCleanupSkipReason =
  | "bare-or-not-repo"
  | "not-found"
  | "not-managed"
  | "running-session"
  | "active-session"
  | "keep-sentinel"
  | "locked"
  | "aliased-registration"
  | "check-unavailable"
  | "policy-disabled"
  | "not-idle"
  | "dirty"
  | "unpushed"
  | "snapshot-failed"
  | "remove-failed";

export interface WorktreeCleanupSkippedItem {
  readonly path: string;
  readonly reason: WorktreeCleanupSkipReason;
  readonly message?: string;
}

export interface CleanupRepoIdleWorktreesRequest {
  readonly reportGitLinkError?: ReturnType<typeof createGitLinkWarningReporter>;
  readonly paths: readonly string[];
  readonly mode?: WorktreeCleanupMode;
  readonly allowUnpushed?: boolean;
  readonly deleteMergedBranches?: boolean;
  readonly isManagedWorktreePath: IsManagedWorktreePathFn;
  readonly inspectLiveProtection?: InspectLiveProtectionFn;
  readonly readPolicy?: () => Promise<WorktreeAutoCleanupPolicy> | WorktreeAutoCleanupPolicy;
  readonly onWorktreeRemoved?: (wtPhysicalPath: string) => Promise<void> | void;
  readonly captureRecoverySnapshot?: (
    wtPhysicalPath: string,
    mainRepoPhysicalRoot: string,
    branch: string | null
  ) => Promise<WorktreeRecoverySnapshot>;
  readonly estimateDiskBytes?: (wtPath: string) => Promise<DirectoryDiskEstimate | null>;
  readonly now?: () => number;
  readonly baseRef?: string;
  readonly execGit?: GitExecFn;
  readonly realpath?: (p: string) => Promise<string>;
  readonly signal?: AbortSignal;
}

export interface CleanupRepoIdleWorktreesResult {
  readonly mainRepoRoot: string;
  readonly removedPaths: readonly string[];
  readonly skipped: readonly WorktreeCleanupSkippedItem[];
  readonly deletedBranches: readonly string[];
  readonly recoverySnapshots: readonly WorktreeRecoverySnapshot[];
  readonly reclaimedBytes: number;
}

async function isBranchCheckedOutAnywhere(
  mainRepoPhysicalRoot: string,
  branch: string,
  execGit: GitExecFn,
  signal?: AbortSignal
): Promise<boolean> {
  const res = await execGit(
    mainRepoPhysicalRoot,
    ["worktree", "list", "--porcelain", "-z"],
    {
      readOnly: true,
      maxBuffer: GIT_LISTING_MAX_BUFFER_BYTES,
      signal
    }
  );
  const records = parsePorcelainWorktreeRecords(res.stdout);
  return records.some((record) => record.branch === branch);
}

export async function cleanupRepoIdleWorktrees(
  mainRepoRoot: string,
  request: CleanupRepoIdleWorktreesRequest
): Promise<CleanupRepoIdleWorktreesResult> {
  if (!Array.isArray(request.paths)) {
    throw new WorktreeServiceError("INVALID_ARGUMENT", "Cleanup paths must be an array.");
  }
  if (request.paths.length > WORKTREE_DIRECT_CLEANUP_MAX_PATHS) {
    throw new WorktreeServiceError(
      "INVALID_ARGUMENT",
      `Cannot clean more than ${WORKTREE_DIRECT_CLEANUP_MAX_PATHS} worktrees in a single batch.`,
      { maximumPaths: WORKTREE_DIRECT_CLEANUP_MAX_PATHS }
    );
  }

  const exec = request.execGit ?? defaultExecGit;
  const realpathFn = request.realpath ?? realpath;
  const mode: WorktreeCleanupMode = request.mode ?? "manual";
  const effectiveAllowUnpushed = mode === "auto" ? false : request.allowUnpushed === true;

  // Deduplicate requested paths by comparable physical key while preserving physical path casing.
  const deduplicatedTargets = new Map<string, string>();
  for (const rawTarget of request.paths) {
    if (typeof rawTarget !== "string" || rawTarget.trim().length === 0 || rawTarget.includes("\0")) {
      continue;
    }
    const physicalTarget = await resolvePhysicalOrMissingPath(rawTarget, realpathFn);
    const key = normalizeComparablePath(physicalTarget);
    if (!deduplicatedTargets.has(key)) {
      deduplicatedTargets.set(key, physicalTarget);
    }
  }

  if (deduplicatedTargets.size === 0) {
    const resolved = await resolveMainRepoRoot(mainRepoRoot, {
      execGit: exec,
      realpath: realpathFn,
      signal: request.signal
    });
    return Object.freeze({
      mainRepoRoot: resolved ?? resolve(mainRepoRoot),
      removedPaths: Object.freeze([]),
      skipped: Object.freeze([]),
      deletedBranches: Object.freeze([]),
      recoverySnapshots: Object.freeze([]),
      reclaimedBytes: 0
    });
  }

  const physicalMainRepo = await resolveMainRepoRoot(mainRepoRoot, {
    execGit: exec,
    realpath: realpathFn,
    signal: request.signal
  });

  if (physicalMainRepo === null) {
    return Object.freeze({
      mainRepoRoot: resolve(mainRepoRoot),
      removedPaths: Object.freeze([]),
      skipped: Object.freeze(
        [...deduplicatedTargets.values()].map((targetPath) =>
          Object.freeze({ path: targetPath, reason: "bare-or-not-repo" as const })
        )
      ),
      deletedBranches: Object.freeze([]),
      recoverySnapshots: Object.freeze([]),
      reclaimedBytes: 0
    });
  }

  const removedPaths: string[] = [];
  const skipped: WorktreeCleanupSkippedItem[] = [];
  const deletedBranches: string[] = [];
  const recoverySnapshots: WorktreeRecoverySnapshot[] = [];
  let reclaimedBytes = 0;

  let baseRefPromise: Promise<string | undefined> | undefined;
  const getBaseRef = (): Promise<string | undefined> => {
    if (request.baseRef !== undefined) {
      return Promise.resolve(request.baseRef);
    }
    baseRefPromise ??= resolveRepoBaseRef(physicalMainRepo, exec, request.signal);
    return baseRefPromise;
  };

  const readCurrentPolicy = async (): Promise<WorktreeAutoCleanupPolicy> =>
    request.readPolicy !== undefined
      ? await request.readPolicy()
      : DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY;

  for (const [targetKey, requestedPhysicalPath] of deduplicatedTargets) {
    request.signal?.throwIfAborted();

    await withWorktreeSourceLock(
      physicalMainRepo,
      async () => {
        // 1. In auto mode, re-read policy inside the per-repo lock before touching anything.
        let policy = await readCurrentPolicy();
        if (mode === "auto" && !policy.enabled) {
          skipped.push(Object.freeze({ path: requestedPhysicalPath, reason: "policy-disabled" }));
          return;
        }

        // 2. Reject unmanaged paths unconditionally before any further inspection.
        if (
          OPERATION_WORKTREE_PATH_RE.test(requestedPhysicalPath)
          || !request.isManagedWorktreePath(requestedPhysicalPath, null)
        ) {
          // Wait to also check if a branch-aware matcher accepts it when found in porcelain,
          // otherwise reject immediately as not-managed.
          const quickList = await listPorcelainWorktrees(physicalMainRepo, {
            execGit: exec,
            realpath: realpathFn,
            signal: request.signal
          }).catch(() => null);
          const matchedEntry = quickList?.find((item) => item.comparableKey === targetKey);
          if (
            matchedEntry === undefined
            || OPERATION_WORKTREE_PATH_RE.test(matchedEntry.physicalPath)
            || (!matchedEntry.aliasedRegistration && matchedEntry.isSymbolicLink)
            || !request.isManagedWorktreePath(matchedEntry.physicalPath, matchedEntry.branch)
          ) {
            skipped.push(Object.freeze({ path: requestedPhysicalPath, reason: "not-managed" }));
            return;
          }
        }

        // 3. Re-list porcelain worktrees inside the lock to observe current registration state.
        let linkedEntries: readonly PorcelainLinkedWorktree[];
        try {
          linkedEntries = await listPorcelainWorktrees(physicalMainRepo, {
            execGit: exec,
            realpath: realpathFn,
            signal: request.signal
          });
        } catch {
          skipped.push(Object.freeze({ path: requestedPhysicalPath, reason: "check-unavailable" }));
          return;
        }

        const entry = linkedEntries.find((item) => item.comparableKey === targetKey);
        if (entry === undefined) {
          skipped.push(Object.freeze({ path: requestedPhysicalPath, reason: "not-found" }));
          return;
        }

        const wtPath = entry.physicalPath;
        if (
          OPERATION_WORKTREE_PATH_RE.test(wtPath)
          || !request.isManagedWorktreePath(wtPath, entry.branch)
        ) {
          skipped.push(Object.freeze({ path: wtPath, reason: "not-managed" }));
          return;
        }

        if (entry.aliasedRegistration) {
          skipped.push(Object.freeze({ path: wtPath, reason: "aliased-registration" }));
          return;
        }

        if (entry.isSymbolicLink) {
          skipped.push(Object.freeze({ path: wtPath, reason: "not-managed" }));
          return;
        }

        // 4. Re-verify .worktree-keep sentinel and live session protection callback.
        let live: WorktreeLiveProtectionResult = { protectedReason: null };
        if (request.inspectLiveProtection !== undefined) {
          try {
            live = await request.inspectLiveProtection(wtPath);
          } catch {
            live = { protectedReason: "check-unavailable" };
          }
        }
        if (live.protectedReason === "running-session") {
          skipped.push(Object.freeze({ path: wtPath, reason: "running-session" }));
          return;
        }
        const checkLink = () => inspectGitLink(wtPath, code => request.reportGitLinkError?.(physicalMainRepo, code));
        if (entry.pathExists && (!entry.isDirectory || await checkLink() === false)) {
          skipped.push(Object.freeze({ path: wtPath, reason: "check-unavailable" }));
          return;
        }
        const keepCheck = await checkWorktreeKeepSentinelFile(wtPath, entry.pathExists);
        const reason = entry.locked ? "locked" : keepCheck.failed ? "check-unavailable"
          : keepCheck.hasKeepFile ? "keep-sentinel" : live.protectedReason;
        if (reason !== null) {
          skipped.push(Object.freeze({ path: wtPath, reason }));
          return;
        }

        // 5. In auto mode, re-compute full Git+reflog idleDays and re-verify threshold.
        const nowMs = request.now?.() ?? Date.now();
        let idleDays = 0;
        if (mode === "auto") {
          if (!entry.pathExists) {
            skipped.push(Object.freeze({ path: wtPath, reason: "not-idle" }));
            return;
          }
          idleDays = await computeIdleDays(wtPath, {
            now: nowMs,
            execGit: exec,
            signal: request.signal
          });
          policy = await readCurrentPolicy();
          if (!policy.enabled) {
            skipped.push(Object.freeze({ path: wtPath, reason: "policy-disabled" }));
            return;
          }
          if (idleDays < policy.idleDays) {
            skipped.push(Object.freeze({ path: wtPath, reason: "not-idle" }));
            return;
          }
        }

        // 6. Re-verify clean working tree (dirtyFiles === 0; never pass --force).
        if (entry.pathExists) {
          const dirtyFiles = await readCleanupDirtyFiles(wtPath, {
            execGit: exec,
            signal: request.signal
          });
          if (dirtyFiles === null) {
            skipped.push(Object.freeze({ path: wtPath, reason: "check-unavailable" }));
            return;
          }
          if (dirtyFiles > 0) {
            skipped.push(Object.freeze({ path: wtPath, reason: "dirty" }));
            return;
          }
        }

        // 7. Re-verify merge / unpushed status and capture recovery snapshot when required.
        const { merged, unpushedCommits } = await inspectWorktreeMergeAndUnpushed(
          physicalMainRepo,
          wtPath,
          entry.pathExists && entry.isDirectory,
          entry.branch,
          entry.headCommit,
          await getBaseRef(),
          exec,
          request.signal
        );

        let capturedSnapshot: WorktreeRecoverySnapshot | undefined;
        if (!merged && unpushedCommits > 0) {
          if (!effectiveAllowUnpushed) {
            skipped.push(Object.freeze({ path: wtPath, reason: "unpushed" }));
            return;
          }
          if (!entry.pathExists) {
            skipped.push(
              Object.freeze({
                path: wtPath,
                reason: "snapshot-failed",
                message: "Cannot capture recovery snapshot for an absent worktree directory."
              })
            );
            return;
          }
          try {
            const snapshotFn = request.captureRecoverySnapshot ?? (
              (wt, repo, br) => captureDirectCleanupRecoverySnapshot(wt, repo, br, {
                execGit: exec,
                signal: request.signal
              })
            );
            capturedSnapshot = await snapshotFn(wtPath, physicalMainRepo, entry.branch);
          } catch (error) {
            skipped.push(
              Object.freeze({
                path: wtPath,
                reason: "snapshot-failed",
                message: error instanceof Error ? error.message : String(error)
              })
            );
            return;
          }
        }

        const estimatedBeforeRemove =
          mode === "manual" && entry.pathExists
            ? await (request.estimateDiskBytes ?? estimateDirectoryDiskBytes)(wtPath).catch(() => null)
            : null;

        // 8. Final policy check right before mutating removal in auto mode.
        if (mode === "auto") {
          policy = await readCurrentPolicy();
          if (!policy.enabled) {
            skipped.push(Object.freeze({ path: wtPath, reason: "policy-disabled" }));
            return;
          }
          if (idleDays < policy.idleDays) {
            skipped.push(Object.freeze({ path: wtPath, reason: "not-idle" }));
            return;
          }
        }

        // 9. Remove only this registration, including when its directory is already gone.
        let stillOnDisk = false;
        try {
          const currentStat = await lstat(wtPath);
          if (currentStat.isSymbolicLink() || !currentStat.isDirectory()) {
            skipped.push(Object.freeze({ path: wtPath, reason: "not-managed" }));
            return;
          }
          stillOnDisk = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
            skipped.push(Object.freeze({ path: wtPath, reason: "check-unavailable" }));
            return;
          }
          stillOnDisk = false;
        }

        if (stillOnDisk !== entry.pathExists || (stillOnDisk && await checkLink() === false)) {
          skipped.push(Object.freeze({ path: wtPath, reason: "check-unavailable" }));
          return;
        }
        try {
          await exec(physicalMainRepo, ["worktree", "remove", wtPath], {
            readOnly: false,
            signal: request.signal
          });
        } catch (error) {
          skipped.push(
            Object.freeze({
              path: wtPath,
              reason: "remove-failed",
              message: error instanceof Error ? error.message : String(error)
            })
          );
          return;
        }

        if (capturedSnapshot !== undefined) {
          recoverySnapshots.push(capturedSnapshot);
        }
        removedPaths.push(wtPath);
        reclaimedBytes += estimatedBeforeRemove?.bytes ?? 0;
        invalidateWorktreeDiskEstimateCache(wtPath);

        if (request.onWorktreeRemoved !== undefined) {
          await request.onWorktreeRemoved(wtPath);
        }

        // 10. Optionally delete merged joko/ephemeral/* branch strictly via `git branch -d`.
        const latestPolicy = await readCurrentPolicy();
        const shouldDeleteMergedBranches = mode === "auto"
          ? latestPolicy.enabled && latestPolicy.deleteMergedBranches
          : (request.deleteMergedBranches ?? latestPolicy.deleteMergedBranches);

        if (
          shouldDeleteMergedBranches
          && entry.branch !== null
          && isJokoManagedBranch(entry.branch)
        ) {
          const checkedOutElsewhere = await isBranchCheckedOutAnywhere(
            physicalMainRepo,
            entry.branch,
            exec,
            request.signal
          ).catch(() => true);

          if (!checkedOutElsewhere) {
            try {
              await exec(physicalMainRepo, ["branch", "-d", entry.branch], {
                readOnly: false,
                signal: request.signal
              });
              deletedBranches.push(entry.branch);
            } catch {
              // Git refused `-d` (e.g. unmerged into HEAD/upstream); preserve branch safely.
            }
          }
        }
      },
      request.signal
    );
  }

  return Object.freeze({
    mainRepoRoot: physicalMainRepo,
    removedPaths: Object.freeze(removedPaths),
    skipped: Object.freeze(skipped),
    deletedBranches: Object.freeze(deletedBranches),
    recoverySnapshots: Object.freeze(recoverySnapshots),
    reclaimedBytes
  });
}
