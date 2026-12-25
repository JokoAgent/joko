import { mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  acquireCrossProcessFileLocksSync,
  withCrossProcessFileLock
} from "./cross-process-file-lock.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

describe("cross-process file lock", () => {
  it("serializes concurrent contenders and releases the lock file on completion", async () => {
    const dir = await tempDir("joko-xproc-lock-");
    const lockPath = join(dir, "state.json.lock");
    const order: string[] = [];
    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const first = withCrossProcessFileLock(lockPath, { label: "first", waitMs: 2_000 }, async (status) => {
      expect(status).toEqual({ held: true });
      order.push("first:enter");
      await holdFirst;
      order.push("first:exit");
      return "one";
    });

    // Wait briefly until first holds the lock on disk.
    await new Promise((resolve) => setTimeout(resolve, 40));

    const busyImmediate = await withCrossProcessFileLock(lockPath, { label: "probe", waitMs: 0 }, async (status) => status);
    expect(busyImmediate).toEqual({ held: false, reason: "busy" });

    const second = withCrossProcessFileLock(lockPath, { label: "second", waitMs: 2_000, retryMs: 15 }, async (status) => {
      expect(status).toEqual({ held: true });
      order.push("second:enter");
      return "two";
    });

    releaseFirst();
    await expect(Promise.all([first, second])).resolves.toEqual(["one", "two"]);
    expect(order).toEqual(["first:enter", "first:exit", "second:enter"]);
    await expect(readFile(lockPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("quarantines and reclaims locks held by a dead PID or older than staleMs", async () => {
    const dir = await tempDir("joko-xproc-stale-");
    const deadLock = join(dir, "dead.lock");
    await writeFile(deadLock, JSON.stringify({ pid: 999_999, nonce: "dead-nonce", startedAt: Date.now() }), "utf8");

    const takenDead = await withCrossProcessFileLock(
      deadLock,
      { label: "recover-dead", waitMs: 500, isPidAlive: () => false },
      async (status) => status
    );
    expect(takenDead).toEqual({ held: true });

    const agedLock = join(dir, "aged.lock");
    const oldTime = new Date(Date.now() - 20_000);
    await writeFile(agedLock, JSON.stringify({ pid: process.pid, nonce: "old-nonce", startedAt: oldTime.getTime() }), "utf8");
    await utimes(agedLock, oldTime, oldTime);

    const takenAged = await withCrossProcessFileLock(
      agedLock,
      { label: "recover-aged", waitMs: 500, staleMs: 10_000 },
      async (status) => status
    );
    expect(takenAged).toEqual({ held: true });
  });

  it("never deletes a lock file whose nonce was replaced externally", async () => {
    const dir = await tempDir("joko-xproc-nonce-");
    const lockPath = join(dir, "owned.lock");

    await withCrossProcessFileLock(lockPath, { label: "holder", waitMs: 500 }, async (status) => {
      expect(status).toEqual({ held: true });
      // Simulate external takeover replacing the lock file with a different nonce.
      await writeFile(lockPath, JSON.stringify({ pid: process.pid, nonce: "foreign-nonce", startedAt: Date.now() }), "utf8");
    });

    const remaining = JSON.parse(await readFile(lockPath, "utf8")) as { nonce: string };
    expect(remaining.nonce).toBe("foreign-nonce");
  });

  it("acquires sorted multi-path sync locks atomically and rolls back when any key is busy", async () => {
    const dir = await tempDir("joko-xproc-sync-");
    const a = join(dir, "a.lock");
    const b = join(dir, "b.lock");
    const c = join(dir, "c.lock");

    const first = acquireCrossProcessFileLocksSync([b, a]);
    expect(first).toBeDefined();

    // Overlapping [c, b] must fail and roll back c.lock cleanly.
    expect(acquireCrossProcessFileLocksSync([c, b])).toBeUndefined();
    await expect(readFile(c, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    // Disjoint [c] succeeds.
    const disjoint = acquireCrossProcessFileLocksSync([c]);
    expect(disjoint).toBeDefined();

    first!.release();
    disjoint!.release();
    await expect(readFile(a, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(b, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(c, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reclaims a reused PID from its birth identity, retaining a live or legacy owner even after the heartbeat ages", async () => {
    const dir = await tempDir("joko-xproc-birth-");
    const lockPath = join(dir, "mutation.lock");
    const first = acquireCrossProcessFileLocksSync([lockPath]);
    expect(first).toBeDefined();
    const recorded = JSON.parse(await readFile(lockPath, "utf8")) as { pid: number; nonce: string; processIdentity: string };
    first!.release();
    expect(recorded).toMatchObject({ pid: process.pid, processIdentity: expect.stringMatching(/^[\da-f]{64}$/u) });
    const aged = new Date(Date.now() - 60_000), original = { pid: process.pid, nonce: "previous-owner", startedAt: aged.getTime() };
    for (const identity of [recorded.processIdentity, undefined]) {
      await writeFile(lockPath, JSON.stringify({ ...original, processIdentity: identity }));
      await utimes(lockPath, aged, aged);
      expect(acquireCrossProcessFileLocksSync([lockPath], { staleMs: 100 })).toBeUndefined();
      expect(JSON.parse(await readFile(lockPath, "utf8")).nonce).toBe(original.nonce);
    }

    const previousBirth = (recorded.processIdentity.startsWith("0") ? "1" : "0") + recorded.processIdentity.slice(1);
    await writeFile(lockPath, JSON.stringify({ ...original, processIdentity: previousBirth }));
    const replacement = acquireCrossProcessFileLocksSync([lockPath]);
    expect(replacement?.isHeld()).toBe(true);
    expect(JSON.parse(await readFile(lockPath, "utf8")).processIdentity).toBe(recorded.processIdentity);
    replacement!.release();
    await expect(readFile(lockPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("coalesces canonical directory aliases and keeps release bound to the original directory after rebinding", async () => {
    const root = await tempDir("joko-xproc-directory-");
    const original = join(root, "first"), replacement = join(root, "second"), alias = join(root, "alias");
    await mkdir(original);
    await mkdir(replacement);
    const linkKind = process.platform === "win32" ? "junction" : "dir";
    await symlink(original, alias, linkKind);
    const lockPath = join(original, "mutation.lock"), aliasedLockPath = join(alias, "mutation.lock");
    const held = acquireCrossProcessFileLocksSync([lockPath, aliasedLockPath]);
    expect(held?.isHeld()).toBe(true);
    await rename(alias, join(root, "old-alias"));
    await symlink(replacement, alias, linkKind);
    const next = acquireCrossProcessFileLocksSync([aliasedLockPath]);
    expect(next?.isHeld()).toBe(true);
    expect(held!.isHeld()).toBe(false);
    held!.release();
    expect(next!.isHeld()).toBe(true);
    next!.release();
    await expect(readFile(lockPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});
