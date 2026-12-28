import { execFile } from "node:child_process";
import { access, readFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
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
  it.each(["tracked", "ignored", "committed", "keep", "live", "owner"] as const)(
    "preserves a checkout changed after parking (%s)", { timeout: 45_000 }, async mode => {
      const f = await createRepoFixture();
      let live = false, owner = "one";
      const pool = new ProvisionalWorktreePool({ service: f.service, currentOwnerId: () => owner, isSessionLive: () => live });
      try {
        const first = await pool.acquire({ sessionId: "before", cwd: f.repo });
        if (!first.ok) throw new Error(first.error.code);
        const original = first.value.lease;
        expect((await pool.releaseProvisional(original, { parkForReuse: true })).status).toBe("pooled");
        expect(f.service.snapshot().active).toHaveLength(0);
        const file = join(original.path, mode === "ignored" ? ".env.local" : mode === "keep" ? ".worktree-keep" : "README.md");
        if (mode === "live") live = true;
        else if (mode === "owner") owner = "two";
        else await writeFile(file, "personal edits");
        if (mode === "committed") {
          await git(original.path, "add", "README.md");
          await git(original.path, "commit", "-m", "preserve");
        }
        const originalBytes = await readFile(file);
        const head = await git(original.path, "rev-parse", "HEAD");
        const next = await pool.acquire({ sessionId: "after", cwd: f.repo });
        if (!next.ok) throw new Error(next.error.code);
        expect(next.reusedFromPool).not.toBe(true);
        expect(next.value.lease.path).not.toBe(original.path);
        await pool.drainAll();
        expect(await readFile(file)).toEqual(originalBytes);
        expect(await git(original.path, "rev-parse", "HEAD")).toBe(head);
        expect(await git(original.path, "branch", "--show-current")).toBe(original.branch);
      } finally { f.service.dispose(); }
    });

  it("transfers one clean lease once across competing requests for a nested project", { timeout: 45_000 }, async () => {
    const f = await createRepoFixture();
    const pool = new ProvisionalWorktreePool({ service: f.service });
    try {
      const first = await pool.acquire({ sessionId: "before", cwd: f.repo });
      if (!first.ok) throw new Error(first.error.code);
      const lease = first.value.lease;
      expect((await pool.releaseProvisional(lease, { parkForReuse: true })).status).toBe("pooled");
      expect(await f.service.previewRemoval({ sessionId: lease.sessionId, leaseId: lease.id }))
        .toMatchObject({ ok: false, error: { code: "SESSION_CONFLICT" } });
      const nested = join(f.repo, "subdirectory");
      await mkdir(nested);
      const results = await Promise.all(["a", "b"].map(sessionId => pool.acquire({ sessionId, cwd: nested })));
      expect(results.filter(result => result.reusedFromPool)).toHaveLength(1);
      const leases = results.map(result => {
        if (!result.ok) throw new Error(result.error.code);
        return result.value.lease;
      });
      expect(new Set(leases.map(entry => entry.path)).size).toBe(2);
      expect(leases.map(entry => entry.path)).toContain(lease.path);
      expect(new Set(leases.map(entry => entry.id)).size).toBe(2);
      expect(f.service.snapshot().active.map(entry => entry.sessionId).sort()).toEqual(["a", "b"]);
    } finally { f.service.dispose(); }
  });

  it("never reuses stale ignored credentials after an include changes in the source", { timeout: 45_000 }, async () => {
    const f = await createRepoFixture();
    const pool = new ProvisionalWorktreePool({ service: f.service });
    try {
      const first = await pool.acquire({ sessionId: "before", cwd: f.repo });
      if (!first.ok) throw new Error(first.error.code);
      const lease = first.value.lease;
      expect((await pool.releaseProvisional(lease, { parkForReuse: true })).status).toBe("pooled");
      await writeFile(join(f.repo, ".env.local"), "TOKEN=rotated\n");
      const next = await pool.acquire({ sessionId: "after", cwd: f.repo });
      if (!next.ok) throw new Error(next.error.code);
      expect(next.value.lease.path).not.toBe(lease.path);
      expect(await readFile(join(next.value.lease.path, ".env.local"), "utf8")).toBe("TOKEN=rotated\n");
      expect(await readFile(join(lease.path, ".env.local"), "utf8")).toBe("TOKEN=dev\n");
    } finally { f.service.dispose(); }
  });

  it("recovers a parked directory after restart under the same owner only", { timeout: 45_000 }, async () => {
    const f = await createRepoFixture();
    const pool = new ProvisionalWorktreePool({ service: f.service, currentOwnerId: () => "one" });
    const first = await pool.acquire({ sessionId: "before", cwd: f.repo });
    if (!first.ok) throw new Error(first.error.code);
    expect((await pool.releaseProvisional(first.value.lease, { parkForReuse: true })).status).toBe("pooled");
    f.service.dispose();
    const service = new EphemeralWorktreeService({ storageRoot: join(f.root, "storage") });
    try {
      expect((await service.initialize()).ok).toBe(true);
      const other = new ProvisionalWorktreePool({ service, currentOwnerId: () => "other" });
      await other.recover();
      expect(other.listPooled()).toHaveLength(0);
      const restored = new ProvisionalWorktreePool({ service, currentOwnerId: () => "one" });
      await restored.recover();
      expect(restored.isCancelled("before")).toBe(true);
      expect(restored.listPooled()).toHaveLength(1);
      const next = await restored.acquire({ sessionId: "after", cwd: f.repo, worktreeName: "repair-timeout" });
      if (!next.ok) throw new Error(next.error.code);
      expect(next.value.lease.branch).toMatch(/^joko\/ephemeral\/repair-timeout-[a-f0-9]{12}-[a-f0-9]{8}$/u);
      expect(await git(first.value.lease.path, "branch", "--show-current")).toBe(next.value.lease.branch);
      expect(next).toMatchObject({ ok: true, reusedFromPool: true, value: { lease: { path: first.value.lease.path } } });
    } finally { service.dispose(); }
  });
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
      expect(second.value.lease.path).toBe(firstLease.path);
      expect(second.value.lease.id).not.toBe(firstLease.id);
      expect(second.value.lease.sessionId).toBe("draft-2");
      expect(second.value.lease.branch).not.toBe(firstLease.branch);
      const { id, ...original } = firstLease;
      expect(await f.service.releaseExact({ ...original, leaseId: id })).toMatchObject({ ok: false, error: { code: "SESSION_CONFLICT" } });
      expect((await git(second.value.lease.path, "branch", "--show-current")).trim()).toBe(second.value.lease.branch);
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
