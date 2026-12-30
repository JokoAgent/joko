import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs, {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyWorktreeAutoCleanupPolicyPatch,
  cleanupRepoIdleWorktrees,
  computeIdleDays,
  computeLinkedWorktreeKey,
  computeWorkspaceClutterTier,
  countPorcelainStatusEntries,
  createGitLinkWarningReporter,
  createJokoManagedWorktreeMatcher,
  DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY,
  defaultExecGit,
  estimateDirectoryDiskBytes,
  inspectMainCheckout,
  inspectRepoWorktreeCandidates,
  invalidateWorktreeDiskEstimateCache,
  isJokoManagedBranch,
  listLinkedWorktreesWithDirtyProbe,
  listPorcelainWorktrees,
  normalizeComparablePath,
  normalizeWorktreeAutoCleanupPolicy,
  readCleanupDirtyFiles,
  readWorkspaceClutterSummary,
  resolveMainRepoRoot,
  resolveWorktreeGitDir,
  shouldTriggerAutoCleanupAfterPolicyChange,
  undoMainBranchCheckout,
  checkoutMainBranch,
  reviewMainBranchCheckout,
  applyMainBranchCheckout,
  WORKTREE_DIRECT_CLEANUP_MAX_PATHS,
  WORKTREE_IDLE_DAYS_OPTIONS,
  type GitExecFn,
  type WorktreeAutoCleanupPolicy
} from "./index.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];

const REPO_HASH = "0123456789abcdef0123";
function makeSlotId(index: number): string {
  return `wt-${index.toString(16).padStart(24, "0")}`;
}
function makeOperationSlotId(index: number): string {
  return `operation-${index.toString(16).padStart(24, "0")}`;
}

async function runGitCmd(
  cwd: string,
  args: readonly string[],
  extraEnv?: Readonly<Record<string, string>>
): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    windowsHide: true,
    env: {
      ...process.env,
      LC_ALL: "C",
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "Never",
      ...extraEnv
    }
  });
  return stdout.trim();
}

async function createTempWorkspace(prefix = "joko-idle-wt-"): Promise<{
  readonly root: string;
  readonly repo: string;
  readonly storageRoot: string;
  readonly repoStorageDir: string;
  readonly isManaged: ReturnType<typeof createJokoManagedWorktreeMatcher>;
  readonly addManagedWorktree: (
    slotIndex: number,
    branch: string,
    options?: { readonly createBranch?: boolean; readonly startPoint?: string }
  ) => Promise<string>;
}> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempRoots.push(root);

  const repo = join(root, "MixedCase-Project");
  const storageRoot = join(root, "JokoData", "worktrees");
  const repoStorageDir = join(storageRoot, `repo-${REPO_HASH}`);
  await mkdir(repo, { recursive: true });
  await mkdir(repoStorageDir, { recursive: true });

  await runGitCmd(repo, ["init", "-b", "main"]);
  await runGitCmd(repo, ["config", "user.name", "Joko Test"]);
  await runGitCmd(repo, ["config", "user.email", "test@joko.local"]);
  await runGitCmd(repo, ["config", "core.autocrlf", "false"]);
  await writeFile(join(repo, "README.md"), "# Joko Test Repo\n", "utf8");
  await writeFile(join(repo, "app.ts"), "export const v = 1;\n", "utf8");
  await runGitCmd(repo, ["add", "."]);
  await runGitCmd(repo, ["commit", "-m", "initial commit"]);

  const isManaged = createJokoManagedWorktreeMatcher(storageRoot);

  const addManagedWorktree = async (
    slotIndex: number,
    branch: string,
    options?: { readonly createBranch?: boolean; readonly startPoint?: string }
  ): Promise<string> => {
    const wtPath = join(repoStorageDir, makeSlotId(slotIndex));
    const createBranch = options?.createBranch ?? true;
    const startPoint = options?.startPoint ?? "main";
    if (createBranch) {
      await runGitCmd(repo, ["worktree", "add", "-b", branch, wtPath, startPoint]);
    } else {
      await runGitCmd(repo, ["worktree", "add", wtPath, branch]);
    }
    return await realpath(wtPath);
  };

  return {
    root,
    repo: await realpath(repo),
    storageRoot: await realpath(storageRoot),
    repoStorageDir: await realpath(repoStorageDir),
    isManaged,
    addManagedWorktree
  };
}

beforeEach(() => {
  invalidateWorktreeDiskEstimateCache();
});

afterEach(async () => {
  invalidateWorktreeDiskEstimateCache();
  for (const dir of tempRoots.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 4 }).catch(() => undefined);
  }
});

describe("auto-cleanup-policy", () => {
  it("normalizes policy values safely and preserves opt-in defaults", () => {
    expect(WORKTREE_IDLE_DAYS_OPTIONS).toEqual([7, 14, 30]);
    expect(DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY).toEqual({
      enabled: false,
      idleDays: 14,
      deleteMergedBranches: true,
      customized: false
    });
    expect(Object.isFrozen(DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY)).toBe(true);

    expect(normalizeWorktreeAutoCleanupPolicy(undefined)).toEqual(DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY);
    expect(normalizeWorktreeAutoCleanupPolicy(null)).toEqual(DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY);
    expect(normalizeWorktreeAutoCleanupPolicy([])).toEqual(DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY);
    expect(normalizeWorktreeAutoCleanupPolicy("invalid")).toEqual(DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY);

    // Invalid idleDays values (including proto3 0 default) fall back to 14.
    expect(
      normalizeWorktreeAutoCleanupPolicy({ enabled: true, idleDays: 0, deleteMergedBranches: false })
    ).toEqual({
      enabled: true,
      idleDays: 14,
      deleteMergedBranches: false,
      customized: true
    });
    expect(
      normalizeWorktreeAutoCleanupPolicy({ enabled: true, idleDays: 15 })
    ).toEqual({
      enabled: true,
      idleDays: 14,
      deleteMergedBranches: true,
      customized: true
    });
    expect(
      normalizeWorktreeAutoCleanupPolicy({ enabled: false, idleDays: 30, customized: false })
    ).toEqual({
      enabled: false,
      idleDays: 30,
      deleteMergedBranches: true,
      customized: false
    });

    const patched = applyWorktreeAutoCleanupPolicyPatch(DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY, {
      enabled: true,
      idleDays: 7
    });
    expect(patched).toEqual({
      enabled: true,
      idleDays: 7,
      deleteMergedBranches: true,
      customized: true
    });
  });

  it("triggers background sweep only when enabling, tightening idleDays, or enabling branch deletion", () => {
    const baseOff: WorktreeAutoCleanupPolicy = {
      enabled: false,
      idleDays: 14,
      deleteMergedBranches: true,
      customized: false
    };
    const enabled30NoBranch: WorktreeAutoCleanupPolicy = {
      enabled: true,
      idleDays: 30,
      deleteMergedBranches: false,
      customized: true
    };
    const enabled7NoBranch: WorktreeAutoCleanupPolicy = {
      enabled: true,
      idleDays: 7,
      deleteMergedBranches: false,
      customized: true
    };
    const enabled7WithBranch: WorktreeAutoCleanupPolicy = {
      enabled: true,
      idleDays: 7,
      deleteMergedBranches: true,
      customized: true
    };

    // false -> true triggers
    expect(shouldTriggerAutoCleanupAfterPolicyChange(baseOff, enabled30NoBranch)).toBe(true);
    // 30 -> 7 while enabled triggers
    expect(shouldTriggerAutoCleanupAfterPolicyChange(enabled30NoBranch, enabled7NoBranch)).toBe(true);
    // deleteMergedBranches false -> true while enabled triggers
    expect(shouldTriggerAutoCleanupAfterPolicyChange(enabled7NoBranch, enabled7WithBranch)).toBe(true);

    // true -> false does NOT trigger
    expect(shouldTriggerAutoCleanupAfterPolicyChange(enabled7WithBranch, baseOff)).toBe(false);
    // 7 -> 30 while enabled does NOT trigger
    expect(shouldTriggerAutoCleanupAfterPolicyChange(enabled7NoBranch, enabled30NoBranch)).toBe(false);
    // deleteMergedBranches true -> false while enabled does NOT trigger
    expect(shouldTriggerAutoCleanupAfterPolicyChange(enabled7WithBranch, enabled7NoBranch)).toBe(false);
    // 30 -> 7 while disabled does NOT trigger
    expect(
      shouldTriggerAutoCleanupAfterPolicyChange(
        { ...baseOff, idleDays: 30 },
        { ...baseOff, idleDays: 7 }
      )
    ).toBe(false);
  });
});

