import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { readOriginDefaultBranch, readWorktreeBranchStatus, syncWorktreeBranch, tryFastForwardDefaultBranchAfterMerge } from "./branch-sync.js";
import * as gitRunner from "./git.js";
import { WorktreeOperationControl } from "./operation.js";

const execute = promisify(execFile), roots: string[] = [];
const git = async (cwd: string, ...args: string[]) => (await execute("git", args, { cwd, windowsHide: true,
  env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" } })).stdout.trim();
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-branch-sync-")));
  roots.push(root);
  const remote = join(root, "remote.git"), seed = join(root, "seed"), local = join(root, "local"), checkout = join(root, "linked");
  await git(root, "init", "--bare", remote); await git(root, "clone", remote, seed);
  await git(seed, "config", "user.email", "branch@example.test"); await git(seed, "config", "user.name", "Branch test");
  await git(seed, "checkout", "-b", "main"); await writeFile(join(seed, "tracked.txt"), "initial\n");
  await writeFile(join(seed, "other.txt"), "keep\n"); await git(seed, "add", "."); await git(seed, "commit", "-m", "initial");
  await git(seed, "push", "-u", "origin", "main"); await git(root, "clone", "--branch", "main", remote, local);
  await git(local, "config", "user.email", "branch@example.test"); await git(local, "config", "user.name", "Branch test");
  const original = await git(local, "rev-parse", "HEAD");
  const advance = async (name = "tracked.txt", content = "advanced\n") => {
    await writeFile(join(seed, name), content); await git(seed, "add", "."); await git(seed, "commit", "-m", "advance " + name);
    await git(seed, "push", "origin", "main"); return git(seed, "rev-parse", "HEAD");
  };
  const sync = async (ref = "refs/heads/main", assertCurrent = () => {}, rebase = false) => {
    const status = await readWorktreeBranchStatus(local, ref);
    return syncWorktreeBranch({ cwd: local, sourceRef: ref, expectedRevision: status.revision, assertCurrent, rebase });
  };
  return { root, remote, seed, local, checkout, original, advance, sync };
}

it("reads without fetching, then fast-forwards a checked-out branch and preserves unrelated dirty files", { timeout: 40_000 }, async () => {
  const f = await fixture(), next = await f.advance();
  await git(f.local, "tag", "main", f.original);
  await writeFile(join(f.local, "other.txt"), "local edits\n");
  const status = await readWorktreeBranchStatus(f.local, "refs/heads/main");
  expect(status).toMatchObject({ ahead: 0, behind: 0, dirtyFiles: 1, remote: "origin", remoteBranch: "main" });
  expect(await git(f.local, "rev-parse", "origin/main")).toBe(f.original);
  expect(await f.sync()).toMatchObject({ updated: 1, status: { ahead: 0, behind: 0, dirtyFiles: 1 } });
  expect(await git(f.local, "rev-parse", "HEAD")).toBe(next);
  expect(await git(f.local, "rev-parse", "refs/tags/main")).toBe(f.original);
  expect(await readFile(join(f.local, "other.txt"), "utf8")).toBe("local edits\n");
  expect(await readFile(join(f.local, "tracked.txt"), "utf8")).toMatch(/^advanced\r?\n$/u);
});
it("returns a definite busy outcome for another branch before launching its fetch", { timeout: 40_000 }, async () => {
  const f = await fixture(), next = await f.advance();
  await git(f.seed, "push", "origin", "main:refs/heads/other");
  await git(f.local, "update-ref", "refs/remotes/origin/other", f.original);
  await git(f.local, "branch", "--track", "other", "origin/other");
  let entered!: () => void, release!: () => void;
  const fetching = new Promise<void>(resolve => { entered = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const nativeRun = gitRunner.runGit;
  const observed = vi.spyOn(gitRunner, "runGit").mockImplementation(async (...args) => {
    if (args[0].includes("+refs/heads/main:refs/remotes/origin/main")) { entered(); await hold; }
    return nativeRun(...args);
  });
  const first = f.sync();
  try {
    await Promise.race([fetching, first.then(() => { throw new Error("Original update settled before reaching the fetch gate."); })]);
    expect(await f.sync("refs/heads/other")).toMatchObject({ status: { branch: "other" }, updated: 0, errorCode: "busy" });
    expect(observed.mock.calls.some(([argv]) => argv.includes("+refs/heads/other:refs/remotes/origin/other"))).toBe(false);
    expect(await git(f.local, "rev-parse", "refs/remotes/origin/other")).toBe(f.original);
  } finally {
    release();
    try { await first; } finally { observed.mockRestore(); }
  }
  expect(await f.sync("refs/heads/other")).toMatchObject({ updated: 1 });
  expect((await git(f.local, "rev-parse", "refs/heads/main", "refs/heads/other")).split(/\r?\n/u)).toEqual([next, next]);
});
it("updates an unchecked local branch and a remote-only ref without switching the current checkout", { timeout: 40_000 }, async () => {
  const f = await fixture(); await git(f.local, "checkout", "-b", "work");
  const first = await f.advance(); expect((await f.sync()).updated).toBe(1);
  expect(await git(f.local, "rev-parse", "main")).toBe(first); expect(await git(f.local, "rev-parse", "HEAD")).toBe(f.original);
  const second = await f.advance("tracked.txt", "second\n");
  expect(await f.sync("refs/remotes/origin/main")).toMatchObject({ updated: 1, status: { remoteOnly: true } });
  expect(await git(f.local, "rev-parse", "origin/main")).toBe(second); expect(await git(f.local, "rev-parse", "main")).toBe(first);
});
it("uses the configured upstream and refuses divergence, overlap and changed observations", { timeout: 40_000 }, async () => {
  const f = await fixture(), status = await readWorktreeBranchStatus(f.local, "refs/heads/main");
  await git(f.local, "remote", "rename", "origin", "upstream");
  expect(await syncWorktreeBranch({ cwd: f.local, sourceRef: "refs/heads/main", expectedRevision: status.revision, assertCurrent() {} }))
    .toMatchObject({ updated: 0, status: { blocked: "changed" } });
  expect((await readWorktreeBranchStatus(f.local, "refs/heads/main")).remote).toBe("upstream");
  const remote = await f.advance(); await writeFile(join(f.local, "tracked.txt"), "owner edits\n");
  expect(await f.sync()).toMatchObject({ updated: 0, status: { blocked: "conflict" } });
  expect(await git(f.local, "rev-parse", "HEAD")).toBe(f.original); expect(await git(f.local, "rev-parse", "upstream/main")).toBe(remote);
  expect(await readFile(join(f.local, "tracked.txt"), "utf8")).toBe("owner edits\n");
  await git(f.local, "add", "tracked.txt"); await git(f.local, "commit", "-m", "owner edit");
  const own = await git(f.local, "rev-parse", "HEAD");
  expect(await f.sync()).toMatchObject({ updated: 0, status: { blocked: "diverged", ahead: 1, behind: 1,
    canRebase: false, conflictFiles: ["tracked.txt"] } });
  expect(await f.sync(undefined, undefined, true)).toMatchObject({ updated: 0 });
  expect(await git(f.local, "rev-parse", "HEAD")).toBe(own);
});
it("rebases only a confirmed clean checkout onto the exact observed upstream", { timeout: 60_000 }, async () => {
  const f = await fixture();
  await writeFile(join(f.local, "other.txt"), "local commit\n");
  await git(f.local, "add", "other.txt"); await git(f.local, "commit", "-m", "preserve this commit");
  const own = await git(f.local, "rev-parse", "HEAD");
  await git(f.local, "branch", "keep", own);
  await f.advance(); await git(f.local, "fetch", "origin");
  expect(await f.sync()).toMatchObject({ updated: 0, status: { blocked: "diverged", canRebase: true } });
  const next = await f.advance("upstream.txt", "another\n");
  expect(await f.sync(undefined, undefined, true)).toMatchObject({ updated: 0, status: { blocked: "changed" } });
  expect(await git(f.local, "rev-parse", "HEAD")).toBe(own);
  await git(f.local, "config", "rebase.updateRefs", "true");
  expect(await f.sync(undefined, undefined, true)).toMatchObject({ updated: 2, status: { ahead: 1, behind: 0, dirtyFiles: 0 } });
  expect(await git(f.local, "rev-parse", "HEAD^")).toBe(next);
  expect(await git(f.local, "rev-parse", "keep")).toBe(own);
  const { stdout: expectedCheckout } = await execute("git", ["cat-file", "--filters", "keep:other.txt"], { cwd: f.local, windowsHide: true });
  expect(await readFile(join(f.local, "other.txt"), "utf8")).toBe(expectedCheckout);
});

it("protects ignored data, in-progress operations and intermediate replay conflicts", { timeout: 60_000 }, async () => {
  const f = await fixture();
  await writeFile(join(f.local, "tracked.txt"), "intermediate local edit\n");
  await git(f.local, "commit", "-am", "intermediate");
  await writeFile(join(f.local, "tracked.txt"), "initial\n");
  await writeFile(join(f.local, ".gitignore"), "protected.txt\n");
  await git(f.local, "add", "."); await git(f.local, "commit", "-m", "restore base content");
  const own = await git(f.local, "rev-parse", "HEAD");
  await f.advance(); await f.advance("protected.txt", "incoming\n"); await git(f.local, "fetch", "origin");
  await writeFile(join(f.local, "protected.txt"), "preserve\n");
  expect(await f.sync(undefined, undefined, true)).toMatchObject({ updated: 0, status: { canRebase: false } });
  expect(await readFile(join(f.local, "protected.txt"), "utf8")).toBe("preserve\n");
  await rm(join(f.local, "protected.txt"));
  const marker = join(f.local, ".git", "MERGE_HEAD"); await writeFile(marker, own + "\n");
  expect((await readWorktreeBranchStatus(f.local, "refs/heads/main")).canRebase).toBe(false); await rm(marker);
  expect(await f.sync(undefined, undefined, true)).toMatchObject({ updated: 0, errorCode: "rebase-conflict" });
  expect(await git(f.local, "rev-parse", "HEAD")).toBe(own);
  expect(await git(f.local, "status", "--porcelain")).toBe("");
});

it("updates another worktree in place, blocks ignored-file collisions, and rejects missing or malformed sources", { timeout: 40_000 }, async () => {
  const f = await fixture(); await git(f.local, "checkout", "-b", "work"); await git(f.local, "worktree", "add", f.checkout, "main");
  const next = await f.advance(); expect((await f.sync()).updated).toBe(1);
  expect(await git(f.checkout, "rev-parse", "HEAD")).toBe(next); expect(await git(f.local, "rev-parse", "HEAD")).toBe(f.original);
  await writeFile(join(f.checkout, ".gitignore"), "protected.txt\n"); await writeFile(join(f.checkout, "protected.txt"), "keep ignored\n");
  await f.advance("protected.txt", "remote content\n");
  expect(await f.sync()).toMatchObject({ updated: 0, status: { blocked: "conflict" } });
  expect(await readFile(join(f.checkout, "protected.txt"), "utf8")).toBe("keep ignored\n");
  expect((await readWorktreeBranchStatus(f.local, "refs/heads/missing")).blocked).toBe("not-local");
  for (const sourceRef of ["--upload-pack=anything", "refs/remotes/upstream/HEAD", "refs/heads/main\nnext"]) {
    await expect(readWorktreeBranchStatus(f.local, sourceRef)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  }
  await git(f.local, "config", "branch.work.remote", "origin"); await git(f.local, "config", "branch.work.merge", "refs/heads/deleted");
  await git(f.local, "update-ref", "refs/remotes/origin/deleted", f.original);
  expect(await f.sync("refs/heads/work")).toMatchObject({ updated: 0, status: { blocked: "missing-remote" } });
  expect((await readWorktreeBranchStatus(f.local, "refs/heads/work")).blocked).toBeUndefined();
  expect(await git(f.local, "rev-parse", "refs/remotes/origin/deleted")).toBe(f.original);
});
it("fences revocation and a changed remote configuration after the fetch before any local branch write", { timeout: 40_000 }, async () => {
  const f = await fixture(), next = await f.advance(); let revoked = false;
  const observedFetch = () => execFileSync("git", ["rev-parse", "refs/remotes/origin/main"], { cwd: f.local, windowsHide: true, encoding: "utf8" }).trim() === next;
  await expect(f.sync("refs/heads/main", () => { if (observedFetch()) { revoked = true; throw new Error("Revoked original authority"); } }))
    .rejects.toThrow("Revoked original authority");
  expect(revoked).toBe(true); expect(await git(f.local, "rev-parse", "HEAD")).toBe(f.original);
  await git(f.local, "update-ref", "refs/remotes/origin/main", f.original);
  let changed = false;
  const result = await f.sync("refs/heads/main", () => {
    if (!changed && observedFetch()) { changed = true; execFileSync("git", ["remote", "set-url", "origin", join(f.root, "replacement.git")], { cwd: f.local, windowsHide: true }); }
  });
  expect(result).toMatchObject({ updated: 0, status: { blocked: "changed" } });
  expect(await git(f.local, "rev-parse", "HEAD")).toBe(f.original);
});
it("reports missing remotes and duplicate branch checkouts without fetching or choosing one checkout", { timeout: 40_000 }, async () => {
  const f = await fixture(); await git(f.local, "remote", "remove", "origin");
  expect(await f.sync()).toMatchObject({ updated: 0, status: { blocked: "no-remote" } });
  await git(f.local, "worktree", "add", "--force", f.checkout, "main");
  expect(await f.sync()).toMatchObject({ updated: 0, status: { blocked: "multiple-checkouts" } });
  expect(await git(f.local, "rev-parse", "HEAD")).toBe(f.original); expect(await git(f.checkout, "rev-parse", "HEAD")).toBe(f.original);
});
it("leaves both branches at their original commits when the checkout switches after the final status read", { timeout: 40_000 }, async () => {
  const f = await fixture();
  await git(f.local, "branch", "other-branch", f.original);
  const next = await f.advance();
  let fetchedChecks = 0;
  const result = await f.sync("refs/heads/main", () => {
    const observed = execFileSync("git", ["rev-parse", "refs/remotes/origin/main"], { cwd: f.local, windowsHide: true, encoding: "utf8" }).trim();
    // Fetch, fetched observation, ancestry, then the final full status read.
    if (observed === next && ++fetchedChecks === 4) {
      execFileSync("git", ["checkout", "other-branch"], { cwd: f.local, windowsHide: true, stdio: "ignore" });
    }
  });
  expect(result).toMatchObject({ updated: 0, status: { blocked: "changed" } });
  expect(await git(f.local, "symbolic-ref", "HEAD")).toBe("refs/heads/other-branch");
  expect((await git(f.local, "rev-parse", "refs/heads/main", "refs/heads/other-branch")).split(/\r?\n/u)).toEqual([f.original, f.original]);
  expect(await readFile(join(f.local, "tracked.txt"), "utf8")).toMatch(/^initial\r?\n$/u);
});
it("allows continuing Git progress within its operation deadline and retires a stalled child", { timeout: 40_000 }, async () => {
  const f = await fixture(), progress = join(f.root, "progress.cjs"), stalled = join(f.root, "stalled.cjs");
  await writeFile(progress, "process.stdout.write('started\\n'); let count=0; const timer=setInterval(()=>{process.stdout.write('progress\\n');if(++count===6){clearInterval(timer);process.stdout.write('complete\\n');}},500);\n");
  await writeFile(stalled, "setTimeout(()=>{},20000);\n");
  const command = (path: string) => "!node '" + path.replaceAll("\\", "/").replaceAll("'", "'\"'\"'") + "'";
  const result = await gitRunner.runGit(["-c", `alias.joko-progress=${command(progress)}`, "joko-progress"], f.local,
    new WorktreeOperationControl({ timeoutMs: 15_000 }, 15_000), { idleTimeoutMs: 2_000, timeoutCapMs: 15_000 });
  expect(result.stdout).toContain("complete");
  await expect(gitRunner.runGit(["-c", `alias.joko-stalled=${command(stalled)}`, "joko-stalled"], f.local,
    new WorktreeOperationControl({ timeoutMs: 15_000 }, 15_000), { idleTimeoutMs: 500, timeoutCapMs: 15_000 }))
    .rejects.toMatchObject({ code: "OPERATION_TIMEOUT" });
});
it("refuses a symbolic tracking ref before it can update a local branch indirectly", { timeout: 40_000 }, async () => {
  const f = await fixture(); await f.advance(); await git(f.local, "symbolic-ref", "refs/remotes/origin/main", "refs/heads/main");
  await expect(f.sync()).rejects.toMatchObject({ code: "REPOSITORY_UNSAFE" });
  expect(await git(f.local, "rev-parse", "HEAD")).toBe(f.original);
});
it("isolates read-only branch status from configured filter, fsmonitor and merge drivers and keeps merge-tree objects out of .git/objects", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const marker = join(f.root, "driver-ran.txt");
  const script = join(f.root, "bomb.cjs");
  await writeFile(script, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "executed");\n`);
  const bomb = "node '" + script.replaceAll("\\", "/").replaceAll("'", "'\"'\"'") + "'";
  await writeFile(join(f.local, ".gitattributes"), "*.txt filter=poison merge=poison\n");
  await git(f.local, "add", ".gitattributes");
  await git(f.local, "commit", "-m", "add attributes");
  await f.advance("upstream-only.txt", "upstream\n");
  await git(f.local, "fetch", "origin");

  const originalTracked = await readFile(join(f.local, "tracked.txt"));
  await git(f.local, "config", "core.fsmonitor", bomb);
  await git(f.local, "config", "filter.poison.clean", bomb);
  await git(f.local, "config", "filter.poison.process", bomb);
  await git(f.local, "config", "filter.poison.required", "true");
  await writeFile(join(f.local, "tracked.txt"), "dirty without running filter\n");

  const withCustomFilter = await readWorktreeBranchStatus(f.local, "refs/heads/main");
  expect(withCustomFilter).toMatchObject({ blocked: "diverged", dirtyFiles: 1, canRebase: false });
  await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

  await writeFile(join(f.local, "tracked.txt"), originalTracked);
  await git(f.local, "config", "merge.poison.driver", bomb);
  const blockedByMergeDriver = await readWorktreeBranchStatus(f.local, "refs/heads/main");
  expect(blockedByMergeDriver).toMatchObject({ blocked: "diverged", dirtyFiles: 0, canRebase: false, conflictFiles: [] });
  await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

  await git(f.local, "config", "--unset", "merge.poison.driver");
  const objectsBefore = await git(f.local, "-c", "core.fsmonitor=false", "count-objects", "-v");
  const cleanDiverged = await readWorktreeBranchStatus(f.local, "refs/heads/main");
  expect(cleanDiverged).toMatchObject({ blocked: "diverged", dirtyFiles: 0, canRebase: true, conflictFiles: [] });
  const objectsAfter = await git(f.local, "-c", "core.fsmonitor=false", "count-objects", "-v");
  expect(objectsAfter).toBe(objectsBefore);
  await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});

it("auto fast-forwards a clean checked-out or unchecked default branch after merge and skips dirty, busy, ahead, or mid-op checkouts", { timeout: 60_000 }, async () => {
  const f = await fixture();
  expect(await readOriginDefaultBranch(f.local)).toBe("refs/remotes/origin/main");

  // 1. Clean checked-out main behind origin/main -> updates cleanly.
  const first = await f.advance("tracked.txt", "merged-1\n");
  expect(await tryFastForwardDefaultBranchAfterMerge(f.local)).toEqual({ status: "updated", branch: "main", updated: 1 });
  expect(await git(f.local, "rev-parse", "HEAD")).toBe(first);

  // 2. Already up to date -> skips with up-to-date.
  expect(await tryFastForwardDefaultBranchAfterMerge(f.local)).toEqual({ status: "skipped", reason: "up-to-date" });

  // 3. Active task in checkout -> skips with busy and does not advance HEAD.
  const second = await f.advance("tracked.txt", "merged-2\n");
  expect(await tryFastForwardDefaultBranchAfterMerge(f.local, {
    hasRunningTaskInCheckout: async () => true
  })).toEqual({ status: "skipped", reason: "busy" });
  expect(await git(f.local, "rev-parse", "HEAD")).toBe(first);

  // 4. Dirty checked-out tree -> skips with dirty and leaves local changes untouched.
  await writeFile(join(f.local, "other.txt"), "dirty edit\n");
  expect(await tryFastForwardDefaultBranchAfterMerge(f.local)).toEqual({ status: "skipped", reason: "dirty" });
  expect(await git(f.local, "rev-parse", "HEAD")).toBe(first);
  await git(f.local, "checkout", "--", "other.txt");

  // 5. Git operation in progress (MERGE_HEAD marker) -> skips with in-progress.
  const gitDir = await git(f.local, "rev-parse", "--git-dir");
  const mergeHead = join(f.local, gitDir, "MERGE_HEAD");
  await writeFile(mergeHead, `${first}\n`);
  try {
    expect(await tryFastForwardDefaultBranchAfterMerge(f.local)).toEqual({ status: "skipped", reason: "in-progress" });
    expect(await git(f.local, "rev-parse", "HEAD")).toBe(first);
  } finally {
    await rm(mergeHead, { force: true });
  }

  // 6. Unchecked local main (on feature branch) -> advances refs/heads/main without switching HEAD.
  await git(f.local, "checkout", "-b", "feature/work");
  expect(await tryFastForwardDefaultBranchAfterMerge(f.local)).toEqual({ status: "updated", branch: "main", updated: 1 });
  expect(await git(f.local, "rev-parse", "refs/heads/main")).toBe(second);
  expect(await git(f.local, "rev-parse", "HEAD")).toBe(first);

  // 7. Local main ahead of origin/main -> skips with ahead and never rewrites history.
  await git(f.local, "checkout", "main");
  await writeFile(join(f.local, "local-only.txt"), "ahead\n");
  await git(f.local, "add", "local-only.txt");
  await git(f.local, "commit", "-m", "local ahead");
  const localAhead = await git(f.local, "rev-parse", "HEAD");
  await f.advance("tracked.txt", "merged-3\n");
  expect(await tryFastForwardDefaultBranchAfterMerge(f.local)).toEqual({ status: "skipped", reason: "ahead" });
  expect(await git(f.local, "rev-parse", "HEAD")).toBe(localAhead);
});
