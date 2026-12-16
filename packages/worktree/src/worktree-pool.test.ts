import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { EphemeralWorktreeService } from "./service.js";
import { ProvisionalWorktreePool } from "./worktree-pool.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];

const git = async (cwd: string, ...args: string[]) =>
  (await execFileAsync("git", args, {
    cwd,
    windowsHide: true,
    env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" }
  })).stdout.trim();

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

async function createRepoFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-wt-pool-")));
  tempRoots.push(root);
  const repo = join(root, "repo");
  const storage = join(root, "storage");
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.email", "pool@example.test");
  await git(repo, "config", "user.name", "Pool Test");
  await writeFile(join(repo, "README.md"), "hello\n");
  await writeFile(join(repo, ".gitignore"), ".env.local\n");
  await writeFile(join(repo, ".worktreeinclude"), ".env.local\n");
  await writeFile(join(repo, ".env.local"), "TOKEN=dev\n");
  await git(repo, "add", "README.md", ".gitignore", ".worktreeinclude");
  await git(repo, "commit", "-m", "initial");

  const service = new EphemeralWorktreeService({ storageRoot: storage });
  const init = await service.initialize();
  expect(init.ok).toBe(true);
  return { root, repo, service };
}

describe("ProvisionalWorktreePool", () => {
  it("pools clean provisional worktrees, reuses them on subsequent acquire, and discards directory and temporary branch cleanly", { timeout: 30_000 }, async () => {
    const f = await createRepoFixture();
    const pool = new ProvisionalWorktreePool({ service: f.service });
    try {
      const first = await pool.acquire({ sessionId: "draft-1", cwd: f.repo });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      const firstLease = first.value.lease;
      expect(await pathExists(join(firstLease.path, ".env.local"))).toBe(true);

      // Parking clean provisional worktree adds it to the pool and seals its original draft ID.
      const parked = await pool.releaseProvisional(firstLease, { parkForReuse: true });
      expect(parked.status).toBe("pooled");
      expect(pool.listPooled()).toHaveLength(1);
      expect(pool.isCancelled("draft-1")).toBe(true);

      // Late re-acquisition for a cancelled draft ID is rejected.
      const late = await pool.acquire({ sessionId: "draft-1", cwd: f.repo });
      expect(late.ok).toBe(false);

      // Next draft reuses the pooled entry, clears the pool, and deletes the old temporary branch.
      const second = await pool.acquire({ sessionId: "draft-2", cwd: f.repo });
      expect(second.ok).toBe(true);
      expect(second.reusedFromPool).toBe(true);
      expect(pool.listPooled()).toHaveLength(0);
      if (!second.ok) return;
      const branchesAfterReuse = await git(f.repo, "branch", "--list");
      expect(branchesAfterReuse).not.toContain(firstLease.branch);
      expect(branchesAfterReuse).toContain(second.value.lease.branch);

      // Discarding without parkForReuse immediately removes BOTH the directory and the temporary branch.
      const discarded = await pool.releaseProvisional(second.value.lease, { parkForReuse: false });
      expect(discarded).toEqual({ status: "discarded", branchDeleted: true });
      expect(await pathExists(second.value.lease.path)).toBe(false);
      const branchesAfterDiscard = await git(f.repo, "branch", "--list");
      expect(branchesAfterDiscard).not.toContain(second.value.lease.branch);
    } finally {
      await pool.drainAll();
      f.service.dispose();
    }
  });

  it("preserves dirty worktrees and .worktree-keep worktrees instead of pooling or deleting them", { timeout: 30_000 }, async () => {
    const f = await createRepoFixture();
    const pool = new ProvisionalWorktreePool({ service: f.service });
    try {
      const dirtyAcq = await pool.acquire({ sessionId: "draft-dirty", cwd: f.repo });
      expect(dirtyAcq.ok).toBe(true);
      if (!dirtyAcq.ok) return;
      await writeFile(join(dirtyAcq.value.lease.path, "README.md"), "uncommitted change\n");

      const dirtyOutcome = await pool.releaseProvisional(dirtyAcq.value.lease, { parkForReuse: true });
      expect(dirtyOutcome).toEqual({ status: "preserved", reason: "dirty" });
      expect(await pathExists(dirtyAcq.value.lease.path)).toBe(true);

      const keepAcq = await pool.acquire({ sessionId: "draft-keep", cwd: f.repo });
      expect(keepAcq.ok).toBe(true);
      if (!keepAcq.ok) return;
      await writeFile(join(keepAcq.value.lease.path, ".worktree-keep"), "keep\n");

      const keepOutcome = await pool.releaseProvisional(keepAcq.value.lease, { parkForReuse: true });
      expect(keepOutcome).toEqual({ status: "preserved", reason: "keep_sentinel" });
      expect(await pathExists(keepAcq.value.lease.path)).toBe(true);
    } finally {
      await pool.drainAll();
      f.service.dispose();
    }
  });
});