describe("physical path normalization, bare repo guard, and Joko managed identification", () => {
  it("normalizes comparable paths per platform while preserving root slashes", () => {
    expect(normalizeComparablePath("D:\\Joko\\Worktrees\\Slot\\", "win32")).toBe(
      "d:\\joko\\worktrees\\slot"
    );
    expect(normalizeComparablePath("d:/joko/worktrees/slot", "win32")).toBe(
      "d:\\joko\\worktrees\\slot"
    );
    expect(normalizeComparablePath("C:\\", "win32")).toBe("c:\\");
    expect(normalizeComparablePath("/Users/Joko/Repo/", "darwin")).toBe("/Users/Joko/Repo");
    expect(normalizeComparablePath("/", "linux")).toBe("/");
  });

  it("resolves physical main repo root across linked worktrees and rejects bare repos (62b4d49a46 & 5e416d6b2f)", { timeout: 40_000 }, async () => {
    const ws = await createTempWorkspace();
    const wt = await ws.addManagedWorktree(1, "joko/ephemeral/t1");

    // Main repo, subdirectory, and linked worktree all resolve to the physical main repo root with real casing.
    const subDir = join(ws.repo, "nested", "dir");
    await mkdir(subDir, { recursive: true });
    expect(await resolveMainRepoRoot(ws.repo)).toBe(ws.repo);
    expect(await resolveMainRepoRoot(subDir)).toBe(ws.repo);
    expect(await resolveMainRepoRoot(wt)).toBe(ws.repo);

    if (process.platform === "win32") {
      expect(await resolveMainRepoRoot(ws.repo.toLowerCase())).toBe(ws.repo);
      expect(ws.repo).toContain("MixedCase-Project");
    }

    // Bare repository with .git suffix AND bare repository without .git suffix AND linked worktree attached to bare repo -> all return null!
    const bareWithExt = join(ws.root, "bare-project.git");
    const bareWithoutExt = join(ws.root, "bare-plain-folder");
    const bareLinkedWt = join(ws.root, "bare-linked-wt");
    await runGitCmd(ws.root, ["clone", "--bare", ws.repo, bareWithExt]);
    await runGitCmd(ws.root, ["init", "--bare", bareWithoutExt]);
    await runGitCmd(bareWithExt, ["worktree", "add", "-b", "joko/ephemeral/from-bare", bareLinkedWt, "main"]);

    expect(await resolveMainRepoRoot(bareWithExt)).toBeNull();
    expect(await resolveMainRepoRoot(bareWithoutExt)).toBeNull();
    expect(await resolveMainRepoRoot(bareLinkedWt)).toBeNull();
    expect(await resolveMainRepoRoot(join(ws.root, "non-existent-path"))).toBeNull();
    const nonGitDir = join(ws.root, "plain-non-git");
    await mkdir(nonGitDir, { recursive: true });
    expect(await resolveMainRepoRoot(nonGitDir)).toBeNull();

    // Inspection and cleanup against bare repo safely refuse to operate.
    const bareInspection = await inspectRepoWorktreeCandidates(bareWithExt, {
      isManagedWorktreePath: () => true
    });
    expect(bareInspection.isBareOrInvalid).toBe(true);
    expect(bareInspection.candidates).toEqual([]);

    const bareCleanup = await cleanupRepoIdleWorktrees(bareWithExt, {
      paths: [bareLinkedWt],
      isManagedWorktreePath: () => true
    });
    expect(bareCleanup.removedPaths).toEqual([]);
    expect(bareCleanup.skipped[0]?.reason).toBe("bare-or-not-repo");
    expect(existsSync(bareLinkedWt)).toBe(true);
  });

  it("matches Joko managed worktree slots and excludes operation-*, child-worktree roots, and external checkouts", { timeout: 40_000 }, async () => {
    const ws = await createTempWorkspace();
    const managedSlot = join(ws.repoStorageDir, makeSlotId(2));
    const operationSlot = join(ws.repoStorageDir, makeOperationSlotId(2));
    const childAgentSlot = join(ws.root, "JokoData", "native-managed-child-worktrees", `repo-${REPO_HASH}`, makeSlotId(2));
    const externalPath = join(ws.root, "external-wt");
    const extraTracked = join(ws.root, "custom-tracked-wt");

    const matcher = createJokoManagedWorktreeMatcher(ws.storageRoot, new Set([extraTracked]));
    expect(matcher(managedSlot, "joko/ephemeral/abc")).toBe(true);
    if (process.platform === "win32") {
      expect(matcher(managedSlot.toUpperCase(), "joko/ephemeral/abc")).toBe(true);
    }
    expect(matcher(extraTracked, null)).toBe(true);
    expect(matcher(operationSlot, "joko/ephemeral/abc")).toBe(false);
    expect(matcher(childAgentSlot, "joko/ephemeral/abc")).toBe(false);
    expect(matcher(externalPath, "joko/ephemeral/abc")).toBe(false);

    expect(isJokoManagedBranch("joko/ephemeral/123456789abc-deadbeef")).toBe(true);
    expect(isJokoManagedBranch("feature/my-work")).toBe(false);
    expect(isJokoManagedBranch("main")).toBe(false);

    // Ensure listPorcelainWorktrees skips primary checkout and temporary operation-<24hex> directories.
    const realManaged = await ws.addManagedWorktree(3, "joko/ephemeral/real-slot");
    const realOperation = join(ws.repoStorageDir, makeOperationSlotId(3));
    await runGitCmd(ws.repo, ["worktree", "add", "--detach", realOperation, "main"]);

    const listed = await listPorcelainWorktrees(ws.repo);
    expect(listed.map((item) => item.physicalPath)).toEqual([realManaged]);
  });
});

