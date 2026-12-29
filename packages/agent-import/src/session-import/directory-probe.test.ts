import { fork, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { DirectoryProbe, resolveImportDirectory, type DirectoryRequest } from "./directory-probe.js";
import { scanImportableSessions } from "./scan.js";
import type { SourceAdapter } from "./types.js";

vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, fork: vi.fn(original.fork) };
});

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(fork).mockReset();
});

function fakeChild(receive: (command: DirectoryRequest, child: EventEmitter) => void) {
  const child = Object.assign(new EventEmitter(), {
    connected: true, disconnect: vi.fn(), kill: vi.fn(), unref: vi.fn(),
    send: vi.fn((request: DirectoryRequest) => receive(request, child))
  });
  vi.mocked(fork).mockReturnValueOnce(child as unknown as ChildProcess);
  return child;
}

function source(paths: string[]): SourceAdapter {
  return {
    id: "codex", label: "Codex",
    async scan() {
      return { internalCount: 0, unreadableCount: 0, sessions: paths.map((cwd, index) => ({
        source: "codex" as const, sourceSessionId: String(index), cwd, title: "Test", archived: false,
        createdAt: 1, updatedAt: 2, sizeBytes: 1, locator: "local"
      })) };
    },
    parse() { throw new Error("The scan must be metadata only."); }
  };
}

it.each(process.platform === "win32" ? ["repo"] : ["repo", "literal\\repo "])("groups a real linked worktree without replacing the original path and distinguishes missing from unknown (%j)", async name => {
  const root = await mkdtemp(join(tmpdir(), "joko-dir-probe-"));
  try {
    const repo = join(root, name);
    const linked = join(root, "linked");
    const missing = join(root, "missing");
    await mkdir(repo);
    await mkdir(linked);
    await writeFile(join(linked, ".git"), "gitdir: ../" + name + "/.git/worktrees/linked\n");
    const result = await scanImportableSessions({ homeDir: root, adapters: [source([repo, linked, missing, "relative"])] });
    const [main, checkout, absent, unverified] = result.candidates;
    expect(main?.missingDir).toBe(false);
    if (name !== "repo") expect(main?.cwd).toBe(repo);
    expect(checkout?.groupKey).toBe(main?.groupKey);
    expect(checkout?.cwd).not.toBe(main?.cwd);
    expect(absent?.missingDir).toBe(true);
    expect(unverified?.missingDir).toBeNull();
    expect((await resolveImportDirectory(linked)).path).toBe(await realpath(linked));
    expect((await resolveImportDirectory(missing)).exists).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("fences an import against a replaced parent even when the checkout itself and its path are unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-dir-probe-"));
  const parent = join(root, "parent"), checkout = join(parent, "checkout");
  const probe = new DirectoryProbe();
  const read = () => probe.inspect({ kind: "resolve", value: checkout, captureIdentity: true }, true);
  try {
    await mkdir(checkout, { recursive: true });
    const first = await read();
    expect(first.identity).toBeTruthy();
    expect(await read()).toEqual(first);
    expect(await probe.inspect({ kind: "scan", value: checkout })).not.toHaveProperty("identity");
    const previous = join(root, "previous");
    await rename(parent, previous);
    await mkdir(parent);
    await rename(join(previous, "checkout"), checkout);
    const changed = await read();
    expect(changed.path).toBe(first.path);
    expect(changed.identity).toBeTruthy();
    expect(changed.identity).not.toBe(first.identity);
  } finally { probe.close(); await rm(root, { recursive: true, force: true }); }
});

it("deduplicates stalled directories per scan, preserves stat before a Git stall and retries only on a fresh forced scan", async () => {
  vi.useFakeTimers();
  const silent = fakeChild(() => {});
  const partial = fakeChild((_, child) => child.emit("message", { partial: true, exists: true }));
  const options = { homeDir: "/home", adapters: [source(["/slow", "/git", "/slow"])] };
  const initial = scanImportableSessions(options);
  await vi.advanceTimersByTimeAsync(2_000);
  expect((await initial).candidates.map(row => row.missingDir)).toEqual([null, false, null]);
  expect(silent.send).toHaveBeenCalledTimes(1);
  expect(silent.kill).toHaveBeenCalledWith("SIGKILL");
  expect(partial.kill).toHaveBeenCalledTimes(1);
  const retry = fakeChild((_, child) => setTimeout(() => child.emit("message", { exists: true }), 3_000));
  const gone = fakeChild((_, child) => child.emit("message", { exists: false }));
  const fresh = scanImportableSessions({ ...options, force: true });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(retry.kill).not.toHaveBeenCalled();
  silent.emit("message", { exists: false });
  await vi.advanceTimersByTimeAsync(1_000);
  expect((await fresh).candidates.map(row => row.missingDir)).toEqual([false, true, false]);
  expect(gone.kill).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("limits mapped-drive decoding and stops an outstanding relocation immediately on cancellation", async () => {
  vi.useFakeTimers();
  const decoder = fakeChild(() => {});
  const check = fakeChild(() => {});
  const owner = new AbortController();
  const probe = new DirectoryProbe(owner.signal);
  const decoded = probe.inspect({ kind: "decode", value: "X-private-project", platform: "win32" });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await decoded).toEqual({ exists: null });
  expect(decoder.kill).toHaveBeenCalledTimes(1);
  const pending = probe.inspect({ kind: "resolve", value: "X:/private" }, true);
  owner.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(check.kill).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