describe("safeguards, index-flag masked files, idle days, recovery snapshots, and batch cleanup", () => {
  it("protects live sessions (case-insensitively on win32), .worktree-keep, git lock, active merge/rebase, aliased registrations, and rejects unmanaged or symlink paths", { timeout: 60_000 }, async () => {
    const ws = await createTempWorkspace();

    const safeWt = await ws.addManagedWorktree(1, "joko/ephemeral/safe-1");
    const runningSessionWt = await ws.addManagedWorktree(2, "joko/ephemeral/running-2");
    const activeScheduleWt = await ws.addManagedWorktree(3, "joko/ephemeral/scheduled-3");
    const keepSentinelWt = await ws.addManagedWorktree(4, "joko/ephemeral/keep-4");
    const lockedWt = await ws.addManagedWorktree(5, "joko/ephemeral/locked-5");
    const mergeOpWt = await ws.addManagedWorktree(6, "joko/ephemeral/merge-op-6");
    const externalWt = join(ws.root, "user-external-wt");
    await runGitCmd(ws.repo, ["worktree", "add", "-b", "feature/external", externalWt, "main"]);
    const physicalExternalWt = await realpath(externalWt);

    // Symlink inside managed storage pointing outside
    const symlinkTarget = join(ws.root, "symlink-target-dir");
    await mkdir(symlinkTarget, { recursive: true });
    const symlinkSlot = join(ws.repoStorageDir, makeSlotId(99));
    await symlink(symlinkTarget, symlinkSlot, process.platform === "win32" ? "junction" : "dir");

    // 1. .worktree-keep sentinel
    await writeFile(join(keepSentinelWt, ".worktree-keep"), "", "utf8");

    // 2. git worktree lock
    await runGitCmd(ws.repo, ["worktree", "lock", lockedWt]);

    // 3. Active MERGE_HEAD in worktree git dir with clean `git status`
    const mergeWtGitDir = await runGitCmd(mergeOpWt, ["rev-parse", "--path-format=absolute", "--git-dir"]);
    const headSha = await runGitCmd(mergeOpWt, ["rev-parse", "HEAD"]);
    await writeFile(join(mergeWtGitDir, "MERGE_HEAD"), `${headSha}\n`, "utf8");
    expect(await readCleanupDirtyFiles(mergeOpWt)).toBe(1);

    // Track exact casing passed into inspectLiveProtection & onWorktreeRemoved (5e416d6b2f).
    const observedPaths: string[] = [];
    const runningKey = normalizeComparablePath(
      process.platform === "win32" ? runningSessionWt.toUpperCase() : runningSessionWt
    );
    const activeKey = normalizeComparablePath(activeScheduleWt);

    const inspectLiveProtection = async (wtPhysicalPath: string) => {
      observedPaths.push(wtPhysicalPath);
      const key = normalizeComparablePath(wtPhysicalPath);
      if (key === runningKey) {
        return {
          protectedReason: "running-session" as const,
          activeSessions: [{ sessionId: "sess-run", title: "Running Task", running: true }]
        };
      }
      if (key === activeKey) {
        return {
          protectedReason: "active-session" as const,
          activeSessions: [{ sessionId: "sess-sched", title: "Scheduled Task", running: false }]
        };
      }
      return { protectedReason: null };
    };

    const inspection = await inspectRepoWorktreeCandidates(
      process.platform === "win32" ? ws.repo.toLowerCase() : ws.repo,
      {
        isManagedWorktreePath: ws.isManaged,
        inspectLiveProtection
      }
    );

    // Physical Windows casing preserved on mainRepoRoot and candidate paths!
    expect(inspection.mainRepoRoot).toBe(ws.repo);
    expect(inspection.mainRepoRoot).toContain("MixedCase-Project");
    expect(observedPaths).toContain(physicalExternalWt);
    for (const seen of observedPaths.filter((p) => p !== physicalExternalWt)) {
      expect(seen).toContain("JokoData");
    }
    const byPath = new Map(inspection.candidates.map((c) => [c.path, c]));
    expect(byPath.get(safeWt)).toMatchObject({
      category: "safe",
      managed: true,
      dirtyFiles: 0,
      merged: true
    });
    expect(byPath.get(runningSessionWt)).toMatchObject({
      category: "protected",
      protectedReason: "running-session"
    });
    expect(byPath.get(activeScheduleWt)).toMatchObject({
      category: "protected",
      protectedReason: "active-session"
    });
    expect(byPath.get(keepSentinelWt)).toMatchObject({
      category: "protected",
      protectedReason: "keep-sentinel",
      hasKeepSentinel: true
    });
    expect(byPath.get(lockedWt)).toMatchObject({
      category: "protected",
      protectedReason: "locked",
      locked: true
    });
    expect(byPath.get(mergeOpWt)).toMatchObject({
      category: "caution",
      dirtyFiles: 1
    });
    expect(byPath.get(physicalExternalWt)).toMatchObject({
      category: "caution",
      managed: false
    });

    // Attempt cleanup passing ALL paths (including external, symlink, protected, merge-op, and safe):
    const removedCallbackPaths: string[] = [];
    const cleanup = await cleanupRepoIdleWorktrees(ws.repo, {
      paths: [
        safeWt,
        runningSessionWt,
        activeScheduleWt,
        keepSentinelWt,
        lockedWt,
        mergeOpWt,
        physicalExternalWt,
        symlinkSlot
      ],
      isManagedWorktreePath: ws.isManaged,
      inspectLiveProtection,
      onWorktreeRemoved: (p) => {
        removedCallbackPaths.push(p);
      }
    });

    expect(cleanup.removedPaths).toEqual([safeWt]);
    expect(removedCallbackPaths).toEqual([safeWt]);
    expect(cleanup.deletedBranches).toEqual(["joko/ephemeral/safe-1"]);
    expect(existsSync(safeWt)).toBe(false);

    const skipByReason = new Map(cleanup.skipped.map((s) => [s.path, s.reason]));
    expect(skipByReason.get(runningSessionWt)).toBe("running-session");
    expect(skipByReason.get(activeScheduleWt)).toBe("active-session");
    expect(skipByReason.get(keepSentinelWt)).toBe("keep-sentinel");
    expect(skipByReason.get(lockedWt)).toBe("locked");
    expect(skipByReason.get(mergeOpWt)).toBe("dirty");
    expect(skipByReason.get(physicalExternalWt)).toBe("not-managed");
    expect(
      skipByReason.get(symlinkSlot) ?? skipByReason.get(await realpath(symlinkTarget))
    ).toBe("not-managed");

    for (const preserved of [
      runningSessionWt,
      activeScheduleWt,
      keepSentinelWt,
      lockedWt,
      mergeOpWt,
      physicalExternalWt,
      symlinkTarget
    ]) {
      expect(existsSync(preserved)).toBe(true);
    }
  });

  it("blocks a substituted .git link after preview, during removal and on the next automatic sweep", { timeout: 40_000 }, async () => {
    const ws = await createTempWorkspace();
    const wt = await ws.addManagedWorktree(1, "joko/ephemeral/link-check");
    const pointer = join(wt, ".git");
    const saved = join(ws.root, "saved-pointer");
    const original = await readFile(pointer, "utf8");
    const commands: string[][] = [];
    const execGit: GitExecFn = async (cwd, args, options) => {
      if (cwd === wt || args[1] === "remove") commands.push([...args]);
      if (args[1] === "remove") throw new Error("Unexpected removal");
      return defaultExecGit(cwd, args, options);
    };
    const settings = { isManagedWorktreePath: ws.isManaged, execGit };
    const request = { ...settings, paths: [wt], allowUnpushed: true };
    const preview = await inspectRepoWorktreeCandidates(ws.repo, settings);
    expect(preview.candidates[0]).toMatchObject({ category: "safe", dirtyFilesKnown: true });
    const changed = await cleanupRepoIdleWorktrees(ws.repo, {
      ...request,
      estimateDiskBytes: async () => {
        await rename(pointer, saved);
        if (process.platform === "win32") await symlink(join(ws.repo, ".git"), pointer, "junction");
        else await symlink(saved, pointer, "file");
        return { bytes: 42, approximate: false };
      }
    });
    expect(changed.skipped).toEqual([{ path: wt, reason: "check-unavailable" }]);
    expect(commands.some(args => args[1] === "remove")).toBe(false);
    commands.length = 0;
    const estimateDiskBytes = vi.fn(async () => ({ bytes: 12, approximate: false }));
    const linked = await inspectRepoWorktreeCandidates(ws.repo, { ...settings, estimateDiskBytes });
    expect(linked.candidates[0]).toMatchObject({
      managed: true, category: "protected", protectedReason: "check-unavailable", dirtyFilesKnown: false, estimatedBytesKnown: false
    });
    expect(estimateDiskBytes).not.toHaveBeenCalled();
    const running = async () => ({ protectedReason: "running-session" as const });
    expect((await inspectRepoWorktreeCandidates(ws.repo, { ...settings, estimateDiskBytes, inspectLiveProtection: running })).candidates[0])
      .toMatchObject({ protectedReason: "running-session", estimatedBytesKnown: false });
    expect(estimateDiskBytes).not.toHaveBeenCalled();
    expect((await cleanupRepoIdleWorktrees(ws.repo, { ...request, inspectLiveProtection: running })).skipped)
      .toEqual([{ path: wt, reason: "running-session" }]);
    for (const mode of ["auto", "manual"] as const) {
      const result = await cleanupRepoIdleWorktrees(ws.repo, {
        ...request, mode, readPolicy: () => ({ ...DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY, enabled: true })
      });
      expect(result.skipped).toEqual([{ path: wt, reason: "check-unavailable" }]);
      expect(result.removedPaths).toEqual([]);
    }
    expect(await computeIdleDays(wt, { execGit })).toBe(0);
    expect(await readCleanupDirtyFiles(wt, { execGit })).toBeNull();
    await expect(resolveWorktreeGitDir(wt, execGit)).rejects.toMatchObject({ code: "PATH_UNSAFE" });
    expect((await listLinkedWorktreesWithDirtyProbe(ws.repo, settings))[0]).toMatchObject({ dirtyFiles: -1 });
    expect(commands).toEqual([]);
    expect(await readFile(saved, "utf8")).toBe(original);
    await unlink(pointer);
    // Without a .git file, Git could climb into an unrelated parent. Only
    // the original recycle owner may inspect and retire the residual.
    const orphan = await inspectRepoWorktreeCandidates(ws.repo, { ...settings, estimateDiskBytes });
    expect(orphan.candidates[0]).toMatchObject({ category: "protected", protectedReason: "check-unavailable" });
    for (const mode of ["auto", "manual"] as const) {
      const result = await cleanupRepoIdleWorktrees(ws.repo, {
        ...request, mode, readPolicy: () => ({ ...DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY, enabled: true })
      });
      expect(result.skipped).toEqual([{ path: wt, reason: "check-unavailable" }]);
    }
    await expect(resolveWorktreeGitDir(wt, execGit)).rejects.toMatchObject({ code: "PATH_UNSAFE" });
    expect(await readCleanupDirtyFiles(wt, { execGit })).toBeNull();
    expect(commands).toEqual([]);
    await rename(saved, pointer);
    expect((await cleanupRepoIdleWorktrees(ws.repo, { ...request, execGit: defaultExecGit })).removedPaths).toEqual([wt]);
  });

  it("refuses an unreadable .git link and rate-limits only safe diagnostics per owner, repository and errno", { timeout: 40_000 }, async () => {
    const ws = await createTempWorkspace();
    const wt = await ws.addManagedWorktree(1, "joko/ephemeral/unreadable");
    const wt2 = await ws.addManagedWorktree(2, "joko/ephemeral/unreadable-2");
    const links = new Set([join(wt, ".git"), join(wt2, ".git")]);
    const original = fs.lstat;
    let code: unknown = "EACCES";
    const blocked = vi.spyOn(fs, "lstat").mockImplementation(async (path, options) => {
      if (links.has(String(path))) throw Object.assign(new Error("private directory"), { code });
      return original(path, options);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const reportGitLinkError = createGitLinkWarningReporter();
      const settings = { isManagedWorktreePath: ws.isManaged, reportGitLinkError, skipDiskEstimate: true };
      await inspectRepoWorktreeCandidates(ws.repo, {
        ...settings, inspectLiveProtection: async () => ({ protectedReason: "running-session" })
      });
      expect(warn).not.toHaveBeenCalled();
      const preview = await inspectRepoWorktreeCandidates(ws.repo, settings);
      expect(preview.candidates.map(item => item.protectedReason)).toEqual(["check-unavailable", "check-unavailable"]);
      const result = await cleanupRepoIdleWorktrees(ws.repo, { ...settings, paths: [wt, wt2], allowUnpushed: true });
      expect(result.skipped.map(item => item.reason)).toEqual(["check-unavailable", "check-unavailable"]);
      expect(warn).toHaveBeenCalledTimes(1);
      for (code of ["EIO", "user-supplied path", 32, null]) await inspectRepoWorktreeCandidates(ws.repo, settings);
      code = "EACCES";
      await inspectRepoWorktreeCandidates(ws.repo, { ...settings, reportGitLinkError: createGitLinkWarningReporter() });
      reportGitLinkError(ws.root, "EACCES");
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 601_000);
      try { reportGitLinkError(ws.repo, "EACCES"); } finally { clock.mockRestore(); }
      expect(warn.mock.calls).toEqual(["EACCES", "EIO", "UNKNOWN", "EACCES", "EACCES", "EACCES"].map(value =>
        ["Managed worktree check failed. Cleanup refused.", { stage: "git-link-lstat", code: value }]));
    } finally {
      blocked.mockRestore();
      warn.mockRestore();
    }
  });

  it("guards aliased worktree registrations (62b4d49a46) and fails closed when live protection or git status throws", { timeout: 40_000 }, async () => {
    const ws = await createTempWorkspace();
    const wt = await ws.addManagedWorktree(1, "joko/ephemeral/aliased");
    const aliasPath = join(ws.root, "junction-alias-to-wt");
    await symlink(wt, aliasPath, process.platform === "win32" ? "junction" : "dir");

    // Simulate duplicate porcelain entries pointing to `wt` and `aliasPath` (resolving to same physical dir).
    const head = await runGitCmd(wt, ["rev-parse", "HEAD"]);
    const aliasedPorcelain = [
      `worktree ${ws.repo}\0HEAD ${head}\0branch refs/heads/main`,
      `worktree ${wt}\0HEAD ${head}\0branch refs/heads/joko/ephemeral/aliased`,
      `worktree ${aliasPath}\0HEAD ${head}\0detached`,
      ""
    ].join("\0\0");

    const aliasedExec: GitExecFn = async (cwd, args, opts) => {
      if (args[0] === "worktree" && args[1] === "list") {
        return { stdout: aliasedPorcelain, stderr: "" };
      }
      return defaultExecGit(cwd, args, opts);
    };

    const parsed = await listPorcelainWorktrees(ws.repo, { execGit: aliasedExec });
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.aliasedRegistration).toBe(true);

    const aliasedScan = await inspectRepoWorktreeCandidates(ws.repo, {
      isManagedWorktreePath: ws.isManaged,
      execGit: aliasedExec
    });
    expect(aliasedScan.candidates[0]).toMatchObject({
      path: wt,
      aliasedRegistration: true,
      category: "protected",
      protectedReason: "check-unavailable"
    });

    const aliasedClean = await cleanupRepoIdleWorktrees(ws.repo, {
      paths: [wt],
      isManagedWorktreePath: ws.isManaged,
      execGit: aliasedExec
    });
    expect(aliasedClean.removedPaths).toEqual([]);
    expect(aliasedClean.skipped[0]?.reason).toBe("aliased-registration");
    expect(existsSync(wt)).toBe(true);

    // Fail-closed when inspectLiveProtection throws
    const liveThrowScan = await inspectRepoWorktreeCandidates(ws.repo, {
      isManagedWorktreePath: ws.isManaged,
      inspectLiveProtection: async () => {
        throw new Error("DB closed");
      }
    });
    expect(liveThrowScan.candidates[0]).toMatchObject({
      category: "protected",
      protectedReason: "check-unavailable"
    });

    // Fail-closed when git status fails
    const statusFailExec: GitExecFn = async (cwd, args, opts) => {
      if (args[0] === "status") {
        throw new Error("corrupt index");
      }
      return defaultExecGit(cwd, args, opts);
    };
    expect(await readCleanupDirtyFiles(wt, { execGit: statusFailExec })).toBeNull();
    const statusFailScan = await inspectRepoWorktreeCandidates(ws.repo, {
      isManagedWorktreePath: ws.isManaged,
      execGit: statusFailExec
    });
    expect(statusFailScan.candidates[0]).toMatchObject({
      category: "protected",
      protectedReason: "check-unavailable",
      dirtyFilesKnown: false
    });

    // Enforce WORKTREE_DIRECT_CLEANUP_MAX_PATHS = 200
    const tooMany = Array.from({ length: WORKTREE_DIRECT_CLEANUP_MAX_PATHS + 1 }, (_, i) =>
      join(ws.repoStorageDir, makeSlotId(i + 1))
    );
    await expect(
      cleanupRepoIdleWorktrees(ws.repo, {
        paths: tooMany,
        isManagedWorktreePath: ws.isManaged
      })
    ).rejects.toThrow(/200/);
  });

  it("distinguishes assume-unchanged (h) and existing skip-worktree (S) edits from absent sparse-checkout (S + ENOENT) entries, and counts R/C status tokens once", { timeout: 50_000 }, async () => {
    // Verify rename/copy second NUL token skipping in countPorcelainStatusEntries
    expect(
      countPorcelainStatusEntries("R  renamed.ts\0original.ts\0 M app.ts\0").dirtyFiles
    ).toBe(2);

    const ws = await createTempWorkspace();
    const assumeUnchangedWt = await ws.addManagedWorktree(1, "joko/ephemeral/assume-h");
    const presentSkipWt = await ws.addManagedWorktree(2, "joko/ephemeral/skip-present");
    const absentSparseWt = await ws.addManagedWorktree(3, "joko/ephemeral/skip-absent");

    // 1. `h` assume-unchanged with local modification -> dirtyFiles = 1, preserved!
    await writeFile(join(assumeUnchangedWt, "app.ts"), "export const v = 999;\n", "utf8");
    await runGitCmd(assumeUnchangedWt, ["update-index", "--assume-unchanged", "app.ts"]);
    expect(await runGitCmd(assumeUnchangedWt, ["status", "--porcelain"])).toBe("");
    expect(await readCleanupDirtyFiles(assumeUnchangedWt)).toBe(1);

    // 2. `S` skip-worktree with file existing on disk -> dirtyFiles = 1, preserved!
    await writeFile(join(presentSkipWt, "app.ts"), "export const v = 888;\n", "utf8");
    await runGitCmd(presentSkipWt, ["update-index", "--skip-worktree", "app.ts"]);
    expect(await runGitCmd(presentSkipWt, ["status", "--porcelain"])).toBe("");
    expect(await readCleanupDirtyFiles(presentSkipWt)).toBe(1);

    // 3. `S` skip-worktree where file is absent on disk (normal sparse-checkout exclusion) -> dirtyFiles = 0, safe!
    await runGitCmd(absentSparseWt, ["update-index", "--skip-worktree", "app.ts"]);
    await unlink(join(absentSparseWt, "app.ts"));
    expect(await runGitCmd(absentSparseWt, ["status", "--porcelain"])).toBe("");
    expect(await readCleanupDirtyFiles(absentSparseWt)).toBe(0);

    const cleanup = await cleanupRepoIdleWorktrees(ws.repo, {
      paths: [assumeUnchangedWt, presentSkipWt, absentSparseWt],
      isManagedWorktreePath: ws.isManaged
    });
    expect(cleanup.removedPaths).toEqual([absentSparseWt]);
    expect(cleanup.skipped).toEqual([
      { path: assumeUnchangedWt, reason: "dirty" },
      { path: presentSkipWt, reason: "dirty" }
    ]);
    expect(existsSync(assumeUnchangedWt)).toBe(true);
    expect(existsSync(presentSkipWt)).toBe(true);
    expect(existsSync(absentSparseWt)).toBe(false);
  });

  it("computes idleDays from filesystem stat, commit timestamp, and HEAD reflog, failing closed to 0 when reflog is missing", { timeout: 50_000 }, async () => {
    const ws = await createTempWorkspace();
    const nowMs = Date.now();
    const twentyFiveDaysAgoSec = Math.floor((nowMs - 25 * 86_400_000) / 1000);
    const twentyFiveDaysAgoDate = new Date(twentyFiveDaysAgoSec * 1000);

    // Create a worktree whose commit, reflog, and directory/gitfile mtime are all 25 days old.
    const oldWt = await ws.addManagedWorktree(1, "joko/ephemeral/old-25d");
    await writeFile(join(oldWt, "note.txt"), "old work\n", "utf8");
    await runGitCmd(oldWt, ["add", "note.txt"]);
    await runGitCmd(
      oldWt,
      ["commit", "-m", "old commit"],
      {
        GIT_AUTHOR_DATE: `@${twentyFiveDaysAgoSec} +0000`,
        GIT_COMMITTER_DATE: `@${twentyFiveDaysAgoSec} +0000`
      }
    );
    // Merge into main so oldWt is clean & merged, and backdate oldWt's reflog + mtimes.
    await runGitCmd(ws.repo, ["merge", "--ff-only", "joko/ephemeral/old-25d"]);

    const oldWtGitDir = await runGitCmd(oldWt, ["rev-parse", "--path-format=absolute", "--git-dir"]);
    const headLogPath = join(oldWtGitDir, "logs", "HEAD");
    const rawLog = await readFile(headLogPath, "utf8");
    const backdatedLog = rawLog.replace(/\b\d{10}\s+[+-]\d{4}\t/gu, `${twentyFiveDaysAgoSec} +0000\t`);
    await writeFile(headLogPath, backdatedLog, "utf8");
    await utimes(join(oldWt, ".git"), twentyFiveDaysAgoDate, twentyFiveDaysAgoDate);
    await utimes(oldWt, twentyFiveDaysAgoDate, twentyFiveDaysAgoDate);

    expect(await computeIdleDays(oldWt, { now: nowMs })).toBe(25);

    // Stat pre-filter skips spawning git when directory mtime is recent (< minIdleDaysForGitCheck).
    const recentWt = await ws.addManagedWorktree(2, "joko/ephemeral/recent-stat");
    const spyExec = vi.fn(defaultExecGit);
    const prefilteredDays = await computeIdleDays(recentWt, {
      now: nowMs,
      minIdleDaysForGitCheck: 14,
      execGit: spyExec
    });
    expect(prefilteredDays).toBe(0);
    expect(spyExec).not.toHaveBeenCalled();

    // Recent reflog activity (e.g. git reset --hard to an old commit) yields 0 idleDays EVEN WHEN mtimes are backdated 25 days!
    const resetWt = await ws.addManagedWorktree(3, "joko/ephemeral/recent-reflog");
    await runGitCmd(resetWt, ["reset", "--hard", "HEAD"]);
    await utimes(join(resetWt, ".git"), twentyFiveDaysAgoDate, twentyFiveDaysAgoDate);
    await utimes(resetWt, twentyFiveDaysAgoDate, twentyFiveDaysAgoDate);
    expect(await computeIdleDays(resetWt, { now: nowMs })).toBe(0);

    // Missing reflog fails closed to 0 idleDays!
    const noReflogWt = await ws.addManagedWorktree(4, "joko/ephemeral/no-reflog");
    const noReflogGitDir = await runGitCmd(noReflogWt, ["rev-parse", "--path-format=absolute", "--git-dir"]);
    await rm(join(noReflogGitDir, "logs"), { recursive: true, force: true });
    await utimes(join(noReflogWt, ".git"), twentyFiveDaysAgoDate, twentyFiveDaysAgoDate);
    await utimes(noReflogWt, twentyFiveDaysAgoDate, twentyFiveDaysAgoDate);
    expect(await computeIdleDays(noReflogWt, { now: nowMs })).toBe(0);
  });

  it("removes a vanished slot without pruning an unrelated disconnected registration", { timeout: 35_000 }, async () => {
    const ws = await createTempWorkspace();
    const vanished = await ws.addManagedWorktree(1, "joko/ephemeral/vanished");
    const external = join(ws.root, "external");
    await runGitCmd(ws.repo, ["worktree", "add", "-b", "retained", external]);
    await writeFile(join(external, "local.txt"), "keep\n", "utf8");
    await rename(external, join(ws.root, "offline"));
    await rm(vanished, { recursive: true });
    const old = new Date("2000-01-01T00:00:00Z");
    await utimes(join(ws.repo, ".git", "worktrees", "external", "gitdir"), old, old);
    await runGitCmd(ws.repo, ["config", "gc.worktreePruneExpire", "now"]);
    const result = await cleanupRepoIdleWorktrees(ws.repo, {
      paths: [vanished], isManagedWorktreePath: ws.isManaged
    });
    expect(result.removedPaths).toEqual([vanished]);
    const registrations = await runGitCmd(ws.repo, ["worktree", "list", "--porcelain"]);
    expect(registrations).toContain("branch refs/heads/retained");
    expect(registrations).not.toContain("branch refs/heads/joko/ephemeral/vanished");
    expect(await readFile(join(ws.root, "offline", "local.txt"), "utf8")).toBe("keep\n");
  });

  it("captures refs/joko/worktree-recovery/direct-cleanup/<uuid> before allowUnpushed removal, aborts if snapshot fails, and deletes only merged joko/ephemeral/* branches via -d", { timeout: 60_000 }, async () => {
    const ws = await createTempWorkspace();

    // 1. Clean unpushed managed worktree (1 commit ahead of main)
    const unpushedWt = await ws.addManagedWorktree(1, "joko/ephemeral/unpushed-work");
    await writeFile(join(unpushedWt, "feature.ts"), "export const unpushed = true;\n", "utf8");
    await runGitCmd(unpushedWt, ["add", "feature.ts"]);
    await runGitCmd(unpushedWt, ["commit", "-m", "unpushed commit"]);
    const unpushedHead = await runGitCmd(unpushedWt, ["rev-parse", "HEAD"]);

    // 2. Managed worktree checked out on a user branch `feature/keep-branch` (merged into main)
    const userBranchWt = await ws.addManagedWorktree(2, "feature/keep-branch");

    // 3. Managed worktree on `joko/ephemeral/merged-ephemeral` (merged into main)
    const mergedEphemeralWt = await ws.addManagedWorktree(3, "joko/ephemeral/merged-ephemeral");

    // 4. The selected managed registration can be removed after its directory disappears.
    const vanishedWt = await ws.addManagedWorktree(4, "joko/ephemeral/vanished-dir");
    await rm(vanishedWt, { recursive: true, force: true });

    // Inspection shows unpushedWt as `caution` with unpushedCommits = 1
    const scan = await inspectRepoWorktreeCandidates(ws.repo, {
      isManagedWorktreePath: ws.isManaged
    });
    const unpushedCandidate = scan.candidates.find((c) => c.path === unpushedWt);
    expect(unpushedCandidate).toMatchObject({
      category: "caution",
      merged: false,
      unpushedCommits: 1,
      dirtyFiles: 0
    });

    const vanishedCandidate = scan.candidates.find((c) => c.path === vanishedWt);
    expect(vanishedCandidate).toMatchObject({
      category: "safe",
      pathExists: false
    });

    // Without allowUnpushed, unpushedWt is skipped while merged & vanished worktrees are cleaned;
    // only merged `joko/ephemeral/*` branches are deleted (`feature/keep-branch` is preserved!).
    const cleanSafeOnly = await cleanupRepoIdleWorktrees(ws.repo, {
      paths: [unpushedWt, userBranchWt, mergedEphemeralWt, vanishedWt],
      allowUnpushed: false,
      deleteMergedBranches: true,
      isManagedWorktreePath: ws.isManaged
    });
    expect(cleanSafeOnly.removedPaths).toEqual([userBranchWt, mergedEphemeralWt, vanishedWt]);
    expect(cleanSafeOnly.skipped).toEqual([{ path: unpushedWt, reason: "unpushed" }]);
    expect(cleanSafeOnly.deletedBranches).toEqual([
      "joko/ephemeral/merged-ephemeral",
      "joko/ephemeral/vanished-dir"
    ]);
    expect(cleanSafeOnly.recoverySnapshots).toEqual([]);
    expect(existsSync(unpushedWt)).toBe(true);

    const remainingBranches1 = (
      await runGitCmd(ws.repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
    ).split(/\r?\n/u);
    expect(remainingBranches1).toContain("feature/keep-branch");
    expect(remainingBranches1).not.toContain("joko/ephemeral/merged-ephemeral");

    // If snapshot creation fails when allowUnpushed: true, removal MUST abort!
    const failedSnapCleanup = await cleanupRepoIdleWorktrees(ws.repo, {
      paths: [unpushedWt],
      allowUnpushed: true,
      isManagedWorktreePath: ws.isManaged,
      captureRecoverySnapshot: async () => {
        throw new Error("disk full writing recovery snapshot");
      }
    });
    expect(failedSnapCleanup.removedPaths).toEqual([]);
    expect(failedSnapCleanup.skipped[0]).toMatchObject({
      path: unpushedWt,
      reason: "snapshot-failed"
    });
    expect(existsSync(unpushedWt)).toBe(true);

    // With real snapshot & allowUnpushed: true, creates refs/joko/worktree-recovery/direct-cleanup/<uuid> and removes worktree!
    const optInCleanup = await cleanupRepoIdleWorktrees(ws.repo, {
      paths: [unpushedWt],
      allowUnpushed: true,
      deleteMergedBranches: true,
      isManagedWorktreePath: ws.isManaged
    });
    expect(optInCleanup.removedPaths).toEqual([unpushedWt]);
    expect(existsSync(unpushedWt)).toBe(false);
    expect(optInCleanup.recoverySnapshots).toHaveLength(1);

    const snap = optInCleanup.recoverySnapshots[0]!;
    expect(snap.ref).toMatch(/^refs\/joko\/worktree-recovery\/direct-cleanup\/[0-9a-f-]{36}$/u);
    expect(snap.headCommit).toBe(unpushedHead);

    // Verify recovery ref exists in mainRepo, has parent == unpushedHead, and preserves feature.ts blob!
    const parentSha = await runGitCmd(ws.repo, ["rev-parse", `${snap.ref}^1`]);
    expect(parentSha).toBe(unpushedHead);
    const recoveredFile = await runGitCmd(ws.repo, ["show", `${snap.ref}:feature.ts`]);
    expect(recoveredFile).toBe("export const unpushed = true;");

    // Unmerged branch `joko/ephemeral/unpushed-work` was NOT deleted because `git branch -d` refuses unmerged branches!
    const remainingBranches2 = (
      await runGitCmd(ws.repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
    ).split(/\r?\n/u);
    expect(remainingBranches2).toContain("joko/ephemeral/unpushed-work");
  });

  it.each([
    { label: "disabling policy", nextPolicy: { enabled: false, idleDays: 7 as const }, expectedReason: "policy-disabled" },
    { label: "raising idleDays threshold", nextPolicy: { enabled: true, idleDays: 30 as const }, expectedReason: "not-idle" }
  ])("halts remaining items mid-batch in auto mode on $label", { timeout: 50_000 }, async ({ nextPolicy, expectedReason }) => {
    const ws = await createTempWorkspace();
    const nowMs = Date.now();
    const fifteenDaysAgoSec = Math.floor((nowMs - 15 * 86_400_000) / 1000);
    const fifteenDaysAgoDate = new Date(fifteenDaysAgoSec * 1000);

    const wt1 = await ws.addManagedWorktree(1, "joko/ephemeral/batch-1");
    const wt2 = await ws.addManagedWorktree(2, "joko/ephemeral/batch-2");

    for (const wt of [wt1, wt2]) {
      const gitDir = await runGitCmd(wt, ["rev-parse", "--path-format=absolute", "--git-dir"]);
      const headLog = join(gitDir, "logs", "HEAD");
      const text = await readFile(headLog, "utf8");
      await writeFile(
        headLog,
        text.replace(/\b\d{10}\s+[+-]\d{4}\t/gu, `${fifteenDaysAgoSec} +0000\t`),
        "utf8"
      );
      await utimes(join(wt, ".git"), fifteenDaysAgoDate, fifteenDaysAgoDate);
      await utimes(wt, fifteenDaysAgoDate, fifteenDaysAgoDate);
    }
    // Also backdate the initial commit in simulated git log or commit so `git log -1 --format=%ct` is 15d old
    const backdatedLogExec: GitExecFn = async (cwd, args, opts) => {
      if (args[0] === "log" && args[1] === "-1") {
        return { stdout: `${fifteenDaysAgoSec}\n`, stderr: "" };
      }
      return defaultExecGit(cwd, args, opts);
    };

    let policy: WorktreeAutoCleanupPolicy = {
      enabled: true,
      idleDays: 7,
      deleteMergedBranches: true,
      customized: true
    };

    const result = await cleanupRepoIdleWorktrees(ws.repo, {
      paths: [wt1, wt2],
      mode: "auto",
      now: () => nowMs,
      execGit: backdatedLogExec,
      isManagedWorktreePath: ws.isManaged,
      readPolicy: () => policy,
      onWorktreeRemoved: () => {
        policy = {
          ...policy,
          ...nextPolicy
        };
      }
    });

    expect(result.removedPaths).toEqual([wt1]);
    expect(result.skipped).toEqual([{ path: wt2, reason: expectedReason }]);
    expect(existsSync(wt1)).toBe(false);
    expect(existsSync(wt2)).toBe(true);
  });

  it("estimates disk bytes with 60s cache and supports explicit cache invalidation", { timeout: 30_000 }, async () => {
    const ws = await createTempWorkspace();
    const wt = await ws.addManagedWorktree(1, "joko/ephemeral/disk-est");
    const payloadPath = join(wt, "payload.bin");
    await writeFile(payloadPath, Buffer.alloc(16_384, 0x61));

    const first = await estimateDirectoryDiskBytes(wt);
    expect(first).not.toBeNull();
    expect(first!.bytes).toBeGreaterThanOrEqual(16_384);

    // Add 64 KiB more; cached value stays unchanged until invalidated.
    await writeFile(join(wt, "payload2.bin"), Buffer.alloc(65_536, 0x62));
    const cached = await estimateDirectoryDiskBytes(wt);
    expect(cached!.bytes).toBe(first!.bytes);

    invalidateWorktreeDiskEstimateCache(wt);
    const refreshed = await estimateDirectoryDiskBytes(wt);
    expect(refreshed!.bytes).toBeGreaterThan(first!.bytes);
  });
});

describe("workspace-clutter", () => {
  it("computes clutter tiers accurately and summarizes real repository clutter", { timeout: 40_000 }, async () => {
    expect(
      computeWorkspaceClutterTier({
        localBranches: 3,
        managedBranches: 2,
        idleWorktrees: 1,
        failedCleanup: 0
      })
    ).toBe("healthy");

    expect(
      computeWorkspaceClutterTier({
        localBranches: 8,
        managedBranches: 0,
        idleWorktrees: 0,
        failedCleanup: 0
      })
    ).toBe("suggest");
    expect(
      computeWorkspaceClutterTier({
        localBranches: 5,
        managedBranches: 5,
        idleWorktrees: 0,
        failedCleanup: 0
      })
    ).toBe("suggest");
    expect(
      computeWorkspaceClutterTier({
        localBranches: 2,
        managedBranches: 1,
        idleWorktrees: 2,
        failedCleanup: 0
      })
    ).toBe("suggest");

    expect(
      computeWorkspaceClutterTier({
        localBranches: 20,
        managedBranches: 0,
        idleWorktrees: 0,
        failedCleanup: 0
      })
    ).toBe("urgent");
    expect(
      computeWorkspaceClutterTier({
        localBranches: 12,
        managedBranches: 12,
        idleWorktrees: 0,
        failedCleanup: 0
      })
    ).toBe("urgent");
    expect(
      computeWorkspaceClutterTier({
        localBranches: 2,
        managedBranches: 2,
        idleWorktrees: 5,
        failedCleanup: 0
      })
    ).toBe("urgent");
    expect(
      computeWorkspaceClutterTier({
        localBranches: 1,
        managedBranches: 0,
        idleWorktrees: 0,
        failedCleanup: 1
      })
    ).toBe("urgent");

    const ws = await createTempWorkspace();
    const activeWt = await ws.addManagedWorktree(1, "joko/ephemeral/active-1");
    const idleWt1 = await ws.addManagedWorktree(2, "joko/ephemeral/idle-1");
    const idleWt2 = await ws.addManagedWorktree(3, "joko/ephemeral/idle-2");

    const summary = await readWorkspaceClutterSummary(ws.repo, {
      isManagedWorktreePath: ws.isManaged,
      activeWorktreePaths: [activeWt],
      failedCleanupPaths: []
    });

    expect(summary).toMatchObject({
      mainRepoRoot: ws.repo,
      localBranchCount: 4, // main + 3 joko/ephemeral/*
      managedBranchCount: 3,
      worktreeCount: 3,
      activeWorktreeCount: 1,
      idleWorktreeCount: 2,
      failedCleanupCount: 0,
      protectedWorktreePaths: [activeWt],
      tier: "suggest"
    });
    expect(idleWt1).toBeTruthy();
    expect(idleWt2).toBeTruthy();

    const urgentSummary = await readWorkspaceClutterSummary(ws.repo, {
      isManagedWorktreePath: ws.isManaged,
      activeWorktreePaths: [activeWt],
      failedCleanupPaths: [idleWt1]
    });
    expect(urgentSummary.failedCleanupCount).toBe(1);
    expect(urgentSummary.tier).toBe("urgent");
  });
});

describe("main-checkout inspection, linked worktrees probe, and branch switch / undo", () => {
  it("refreshes only the explicitly selected origin checkout, fast-forwards and keeps incoming commits across undo", { timeout: 60_000 }, async () => {
    const { repo, root } = await createTempWorkspace();
    const git = (...args: string[]) => runGitCmd(repo, args);
    const remote = join(root, "origin.git"), publisher = join(root, "publisher");
    await git("init", "--bare", remote);
    await git("remote", "add", "origin", remote);
    await git("branch", "topic");
    await git("push", "origin", "topic");
    await git("clone", "--branch", "topic", remote, publisher);
    await writeFile(join(publisher, "new.md"), "upstream\n");
    await git("-C", publisher, "add", "new.md");
    await git("-C", publisher, "-c", "user.name=Publisher", "-c", "user.email=publisher@example.test", "commit", "-m", "remote");
    await git("-C", publisher, "push", "origin", "topic");
    const start = await git("rev-parse", "HEAD");
    const updated = await git("-C", publisher, "rev-parse", "HEAD");
    const sourceRef = "refs/remotes/origin/topic";
    await git("update-ref", "refs/remotes/origin/other", start);
    await git("config", "fetch.prune", "true");
    await git("config", "--add", "remote.origin.fetch", "+refs/heads/topic:refs/remotes/local-mirror/topic");
    await git("update-ref", "refs/remotes/local-mirror/topic", start);
    const before = await reviewMainBranchCheckout(repo, sourceRef);
    expect(await git("rev-parse", sourceRef)).toBe(start);
    expect(await git("rev-parse", "topic")).toBe(start);
    const result = await applyMainBranchCheckout(repo, { action: { kind: "switch", sourceRef, strategy: "clean" },
      expectedRevision: before.revision, assertCurrent() {} });
    expect(result).toMatchObject({ ok: true, fetchedCommits: 1, review: { status: { branch: "topic", headCommit: updated } } });
    expect(await readFile(join(repo, "new.md"), "utf8")).toContain("upstream");
    expect(await applyMainBranchCheckout(repo, {
      action: { kind: "undo", previousBranch: "main", previousHead: start }, expectedRevision: result.review.revision, assertCurrent() {}
    })).toMatchObject({ ok: true, undoApplied: true });
    expect(await git("rev-parse", "topic")).toBe(updated);
    expect(await git("rev-parse", "refs/remotes/origin/other")).toBe(start);
    expect(await git("rev-parse", "refs/remotes/local-mirror/topic")).toBe(start);
    expect(await git("rev-parse", "HEAD")).toBe(start);
    expect(existsSync(join(repo, "new.md"))).toBe(false);
  });

  it("stashes overlapping drafts on the current origin checkout before advancing, keeping the exact recovery commit", { timeout: 60_000 }, async () => {
    const { repo, root } = await createTempWorkspace();
    const git = (...args: string[]) => runGitCmd(repo, args);
    const remote = join(root, "origin.git");
    await git("init", "--bare", remote);
    await git("remote", "add", "origin", remote);
    await git("push", "origin", "main");
    const start = await git("rev-parse", "HEAD");
    await git("switch", "-c", "upstream");
    await writeFile(join(repo, "remote.md"), "incoming\n");
    await git("add", "remote.md");
    await git("commit", "-m", "remote");
    await git("-C", remote, "fetch", "--no-tags", repo, "HEAD:refs/heads/main");
    expect(await git("rev-parse", "refs/remotes/origin/main")).toBe(start);
    const updated = await git("rev-parse", "HEAD");
    await git("switch", "main");
    await writeFile(join(repo, "remote.md"), "private draft\n");
    const sourceRef = "refs/remotes/origin/main";
    const apply = async (strategy: "carry" | "stash") => {
      const review = await reviewMainBranchCheckout(repo, sourceRef);
      return applyMainBranchCheckout(repo, { action: { kind: "switch", sourceRef, strategy },
        expectedRevision: review.revision, assertCurrent() {} });
    };
    expect(await apply("carry")).toMatchObject({ ok: false, conflictCode: "CHECKOUT_CONFLICT" });
    expect(await git("rev-parse", "HEAD")).toBe(start);
    expect(await readFile(join(repo, "remote.md"), "utf8")).toContain("private draft");
    const result = await apply("stash");
    expect(result).toMatchObject({ ok: true, stashCommit: expect.any(String), review: { status: { branch: "main", headCommit: updated } } });
    expect(await readFile(join(repo, "remote.md"), "utf8")).toContain("incoming");
    expect(await git("show", result.stashCommit + "^3:remote.md")).toBe("private draft");
    expect(result.review.stashes).toContainEqual(expect.objectContaining({ commit: result.stashCommit, branch: "main" }));
  });

  it("distinguishes an ahead origin checkout from divergence and rejects a different fetch address", { timeout: 60_000 }, async () => {
    const { repo, root } = await createTempWorkspace();
    const git = (...args: string[]) => runGitCmd(repo, args);
    const remote = join(root, "origin.git");
    await git("init", "--bare", remote);
    await git("remote", "add", "origin", remote);
    await git("branch", "topic");
    await git("push", "origin", "topic");
    const sourceRef = "refs/remotes/origin/topic";
    const local = await git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "local");
    await git("update-ref", "refs/heads/topic", local);
    const first = await reviewMainBranchCheckout(repo, sourceRef);
    expect(first.blocked).toBeUndefined();
    await git("remote", "set-url", "origin", join(root, "other.git"));
    const apply = (revision: string) => applyMainBranchCheckout(repo, {
      action: { kind: "switch", sourceRef, strategy: "clean" }, expectedRevision: revision, assertCurrent() {}
    });
    expect(await apply(first.revision)).toMatchObject({ ok: false, conflictCode: "CHANGED" });
    await git("remote", "set-url", "origin", remote);
    const fresh = await reviewMainBranchCheckout(repo, sourceRef);
    const incoming = await git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "incoming");
    // A push to a URL matching origin can also update our local tracking ref.
    // Publish from the bare side so the checkout still sees the reviewed tip.
    await git("-C", remote, "fetch", "--no-tags", repo, incoming + ":refs/heads/topic");
    expect(await git("rev-parse", sourceRef)).toBe(first.status.headCommit);
    expect(await apply(fresh.revision)).toMatchObject({ ok: false, conflictCode: "DIVERGED" });
    expect(await git("branch", "--show-current")).toBe("main");
    expect(await git("rev-parse", "topic")).toBe(local);
    expect(await git("rev-parse", sourceRef)).toBe(incoming);
    // A cached divergence must not make a resolved upstream unreachable.
    const resolved = await git("commit-tree", "HEAD^{tree}", "-p", incoming, "-p", local, "-m", "resolved");
    await git("-C", remote, "fetch", "--no-tags", repo, resolved + ":refs/heads/topic");
    const retry = await reviewMainBranchCheckout(repo, sourceRef);
    expect(retry.blocked).toBeUndefined();
    expect(await git("rev-parse", sourceRef)).toBe(incoming);
    expect(await apply(retry.revision)).toMatchObject({ ok: true, review: { status: { branch: "topic", headCommit: resolved } } });
    expect(await git("rev-parse", "topic")).toBe(resolved);
  });

  it("keeps a reviewed checkout read-only with filters and refuses undo after an external branch change", { timeout: 60_000 }, async () => {
    const { repo, root } = await createTempWorkspace();
    const git = (...args: string[]) => runGitCmd(repo, args);
    await git("branch", "topic");
    const file = join(repo, "app.ts"), marker = join(root, "filter-ran");
    const program = join(root, "filter.cjs");
    await writeFile(program, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "executed");`);
    const command = "node '" + program.replaceAll("\\", "/").replaceAll("'", "'\"'\"'") + "'";
    await writeFile(join(repo, ".gitattributes"), "*.ts filter=project\n");
    await git("config", "filter.project.clean", command);
    await git("config", "filter.project.required", "true");
    await git("config", "core.fsmonitor", command);
    await writeFile(file, "private\n");
    const sourceRef = "refs/heads/topic";
    expect((await reviewMainBranchCheckout(repo, sourceRef)).files.map(row => row.path)).toContain("app.ts");
    expect(existsSync(marker)).toBe(false);
    await git("config", "--unset", "core.fsmonitor");
    await git("config", "--unset", "filter.project.clean");
    await git("config", "--unset", "filter.project.required");
    const start = await reviewMainBranchCheckout(repo, sourceRef);
    const result = await applyMainBranchCheckout(repo, { action: { kind: "switch", sourceRef, strategy: "carry" },
      expectedRevision: start.revision, assertCurrent() {} });
    expect(result.ok).toBe(true);
    const undo = { kind: "undo" as const, previousBranch: "main", previousHead: start.status.headCommit };
    await git("switch", "-c", "external");
    await git("switch", "topic");
    expect(await applyMainBranchCheckout(repo, { action: undo, expectedRevision: result.review.revision, assertCurrent() {} }))
      .toMatchObject({ ok: false, conflictCode: "CHANGED" });
    expect(await git("branch", "--show-current")).toBe("topic");
    expect(await readFile(file, "utf8")).toBe("private\n");
  });

  it("binds reviewed checkout to the original edits, index, destination and repository", { timeout: 60_000 }, async () => {
    const { repo } = await createTempWorkspace();
    const git = (...args: string[]) => runGitCmd(repo, args);
    await git("branch", "topic");
    const ref = "refs/heads/topic";
    const file = join(repo, "app.ts");
    await writeFile(file, "staged\n");
    await git("add", "app.ts");
    await writeFile(file, "draft1\n");
    const review = () => reviewMainBranchCheckout(repo, ref);
    const before = await review();
    expect(before.files).toMatchObject([{ path: "app.ts", status: "MM", added: 1, removed: 1 }]);
    expect(before.carryAllowed).toBe(true);
    await writeFile(file, "draft2\n");
    const apply = (revision: string) => applyMainBranchCheckout(repo, {
      action: { kind: "switch", sourceRef: ref, strategy: "stash" }, expectedRevision: revision, assertCurrent() {}
    });
    expect(await apply(before.revision)).toMatchObject({ ok: false, conflictCode: "CHANGED" });
    const updated = await review();
    await git("add", "app.ts");
    expect(await apply(updated.revision)).toMatchObject({ ok: false, conflictCode: "CHANGED" });
    const current = await review();
    const replacement = await git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "move branch");
    await git("update-ref", ref, replacement);
    expect(await apply(current.revision)).toMatchObject({ ok: false, conflictCode: "CHANGED" });
    expect(await git("branch", "--show-current")).toBe("main");
    expect(await git("stash", "list")).toBe("");
    expect(await readFile(file, "utf8")).toBe("draft2\n");
  });

  it("reviews occupied, overlapping and ignored paths before carrying or stashing", { timeout: 60_000 }, async () => {
    const { repo, addManagedWorktree } = await createTempWorkspace();
    const git = (...args: string[]) => runGitCmd(repo, args);
    await addManagedWorktree(1, "occupied");
    expect((await reviewMainBranchCheckout(repo, "refs/heads/occupied")).blocked).toBe("OCCUPIED");
    await git("switch", "-c", "topic");
    await writeFile(join(repo, "app.ts"), "other\n");
    await writeFile(join(repo, "ignored.log"), "tracked\n");
    await git("add", "-f", "app.ts", "ignored.log");
    await git("commit", "-m", "incoming");
    await git("switch", "main");
    await writeFile(join(repo, ".git", "info", "exclude"), "ignored.log\n");
    await writeFile(join(repo, "app.ts"), "local\n");
    const sourceRef = "refs/heads/topic";
    const review = await reviewMainBranchCheckout(repo, sourceRef);
    expect(review.carryAllowed).toBe(false);
    expect(await applyMainBranchCheckout(repo, { action: { kind: "switch", sourceRef, strategy: "carry" },
      expectedRevision: review.revision, assertCurrent() {} })).toMatchObject({ ok: false, conflictCode: "CHECKOUT_CONFLICT" });
    await writeFile(join(repo, "ignored.log"), "private\n");
    const blocked = await reviewMainBranchCheckout(repo, sourceRef);
    expect(blocked).toMatchObject({ blocked: "IGNORED_COLLISION", ignoredCollisions: ["ignored.log"] });
    expect(await applyMainBranchCheckout(repo, { action: { kind: "switch", sourceRef, strategy: "stash" },
      expectedRevision: blocked.revision, assertCurrent() {} })).toMatchObject({ ok: false, conflictCode: "IGNORED_COLLISION" });
    expect(await readFile(join(repo, "ignored.log"), "utf8")).toBe("private\n");
    expect(await git("stash", "list")).toBe("");
  });

  it.each(["undo", "restore"] as const)("preserves draft bytes and the index under core.autocrlf on %s", { timeout: 60_000 }, async action => {
    const { repo } = await createTempWorkspace();
    const git = (...args: string[]) => runGitCmd(repo, args);
    await git("config", "core.autocrlf", "true");
    await git("branch", "topic");
    const head = await git("rev-parse", "HEAD");
    await writeFile(join(repo, "app.ts"), "index\r\n");
    await git("add", "app.ts");
    const index = await git("rev-parse", ":app.ts");
    const drafts = new Map([
      ["draft.txt", "preserve this Desktop draft\n"],
      ["windows.txt", "unedited Windows file\r\n"],
      ["mixed.txt", "first\nsecond\r\nlast"],
      ["app.ts", "unsaved\r\nother\n"]
    ]);
    for (const [file, text] of drafts) await writeFile(join(repo, file), text);
    const sourceRef = "refs/heads/topic";
    const review = await reviewMainBranchCheckout(repo, sourceRef);
    const result = await applyMainBranchCheckout(repo, { action: { kind: "switch", sourceRef, strategy: "stash" },
      expectedRevision: review.revision, assertCurrent() {} });
    expect(result).toMatchObject({ ok: true, previousBranch: "main", review: { status: { branch: "topic", dirtyFiles: 0 } } });
    const stashCommit = result.stashCommit!;
    if (action === "restore") await git("switch", "main");
    const current = await reviewMainBranchCheckout(repo, "");
    const restored = await applyMainBranchCheckout(repo, {
      action: action === "restore" ? { kind: action, stashCommit } : { kind: action, previousBranch: "main", previousHead: head, stashCommit },
      expectedRevision: current.revision, assertCurrent() {}
    });
    expect(restored).toMatchObject({ ok: true, review: { status: { branch: "main" } } });
    for (const [file, text] of drafts) expect(await readFile(join(repo, file)), file).toEqual(Buffer.from(text));
    expect(await git("rev-parse", ":app.ts")).toBe(index);
    expect(await git("config", "core.autocrlf")).toBe("true");
    expect(await git("stash", "list")).toBe("");
  });

  it("restores only a reviewed Joko stash on its own branch and leaves unrelated stashes intact", { timeout: 60_000 }, async () => {
    const { repo } = await createTempWorkspace();
    const git = (...args: string[]) => runGitCmd(repo, args);
    await git("branch", "topic");
    await writeFile(join(repo, "app.ts"), "user\n");
    await git("stash", "push", "-m", "manual");
    const other = await git("rev-parse", "refs/stash");
    await writeFile(join(repo, "app.ts"), "index\n");
    await git("add", "app.ts");
    await writeFile(join(repo, "app.ts"), "working\n");
    await writeFile(join(repo, "draft.txt"), "untracked\n");
    const sourceRef = "refs/heads/topic";
    const review = await reviewMainBranchCheckout(repo, sourceRef);
    const result = await applyMainBranchCheckout(repo, { action: { kind: "switch", sourceRef, strategy: "stash" },
      expectedRevision: review.revision, assertCurrent() {} });
    expect(result).toMatchObject({ ok: true, previousBranch: "main", review: { status: { branch: "topic" } } });
    const restore = (stashCommit: string, expectedRevision: string) => applyMainBranchCheckout(repo, {
      action: { kind: "restore", stashCommit }, expectedRevision, assertCurrent() {}
    });
    expect((await restore(result.stashCommit!, result.review.revision)).ok).toBe(false);
    await git("switch", "main");
    const fresh = await reviewMainBranchCheckout(repo, "");
    expect(fresh.stashes).toEqual([{ commit: result.stashCommit, branch: "main" }]);
    expect((await restore(other, fresh.revision)).ok).toBe(false);
    expect((await restore(result.stashCommit!, fresh.revision)).ok).toBe(true);
    expect(await git("show", ":app.ts")).toBe("index");
    expect(await readFile(join(repo, "app.ts"), "utf8")).toBe("working\n");
    expect(await readFile(join(repo, "draft.txt"), "utf8")).toBe("untracked\n");
    expect(await git("rev-parse", "refs/stash")).toBe(other);
  });

  it("inspects main checkout, caps linked worktree dirty probes at 12, and supports clean, carry, remote-tracking, and stash+undo checkouts", { timeout: 60_000 }, async () => {
    const ws = await createTempWorkspace();

    // Set up a bare origin remote with a remote-only branch `remote-feature`
    const originBare = join(ws.root, "origin.git");
    await runGitCmd(ws.root, ["init", "--bare", originBare]);
    await runGitCmd(ws.repo, ["remote", "add", "origin", originBare]);
    await runGitCmd(ws.repo, ["push", "-u", "origin", "main"]);

    // Create local branch `feature/conflict` modifying `app.ts`
    await runGitCmd(ws.repo, ["checkout", "-b", "feature/conflict"]);
    await writeFile(join(ws.repo, "app.ts"), "export const v = 2;\n", "utf8");
    await runGitCmd(ws.repo, ["add", "app.ts"]);
    await runGitCmd(ws.repo, ["commit", "-m", "update app.ts on feature/conflict"]);

    // Create remote-only branch `remote-only` pushed to origin, then delete local ref
    await runGitCmd(ws.repo, ["checkout", "-b", "remote-only", "main"]);
    await writeFile(join(ws.repo, "remote.txt"), "from origin\n", "utf8");
    await runGitCmd(ws.repo, ["add", "remote.txt"]);
    await runGitCmd(ws.repo, ["commit", "-m", "remote-only commit"]);
    await runGitCmd(ws.repo, ["push", "origin", "remote-only"]);
    await runGitCmd(ws.repo, ["checkout", "main"]);
    await runGitCmd(ws.repo, ["branch", "-D", "remote-only"]);
    await runGitCmd(ws.repo, ["fetch", "origin"]);

    // Create local branch `feature/clean` at `main`
    await runGitCmd(ws.repo, ["branch", "feature/clean", "main"]);

    // Add 3 linked worktrees (1 dirty, 2 clean) and test probe cap = 2
    const linked1 = await ws.addManagedWorktree(1, "joko/ephemeral/linked-1");
    const linked2 = await ws.addManagedWorktree(2, "joko/ephemeral/linked-2");
    const linked3 = await ws.addManagedWorktree(3, "joko/ephemeral/linked-3");
    await writeFile(join(linked1, "dirty.txt"), "uncommitted\n", "utf8");

    const linkedList = await listLinkedWorktreesWithDirtyProbe(ws.repo, {
      isManagedWorktreePath: ws.isManaged,
      maxDirtyProbes: 2
    });
    expect(linkedList).toHaveLength(3);
    expect(linkedList[0]).toMatchObject({
      worktreeKey: computeLinkedWorktreeKey(ws.repo, linked1),
      path: linked1,
      branch: "joko/ephemeral/linked-1",
      managed: true,
      dirtyFiles: 1
    });
    expect(linkedList[1]?.dirtyFiles).toBe(0);
    expect(linkedList[2]?.dirtyFiles).toBe(-1); // unprobed beyond maxDirtyProbes
    expect(linked2).toBeTruthy();
    expect(linked3).toBeTruthy();

    // 1. Inspect clean main checkout
    const initialStatus = await inspectMainCheckout(ws.repo);
    expect(initialStatus).toMatchObject({
      branch: "main",
      dirtyFiles: 0,
      conflicts: 0,
      gitOperation: "",
      busy: false
    });

    // 2. BUSY and GIT_OPERATION guards block checkout
    const busyAttempt = await checkoutMainBranch(ws.repo, {
      branch: "feature/clean",
      strategy: "clean",
      isBusy: () => true
    });
    expect(busyAttempt).toMatchObject({
      ok: false,
      conflictCode: "BUSY"
    });

    const mergeMarker = join(ws.repo, ".git", "MERGE_HEAD");
    await writeFile(mergeMarker, `${initialStatus.headCommit}\n`, "utf8");
    const opAttempt = await checkoutMainBranch(ws.repo, {
      branch: "feature/clean",
      strategy: "clean"
    });
    expect(opAttempt).toMatchObject({
      ok: false,
      conflictCode: "GIT_OPERATION",
      status: { gitOperation: "merge" }
    });
    await unlink(mergeMarker);

    // 3. Occupied branch in linked worktree returns CHECKOUT_CONFLICT
    const occupiedAttempt = await checkoutMainBranch(ws.repo, {
      branch: "joko/ephemeral/linked-1",
      strategy: "clean"
    });
    expect(occupiedAttempt).toMatchObject({
      ok: false,
      conflictCode: "CHECKOUT_CONFLICT"
    });

    // 4. Clean checkout to remote-only branch creates local tracking branch!
    const remoteCheckout = await checkoutMainBranch(ws.repo, {
      branch: "refs/remotes/origin/remote-only",
      strategy: "clean"
    });
    expect(remoteCheckout).toMatchObject({
      ok: true,
      previousBranch: "main",
      status: { branch: "remote-only", dirtyFiles: 0 }
    });
    expect(await runGitCmd(ws.repo, ["config", "--get", "branch.remote-only.remote"])).toBe("origin");

    // Switch back to main cleanly
    const backToMain = await checkoutMainBranch(ws.repo, {
      branch: "main",
      strategy: "clean"
    });
    expect(backToMain.ok).toBe(true);

    // 5. Dirty working tree:
    //    - `clean` strategy returns `DIRTY_TREE` without touching files
    //    - `carry` to non-conflicting `feature/clean` succeeds and preserves edits
    //    - `carry` to conflicting `feature/conflict` returns `CHECKOUT_CONFLICT` without clobbering edits!
    await writeFile(join(ws.repo, "app.ts"), "export const v = 'local-draft';\n", "utf8");
    await writeFile(join(ws.repo, "notes.untracked.txt"), "scratch notes\n", "utf8");

    const dirtyCleanAttempt = await checkoutMainBranch(ws.repo, {
      branch: "feature/clean",
      strategy: "clean"
    });
    expect(dirtyCleanAttempt).toMatchObject({
      ok: false,
      conflictCode: "DIRTY_TREE",
      status: { branch: "main", dirtyFiles: 2 }
    });

    const carryOk = await checkoutMainBranch(ws.repo, {
      branch: "feature/clean",
      strategy: "carry"
    });
    expect(carryOk).toMatchObject({
      ok: true,
      previousBranch: "main",
      status: { branch: "feature/clean", dirtyFiles: 2 }
    });

    const carryConflict = await checkoutMainBranch(ws.repo, {
      branch: "feature/conflict",
      strategy: "carry"
    });
    expect(carryConflict).toMatchObject({
      ok: false,
      conflictCode: "CHECKOUT_CONFLICT",
      status: { branch: "feature/clean", dirtyFiles: 2 }
    });
    expect(await readFile(join(ws.repo, "app.ts"), "utf8")).toBe("export const v = 'local-draft';\n");

    // 6. `stash` strategy stashes staged + unstaged + untracked changes, switches to `feature/conflict`,
    //    and `undoMainBranchCheckout` switches back and restores exact staged + unstaged + untracked state!
    await writeFile(join(ws.repo, "README.md"), "# Staged edit\n", "utf8");
    await runGitCmd(ws.repo, ["add", "README.md"]);

    const stashSwitch = await checkoutMainBranch(ws.repo, {
      branch: "feature/conflict",
      strategy: "stash"
    });
    expect(stashSwitch.ok).toBe(true);
    expect(stashSwitch.previousBranch).toBe("feature/clean");
    expect(stashSwitch.stashCommit).toMatch(/^[a-f0-9]{40,64}$/u);
    expect(stashSwitch.status).toMatchObject({
      branch: "feature/conflict",
      dirtyFiles: 0
    });
    expect(await readFile(join(ws.repo, "app.ts"), "utf8")).toBe("export const v = 2;\n");
    expect(existsSync(join(ws.repo, "notes.untracked.txt"))).toBe(false);

    // If current branch becomes dirty before undo, undo refuses with DIRTY_TREE
    await writeFile(join(ws.repo, "temp-dirty.txt"), "dirty\n", "utf8");
    const dirtyUndo = await undoMainBranchCheckout(ws.repo, {
      previousBranch: stashSwitch.previousBranch!,
      stashCommit: stashSwitch.stashCommit
    });
    expect(dirtyUndo).toMatchObject({
      ok: false,
      conflictCode: "DIRTY_TREE"
    });
    await unlink(join(ws.repo, "temp-dirty.txt"));

    // Clean undo restores branch, staged README.md, unstaged app.ts, untracked notes.untracked.txt, and drops top stash!
    const undoOk = await undoMainBranchCheckout(ws.repo, {
      previousBranch: stashSwitch.previousBranch!,
      stashCommit: stashSwitch.stashCommit
    });
    expect(undoOk).toMatchObject({
      ok: true,
      status: { branch: "feature/clean", dirtyFiles: 3 }
    });
    expect(await readFile(join(ws.repo, "README.md"), "utf8")).toBe("# Staged edit\n");
    expect(await readFile(join(ws.repo, "app.ts"), "utf8")).toBe("export const v = 'local-draft';\n");
    expect(await readFile(join(ws.repo, "notes.untracked.txt"), "utf8")).toBe("scratch notes\n");
    expect(await runGitCmd(ws.repo, ["diff", "--cached", "--name-only"])).toBe("README.md");
    expect(await runGitCmd(ws.repo, ["stash", "list"])).toBe("");
  });
});
