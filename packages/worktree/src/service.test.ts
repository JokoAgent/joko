import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, describe, expect, test, vi } from "vitest";

import { ProvisionalWorktreePool } from "./worktree-pool.js";
import { EphemeralWorktreeService } from "./service.js";
import { acquireWorktreeSourceUse, withWorktreeSourceLock } from "./source-use.js";
import { WorktreeServiceError } from "./errors.js";
import * as gitCommands from "./git.js";
import * as lfsRecovery from "./lfs-recovery.js";
import type { WorktreeErrorCode } from "./errors.js";
import type { WorktreeResult } from "./types.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  while (temporaryRoots.length > 0) {
    const root = temporaryRoots.pop();
    if (root !== undefined) await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

describe("EphemeralWorktreeService", () => {
  test("keeps a short worktree name separate from the checkout path, lease owner and exact branch", { timeout: 60_000 }, async () => {
    const { repositoryRoot: cwd, storageRoot } = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    const sessionId = "branch-name", request = { sessionId, cwd, worktreeName: "fix-ui" };
    for (const bad of ["", "./path", "HEAD", "fix--ui", "fix-ui\n", "-flag", "a-b-c-d-e-f-g", "x".repeat(21)]) {
      expectFailure(await service.acquire({ ...request, worktreeName: bad }), "INVALID_ARGUMENT");
    }
    const { lease } = unwrap(await service.acquire(request));
    expect(lease.branch).toMatch(/^joko\/ephemeral\/fix-ui-[a-f0-9]{12}-[a-f0-9]{8}$/u);
    expect(lease.path).not.toContain("fix-ui");
    expect((await git(lease.path, ["branch", "--show-current"])).trim()).toBe(lease.branch);
    expectFailure(await service.acquire({ ...request, worktreeName: "fix" }), "SESSION_CONFLICT");
    const another = unwrap(await service.acquire({ ...request, sessionId: "other" })).lease;
    expect(another.branch).not.toBe(lease.branch);
    expect(another.path).not.toBe(lease.path);
    expect(unwrap(await service.release(sessionId, { deleteUnmodifiedBranch: true }))).toMatchObject({ status: "destroyed" });
    expect(await gitBranchExists(cwd, lease.branch)).toBe(false);
    expect(await gitBranchExists(cwd, another.branch)).toBe(true);
    service.dispose();
  });

  test("queries only the on-demand commit, its history and branch membership without a checkout",
    { timeout: 100_000 }, async () => {
    const { repositoryRoot: cwd, storageRoot } = await createRepositoryFixture();
    await git(cwd, ["config", "core.autocrlf", "false"]);
    const parent = (await git(cwd, ["rev-parse", "HEAD"])).trim();
    await git(cwd, ["branch", "older", parent]);
    await writeFile(join(cwd, ".env.local"), "needle=private\n");
    await writeFile(join(cwd, "credentials.json"), "needle=credentials\n");
    await writeFile(join(cwd, "tracked.txt"), "usable\tline\nneedle [.*]\n");
    await writeFile(join(cwd, "src", "more.js"), "needle [.*]\n");
    await git(cwd, ["add", "."]);
    const blob = (await git(cwd, ["hash-object", "-w", "--stdin"], "tracked.txt")).trim();
    await git(cwd, ["update-index", "--add", "--cacheinfo", "120000," + blob + ",shortcut"]);
    await git(cwd, ["commit", "-m", "saved needle"]);
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    const sessionId = "reader";
    const { lease } = unwrap(await service.acquire({ sessionId, cwd, onDemand: true }));
    const { id: leaseId, ...rest } = lease, exact = { ...rest, leaseId };
    const commit = lease.source.commit;
    await git(cwd, ["branch", "feature/read", commit]);
    await writeFile(join(cwd, "tracked.txt"), "working tree leak\n");
    await git(cwd, ["commit", "-m", "later", "--", "tracked.txt"]);
    const newer = (await git(cwd, ["rev-parse", "HEAD"])).trim();
    await git(cwd, ["replace", commit, newer]);
    await writeFile(join(cwd, "src", "local.ts"), "untracked needle\n");
    const page = async (operation: Parameters<typeof service.queryReservation>[1], args = {}) =>
      unwrap(await service.queryReservation(exact, operation, args));
    expect(await page("snapshot_list")).toEqual({ commit, path: "", offset: 0, nextOffset: null,
      items: [{ path: ".gitignore", kind: "file" }, { path: "src", kind: "directory" }, { path: "tracked.txt", kind: "file" }] });
    expect(await page("snapshot_list", { path: "src", limit: 1 })).toEqual({ commit, path: "src", offset: 0, nextOffset: 1,
      items: [{ path: "src/index.ts", kind: "file" }] });
    expect((await page("snapshot_read", { path: "tracked.txt" })).items).toEqual([
      { path: "tracked.txt", line: 1, text: "usable line" }, { path: "tracked.txt", line: 2, text: "needle [.*]" }
    ]);
    const first = { path: "src/more.js", line: 1, text: "needle [.*]" };
    expect((await page("snapshot_search", { query: "needle" })).items).toEqual([
      first, { path: "tracked.txt", line: 2, text: "needle [.*]" }
    ]);
    expect((await page("snapshot_search", { path: "src", query: "[.*]" })).items).toEqual([first]);
    expect((await page("snapshot_search", { query: "working tree" })).items).toEqual([]);
    expect(await page("snapshot_log", { limit: 1 })).toEqual({
      commit, sha: commit, offset: 0, nextOffset: 1, items: [{ sha: commit, subject: "saved needle" }]
    });
    expect(await page("snapshot_log", { offset: 1 })).toEqual({
      commit, sha: commit, offset: 1, nextOffset: null, items: [{ sha: parent, subject: "initial" }]
    });
    expect((await page("snapshot_show")).items).toEqual([{ path: "src/more.js", status: "A" }, { path: "tracked.txt", status: "M" }]);
    expect((await page("snapshot_show", { sha: parent })).items).toContainEqual({ path: "tracked.txt", status: "A" });
    expect((await page("snapshot_branches")).items).toEqual([{ branch: "feature/read" }, { branch: "main" }]);
    expect((await page("snapshot_branches", { sha: parent })).items).toContainEqual({ branch: "older" });
    expectFailure(await service.queryReservation(exact, "snapshot_log", { sha: newer }), "GIT_FAILED");
    expectFailure(await service.queryReservation(exact, "snapshot_show", { sha: blob }), "INVALID_ARGUMENT");
    expectFailure(await service.queryReservation(exact, "snapshot_read", { path: "shortcut" }), "GIT_FAILED");
    expectFailure(await service.queryReservation({ ...exact, sessionId: "other" }, "snapshot_list", {}), "SESSION_CONFLICT");
    expect(await readdir(lease.path)).toEqual([".git"]);
    expect(await gitBranchExists(cwd, lease.branch)).toBe(false);
    expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("working tree leak\n");
    expect(unwrap(await service.releaseExact(exact))).toMatchObject({ status: "destroyed" });
    expectFailure(await service.queryReservation(exact, "snapshot_list", {}), "SESSION_CONFLICT");
  });

  test("bounds on-demand Unicode pages and refuses binary, credential, traversal and arbitrary revision inputs",
    { timeout: 100_000 }, async () => {
    const { repositoryRoot: cwd, storageRoot } = await createRepositoryFixture();
    await git(cwd, ["config", "core.autocrlf", "false"]);
    const original = '📚漢"\\'.repeat(5000);
    await writeFile(join(cwd, "long.txt"), original + "\nend\n");
    await writeFile(join(cwd, "binary"), Buffer.from([0, 3, 5]));
    await writeFile(join(cwd, "large"), Buffer.alloc(4 * 1024 * 1024 + 1, 120));
    await git(cwd, ["add", "."]); await git(cwd, ["commit", "-m", "text limits"]);
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    const { lease } = unwrap(await service.acquire({ sessionId: "paging", cwd, onDemand: true }));
    const { id: leaseId, ...rest } = lease, exact = { ...rest, leaseId };
    let joined = "", part = 0, offset: number | null = 0;
    while (offset !== null) {
      const result = await service.queryReservation(exact, "snapshot_read", { path: "long.txt", offset });
      const page = unwrap(result);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(24 * 1024);
      expect(page.items.length).toBeGreaterThan(0);
      for (const item of page.items) {
        expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThanOrEqual(12 * 1024);
        if (!("text" in item)) throw Error("Missing snapshot text");
        expect(Buffer.from(item.text).toString()).toBe(item.text);
        if (item.line === 1) {
          expect(item.part).toBe(++part);
          joined += item.text;
        } else expect(item).toEqual({ path: "long.txt", line: 2, text: "end" });
      }
      offset = page.nextOffset;
    }
    expect(joined).toBe(original);
    expect(part).toBeGreaterThan(2);
    expectFailure(await service.queryReservation(exact, "snapshot_read", { path: "binary" }), "GIT_FAILED");
    expectFailure(await service.queryReservation(exact, "snapshot_read", { path: "large" }), "OUTPUT_LIMIT_EXCEEDED");
    for (const path of [".env", ".config/gh/hosts.yml", ".git/config", "git~1/config", "src/a.key", ".ssh/file",
      "/etc", "a//b", "..", "src/./a", "foo:bar", "a\\b", "a\u200Db", "a\nb", "src/../b", "b ".repeat(1200)]) {
      expectFailure(await service.queryReservation(exact, "snapshot_read", { path }), "INVALID_ARGUMENT");
    }
    for (const args of [{ limit: 0 }, { limit: 1.5 }, { offset: -1 }, { path: "src" }, { sha: "HEAD" }, { sha: "--all" }]) {
      expectFailure(await service.queryReservation(exact, "snapshot_log", args), "INVALID_ARGUMENT");
    }
    for (const query of ["", " ", "a\nb", "\0", "b".repeat(513)]) {
      expectFailure(await service.queryReservation(exact, "snapshot_search", { query }), "INVALID_ARGUMENT");
    }
    expectFailure(await service.queryReservation(exact, "snapshot_read", { path: "long.txt", sha: lease.source.commit }), "INVALID_ARGUMENT");
    expectFailure(await service.queryReservation(exact, "snapshot_list", {}, { signal: AbortSignal.abort() }), "ABORTED");
    await writeFile(join(lease.path, "mine"), "unrelated");
    expectFailure(await service.queryReservation(exact, "snapshot_list", {}), "SESSION_CONFLICT");
    expect(await readFile(join(lease.path, "mine"), "utf8")).toBe("unrelated");
  });

  test.each(["complete", "sparse", "named"])("keeps the original on-demand %s slot and commit across archive, restart and activation",
    { timeout: 90_000 }, async kind => {
    const { repositoryRoot: root, storageRoot } = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot, recycle: true });
    unwrap(await service.initialize());
    await git(root, ["config", "core.autocrlf", "false"]);
    const sparseProfile = kind === "sparse" ? await addSparseProfile(root, service) : undefined;
    const commit = (await git(root, ["rev-parse", "HEAD"])).trim();
    const sessionId = "snapshot", request = { sessionId, cwd: root, sourceRef: "main", onDemand: true, sparseProfile,
      ...(kind === "named" && { worktreeName: "fix-issue-321" }) };
    const { lease } = unwrap(await service.acquire(request));
    if (kind === "named") expect(lease.branch).toMatch(/^joko\/ephemeral\/fix-issue-321-[a-f0-9]{12}-[a-f0-9]{8}$/u);
    expect(lease.checkoutPending).toBe(true);
    const { id: leaseId, ...rest } = lease, exact = { ...rest, leaseId };
    const ref = "refs/joko/reservations/" + lease.id;
    expect((await git(root, ["rev-parse", ref])).trim()).toBe(commit);
    expect(await gitBranchExists(root, lease.branch)).toBe(false);
    expect(await readdir(lease.path)).toEqual([".git"]);
    expect((await git(root, ["worktree", "list", "--porcelain"])).match(/^worktree /gmu)).toHaveLength(1);
    expect(unwrap(await service.previewRemoval({ leaseId, sessionId }))).toEqual({ state: "active", gitOperation: false, dirty: false });
    expect(unwrap(await service.releaseExact(exact, { retainForRestore: true }))).toMatchObject({ status: "preserved" });
    service.dispose();
    await writeFile(join(root, "tracked.txt"), "main moved\n");
    await git(root, ["commit", "-am", "move the selected source"]);
    const recovered = new EphemeralWorktreeService({ storageRoot, recycle: true });
    unwrap(await recovered.initialize({ retainSessionIds: [sessionId] }));
    expect(recovered.snapshot().active).toEqual([lease]);
    expect(unwrap(await recovered.acquire(request))).toEqual({ existing: true, lease });
    unwrap(await recovered.verifyReservation(exact));
    expectFailure(await recovered.acquire({ ...request, onDemand: false }), "SESSION_CONFLICT");
    expectFailure(await recovered.activateReservation({ ...exact, sessionId: "another" }), "SESSION_CONFLICT");
    expectFailure(await recovered.activateReservation({ ...exact, checkoutPending: undefined }), "SESSION_CONFLICT");
    expectFailure(await recovered.activateReservation(exact, { signal: AbortSignal.abort() }), "ABORTED");
    expect(await readdir(lease.path)).toEqual([".git"]);
    const active = unwrap(await recovered.activateReservation(exact));
    const { checkoutPending: _pending, ...published } = lease;
    expect(active).toEqual(published);
    expect((await git(lease.path, ["rev-parse", "HEAD"])).trim()).toBe(commit);
    expect((await git(lease.path, ["branch", "--show-current"])).trim()).toBe(lease.branch);
    expect(await git(root, ["for-each-ref", "--format=%(refname)", ref])).toBe("");
    expect(await readFile(join(active.path, "tracked.txt"), "utf8")).toBe("initial\n");
    expect(await readFile(join(active.path, "src", "index.ts"), "utf8")).toBe("export const value = 1;\n");
    expect(await readFile(join(root, "tracked.txt"), "utf8")).toBe("main moved\n");
    if (sparseProfile) {
      expect((await git(active.path, ["sparse-checkout", "list"])).trim()).toBe("src");
      await expect(lstat(join(active.path, "other", "private.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    }
    expectFailure(await recovered.activateReservation(exact), "SESSION_CONFLICT");
    expectFailure(await recovered.releaseExact(exact), "SESSION_CONFLICT");
    expect(recovered.snapshot().active).toEqual([active]);
    expect(unwrap(await recovered.release(sessionId))).toMatchObject({ status: "destroyed" });
  });

  test.each(["contents", "directory", "marker", "pin", "branch"])("protects the original on-demand checkout against a changed %s",
    { timeout: 60_000 }, async changed => {
    const { root, repositoryRoot: cwd, storageRoot } = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    const { lease } = unwrap(await service.acquire({ sessionId: "guarded", cwd, onDemand: true }));
    const { id: leaseId, ...rest } = lease, exact = { ...rest, leaseId };
    const marker = join(lease.path, ".git"), original = await readFile(marker);
    const ref = "refs/joko/reservations/" + leaseId;
    if (changed === "contents") await writeFile(join(lease.path, "mine"), "do not remove");
    if (changed === "directory") {
      await rename(lease.path, join(root, "old"));
      await mkdir(lease.path);
      await writeFile(marker, original);
    }
    if (changed === "marker") await writeFile(marker, "unrelated");
    if (changed === "pin") {
      await git(cwd, ["commit", "--allow-empty", "-m", "unrelated"]);
      await git(cwd, ["update-ref", ref, "HEAD"]);
    }
    if (changed === "branch") await git(cwd, ["branch", lease.branch, "HEAD"]);
    expectFailure(await service.activateReservation(exact), "SESSION_CONFLICT");
    if (changed !== "branch") {
      expect((await service.releaseExact(exact)).ok).toBe(false);
      expect(await readFile(marker)).toEqual(changed === "marker" ? Buffer.from("unrelated") : original);
      if (changed === "contents") expect(await readFile(join(lease.path, "mine"), "utf8")).toBe("do not remove");
      if (changed === "pin") expect(await git(cwd, ["rev-parse", ref])).toBe(await git(cwd, ["rev-parse", "HEAD"]));
      service.dispose();
      const next = new EphemeralWorktreeService({ storageRoot });
      unwrap(await next.initialize({ retainSessionIds: [lease.sessionId] }));
      expect(next.snapshot()).toMatchObject({ active: [], residualCount: 1 });
      expect((await next.verifyReservation(exact)).ok).toBe(false);
    } else {
      expect(unwrap(await service.releaseExact(exact))).toMatchObject({ status: "destroyed" });
      expect(await gitBranchExists(cwd, lease.branch)).toBe(true);
      expect(await git(cwd, ["for-each-ref", "--format=%(refname)", ref])).toBe("");
    }
  });

  test("honors revocation after removing the on-demand marker and before writing the branch", { timeout: 60_000 }, async () => {
    const { repositoryRoot: cwd, storageRoot } = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot });
    const sessionId = "revoked";
    unwrap(await service.initialize());
    const { lease } = unwrap(await service.acquire({ sessionId, cwd, onDemand: true }));
    const { id: leaseId, ...rest } = lease, exact = { ...rest, leaseId };
    expectFailure(await service.activateReservation(exact, { assertCurrent: () => {
      if (!existsSync(join(lease.path, ".git"))) throw new WorktreeServiceError("ABORTED", "Owner revoked.");
    } }), "ABORTED");
    expect(await gitBranchExists(cwd, lease.branch)).toBe(false);
    expect(await readdir(lease.path)).toEqual([]);
    expect(service.snapshot().active).toEqual([]);
    service.dispose();
    const next = new EphemeralWorktreeService({ storageRoot });
    unwrap(await next.initialize({ retainSessionIds: [sessionId] }));
    expect(next.snapshot().active).toEqual([lease]);
    unwrap(await next.verifyReservation(exact));
    expect(await gitBranchExists(cwd, lease.branch)).toBe(false);
    expect(unwrap(await next.releaseExact(exact))).toMatchObject({ status: "destroyed" });
    expect(await git(cwd, ["for-each-ref", "refs/joko/reservations/"])).toBe("");
  });

  test.each(["before", "after"])("recovers an interrupted on-demand activation %s Git registered the checkout",
    { timeout: 60_000 }, async moment => {
    const { repositoryRoot: cwd, storageRoot } = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot });
    const sessionId = "crash-recovery";
    unwrap(await service.initialize());
    const { lease } = unwrap(await service.acquire({ sessionId, cwd, onDemand: true }));
    service.dispose();
    await rewriteOnlyEntry(storageRoot, entry => ({ ...entry,
      reservation: { ...entry["reservation"] as object, phase: "activating" } }));
    await unlink(join(lease.path, ".git"));
    if (moment === "after") await git(cwd, ["worktree", "add", "--no-track", "-b", lease.branch, lease.path, lease.source.commit]);
    const next = new EphemeralWorktreeService({ storageRoot });
    unwrap(await next.initialize({ retainSessionIds: [sessionId] }));
    const current = next.snapshot().active[0]!;
    expect(current).toMatchObject({ id: lease.id, source: lease.source, path: lease.path, branch: lease.branch });
    expect(current.checkoutPending).toBe(moment === "before" ? true : undefined);
    expect((await readdir(lease.path)).includes("tracked.txt")).toBe(moment === "after");
    expect(unwrap(await next.release(sessionId))).toMatchObject({ status: "destroyed" });
    expect(await git(cwd, ["for-each-ref", "refs/joko/reservations/"])).toBe("");
  });

  test.each(["clean", "dirty", "sparse", "sparse-dirty"] as const)("hibernates an exact live %s lease across restart without losing the index, checkout or private HEAD history",
    { timeout: 100_000 }, async kind => {
    const { repositoryRoot: root, storageRoot } = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot, recycle: true });
    unwrap(await service.initialize());
    await git(root, ["config", "core.autocrlf", "false"]);
    const dirty = kind.endsWith("dirty");
    const sparseProfile = kind.startsWith("sparse") ? await addSparseProfile(root, service) : undefined;
    const sessionId = "active-hibernation", request = { sessionId, cwd: root, sparseProfile };
    const { lease } = unwrap(await service.acquire(request));
    const { id: leaseId, ...rest } = lease, exact = { ...rest, leaseId };
    const head = (await git(lease.path, ["rev-parse", "HEAD"])).trim();
    const admin = (await git(lease.path, ["rev-parse", "--absolute-git-dir"])).trim();
    const files = ["logs/HEAD", "ORIG_HEAD", "FETCH_HEAD"];
    await writeFile(join(admin, "ORIG_HEAD"), head + "\n");
    await writeFile(join(admin, "FETCH_HEAD"), head + "\t\tbranch 'private-history' of local-fixture\n");
    const history = await Promise.all(files.map(name => readFile(join(admin, name))));
    const checkReferences = vi.fn(async () => true);
    const input = join(lease.path, "tracked.txt"), extra = join(lease.path, "src", "extra.bin");
    const binary = Buffer.from([255, 246, 0, 10, 50, 80]);
    if (dirty) {
      await writeFile(input, "staged\n");
      await git(lease.path, ["add", "tracked.txt"]);
      await writeFile(input, "unstaged\n");
      await writeFile(extra, binary);
      expectFailure(await service.hibernateExact(exact, { checkReferences, requireClean: true }), "SESSION_CONFLICT");
      expect(await readFile(extra)).toEqual(binary);
      expect(service.listRecycleStatus()).toEqual([]);
    }
    const before = await git(lease.path, ["status", "--porcelain=v1", "--untracked-files=all"]);
    const result = unwrap(await service.hibernateExact(exact, { checkReferences, requireClean: !dirty }));
    expect(result).toEqual({ snapshotHead: head, alreadyHibernated: false, dirtyArchived: dirty });
    expect(checkReferences.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(service.snapshot().active).toEqual([]);
    expect(service.isHibernatingExact(exact)).toBe(true);
    expect(service.isHibernatingExact({ ...exact, acquiredAt: exact.acquiredAt + 1 })).toBe(false);
    expect(service.listRecycleStatus()).toEqual([]);
    expect(existsSync(lease.path)).toBe(false);
    expect(await gitBranchExists(root, lease.branch)).toBe(true);
    expect(await git(root, ["stash", "list"])).toBe("");
    expect(await git(root, ["worktree", "list", "--porcelain"])).not.toContain(lease.branch);
    service.dispose();
    const reopened = new EphemeralWorktreeService({ storageRoot, recycle: true });
    unwrap(await reopened.initialize({ retainSessionIds: [sessionId] }));
    expectFailure(await reopened.acquire(request), "SESSION_CONFLICT");
    expect(existsSync(lease.path)).toBe(false);
    expect(unwrap(await reopened.hibernateExact(exact, { checkReferences }))).toEqual({ ...result, alreadyHibernated: true });
    if (dirty) expectFailure(await reopened.hibernateExact(exact, { checkReferences, requireClean: true }), "SESSION_CONFLICT");
    await git(root, ["gc", "--prune=now"]);
    const restored = unwrap(await reopened.acquire(request, { expectedLease: exact }));
    expect(reopened.isHibernatingExact(exact)).toBe(false);
    expect(restored.lease).toEqual(lease);
    expect(await git(lease.path, ["status", "--porcelain=v1", "--untracked-files=all"])).toBe(before);
    expect(await git(lease.path, ["rev-parse", "HEAD"])).toBe(head + "\n");
    const freshAdmin = (await git(lease.path, ["rev-parse", "--absolute-git-dir"])).trim();
    expect(await Promise.all(files.map(name => readFile(join(freshAdmin, name))))).toEqual(history);
    expect(existsSync(join(freshAdmin, "AUTO_MERGE"))).toBe(false);
    if (dirty) {
      expect(await readFile(input, "utf8")).toBe("unstaged\n");
      expect(await git(lease.path, ["show", ":tracked.txt"])).toBe("staged\n");
      expect(await readFile(extra)).toEqual(binary);
    }
    if (sparseProfile) expect(existsSync(join(lease.path, "other", "private.txt"))).toBe(false);
    expect(await git(root, ["for-each-ref", "--format=%(refname)", "refs/joko/worktree-snapshots", "refs/joko/worktree-operations"])).toBe("");
  });

  test("hibernation refuses a changed lease, active references, late writes, fresh activity and unsafe Git state without queuing a later release",
    { timeout: 100_000 }, async () => {
    const { repositoryRoot: root, storageRoot } = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot, recycle: true });
    unwrap(await service.initialize());
    const { lease } = unwrap(await service.acquire({ sessionId: "protected-hibernation", cwd: root }));
    const { id: leaseId, ...rest } = lease, exact = { ...rest, leaseId };
    const options = { checkReferences: async () => true };
    const assertKept = async () => {
      expectFailure(await service.hibernateExact(exact, options), "SESSION_CONFLICT");
      expect(service.snapshot().active).toEqual([lease]);
      expect(service.listRecycleStatus()).toEqual([]);
      expect(existsSync(join(lease.path, "tracked.txt"))).toBe(true);
    };
    expectFailure(await service.hibernateExact({ ...exact, acquiredAt: exact.acquiredAt + 1 }, options), "SESSION_CONFLICT");
    expectFailure(await service.hibernateExact(exact, { checkReferences: async () => false }), "SESSION_CONFLICT");
    expectFailure(await service.hibernateExact(exact, { ...options, lastFileActivityCutoff: Date.now() - 86_400_000 }), "SESSION_CONFLICT");
    const writer = new AbortController();
    const source = await acquireWorktreeSourceUse(lease.path, "writer-with-live-lease", writer);
    try {
      await assertKept();
      await source.verify();
      expect(writer.signal.aborted).toBe(false);
    } finally { await source.release({ writerRetired: true }); }
    const empty = join(lease.path, "private-empty");
    await mkdir(empty);
    await assertKept();
    await fs.rmdir(empty);
    if (process.platform !== "win32") {
      const directory = join(lease.path, "src");
      await fs.chmod(directory, 0o700);
      await assertKept();
      await fs.chmod(directory, 0o755);
    }
    const admin = (await git(lease.path, ["rev-parse", "--absolute-git-dir"])).trim();
    const head = (await git(lease.path, ["rev-parse", "HEAD"])).trim();
    for (const [file, value] of [
      [join(lease.path, ".worktree-keep"), "keep"], [join(lease.path, "bytes.ignored"), "hidden"],
      [join(admin, "MERGE_HEAD"), head + "\n"], [join(admin, "index.lock"), ""], [join(admin, "private-data"), "uncaptured"],
      [join(lease.path, ".gitattributes"), "*.txt filter=custom\n"], [join(lease.path, ".gitattributes"), "*.txt ident\n"]
    ] as const) {
      await writeFile(file, value);
      await assertKept();
      expect(await readFile(file, "utf8")).toBe(value);
      await unlink(file);
    }
    await git(lease.path, ["update-index", "--add", "--cacheinfo", "160000", head, "sub"]);
    await assertKept();
    await git(lease.path, ["update-index", "--force-remove", "sub"]);
    let checks = 0;
    const path = join(lease.path, "late.txt");
    expectFailure(await service.hibernateExact(exact, { requireClean: true, checkReferences: async () => {
      if (++checks === 2) await writeFile(path, "late");
      return true;
    } }), "SESSION_CONFLICT");
    expect(await readFile(path, "utf8")).toBe("late");
    expect(service.listRecycleStatus()).toEqual([]);
    expect(unwrap(await service.previewRemoval({ sessionId: lease.sessionId, leaseId }))).toEqual({ state: "active", gitOperation: false, dirty: true });
  });

  test("hibernation losing authority after the index reset recovers every file without retrying removal", { timeout: 90_000 }, async () => {
    const { repositoryRoot: cwd, storageRoot } = await createRepositoryFixture();
    await git(cwd, ["config", "core.autocrlf", "false"]);
    const request = { sessionId: "late-hibernation", cwd };
    const service = new EphemeralWorktreeService({ storageRoot, recycle: true });
    unwrap(await service.initialize());
    const { lease } = unwrap(await service.acquire(request));
    const { id: leaseId, ...rest } = lease, exact = { ...rest, leaseId };
    const extra = join(lease.path, "extra.txt"), tracked = join(lease.path, "tracked.txt");
    await writeFile(extra, "local\n");
    await writeFile(tracked, "staged\n");
    await git(lease.path, ["add", "tracked.txt"]);
    await writeFile(tracked, "visible\n");
    let revoked = false;
    expectFailure(await service.hibernateExact(exact, { checkReferences: async () => {
      revoked = !existsSync(extra);
      return !revoked;
    } }), "SESSION_CONFLICT");
    expect(revoked).toBe(true);
    expect(await readFile(tracked, "utf8")).toBe("initial\n");
    expect(service.listRecycleStatus()).toEqual([]);
    expect(service.isHibernatingExact(exact)).toBe(true);
    expectFailure(await service.acquire(request, { expectedLease: exact, checkRestoreReferences: async () => "in-use" }), "SESSION_CONFLICT");
    expect(existsSync(extra)).toBe(false);
    expect(unwrap(await service.acquire(request, { expectedLease: exact, checkRestoreReferences: async () => "clear" })).lease).toEqual(lease);
    expect(await readFile(extra, "utf8")).toBe("local\n");
    expect(await readFile(tracked, "utf8")).toBe("visible\n");
    expect(await git(lease.path, ["show", ":tracked.txt"])).toBe("staged\n");
    expect(service.isHibernatingExact(exact)).toBe(false);
    expect(service.listRecycleStatus()).toEqual([]);
  });

  test("hibernates a Git LFS checkout offline with distinct staged, working and untracked bytes", { timeout: 100_000 }, async () => {
    const { storageRoot, root, repositoryRoot, payload, media } = await createLfsFixture();
    const request = { sessionId: "hibernate-lfs", cwd: repositoryRoot };
    const service = new EphemeralWorktreeService({ storageRoot, recycle: true });
    unwrap(await service.initialize());
    const { lease } = unwrap(await service.acquire(request));
    const { id: leaseId, ...rest } = lease, exact = { ...rest, leaseId };
    const input = join(lease.path, "tracked.bin"), extra = join(lease.path, "untracked.bin");
    const edits = Buffer.from([8, 0, 9, 254, 1, 0]);
    await writeFile(input, Buffer.from([1, 4, 8, 12, 0, 129]));
    await git(lease.path, ["add", "tracked.bin"]);
    const index = await git(lease.path, ["show", ":tracked.bin"]);
    expect(index).toContain("oid sha256:");
    await writeFile(input, edits);
    await writeFile(extra, payload);
    expect(unwrap(await service.hibernateExact(exact, { checkReferences: async () => true }))).toMatchObject({ dirtyArchived: true });
    service.dispose();
    await rename(media, join(root, "offline"));
    const restarted = new EphemeralWorktreeService({ storageRoot, recycle: true });
    unwrap(await restarted.initialize({ retainSessionIds: [request.sessionId] }));
    expect(existsSync(lease.path)).toBe(false);
    expect(unwrap(await restarted.acquire(request, { expectedLease: exact })).lease.id).toBe(leaseId);
    expect(await git(lease.path, ["show", ":tracked.bin"])).toBe(index);
    expect(await readFile(input)).toEqual(edits);
    expect(await readFile(extra)).toEqual(payload);
    expect(await git(lease.path, ["status", "--porcelain"])).toContain("MM tracked.bin");
  });

  test("hibernation recognizes only its own interrupted worktree registration and never replaces an intervening Git lock",
    { timeout: 95_000 }, async () => {
    const { repositoryRoot: cwd, storageRoot } = await createRepositoryFixture();
    await git(cwd, ["config", "core.autocrlf", "false"]);
    const request = { sessionId: "interrupted-registration", cwd };
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    const { lease } = unwrap(await service.acquire(request));
    const { id: leaseId, ...rest } = lease, exact = { ...rest, leaseId };
    const admin = async () => (await git(lease.path, ["rev-parse", "--absolute-git-dir"])).trim();
    const log = await readFile(join(await admin(), "logs/HEAD"));
    unwrap(await service.hibernateExact(exact, { checkReferences: async () => true }));
    expectFailure(await service.acquire(request, { expectedLease: exact,
      checkRestoreReferences: async () => existsSync(lease.path) ? "in-use" : "clear" }), "SESSION_CONFLICT");
    const lock = join(await admin(), "locked");
    const original = await readFile(lock);
    expect(original.toString()).toContain(leaseId);
    expect(existsSync(join(lease.path, "tracked.txt"))).toBe(false);
    service.dispose();
    const reopened = new EphemeralWorktreeService({ storageRoot });
    unwrap(await reopened.initialize({ retainSessionIds: [request.sessionId] }));
    await writeFile(lock, "Owner is here\n");
    expectFailure(await reopened.acquire(request, { expectedLease: exact }), "SESSION_CONFLICT");
    expect(await readFile(lock, "utf8")).toBe("Owner is here\n");
    expect(existsSync(join(lease.path, "tracked.txt"))).toBe(false);
    await writeFile(lock, original);
    expect(unwrap(await reopened.acquire(request, { expectedLease: exact })).lease).toEqual(lease);
    expect(existsSync(lock)).toBe(false);
    expect(await readFile(join(await admin(), "logs/HEAD"))).toEqual(log);
    expect(await readFile(join(lease.path, "tracked.txt"), "utf8")).toBe("initial\n");
    reopened.dispose();
  });

  test("hibernation resumes a cancelled wake between tracked edits and the original index without merging a late write",
    { timeout: 100_000 }, async () => {
    const { repositoryRoot: cwd, storageRoot } = await createRepositoryFixture();
    await git(cwd, ["config", "core.autocrlf", "false"]);
    const request = { sessionId: "interrupted-wake", cwd };
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    const { lease } = unwrap(await service.acquire(request));
    const { id: leaseId, ...rest } = lease, exact = { ...rest, leaseId };
    const path = lease.path, tracked = join(path, "tracked.txt"), extra = join(path, "again.txt");
    await writeFile(tracked, "original index\n");
    await git(path, ["add", "tracked.txt"]);
    await writeFile(tracked, "original working copy\n");
    await writeFile(extra, "private note\n");
    const adminFile = async (name: string) => join((await git(path, ["rev-parse", "--absolute-git-dir"])).trim(), name);
    const history = await readFile(await adminFile("logs/HEAD"));
    unwrap(await service.hibernateExact(exact, { checkReferences: async () => true }));
    const controller = new AbortController();
    const first = await service.acquire(request, { expectedLease: exact, signal: controller.signal, assertCurrent: () => {
      if (existsSync(tracked) && readFileSync(tracked, "utf8") === "original working copy\n") controller.abort();
    } });
    expect(controller.signal.aborted).toBe(true);
    expectFailure(first, "ABORTED");
    expect(service.isHibernatingExact(exact)).toBe(true);
    expect(existsSync(extra)).toBe(false);
    service.dispose();
    const reopened = new EphemeralWorktreeService({ storageRoot });
    unwrap(await reopened.initialize({ retainSessionIds: [request.sessionId] }));
    await writeFile(extra, "new untracked note\n");
    expectFailure(await reopened.acquire(request, { expectedLease: exact }), "SESSION_CONFLICT");
    expect(await readFile(extra, "utf8")).toBe("new untracked note\n");
    await unlink(extra);
    const recovered = unwrap(await reopened.acquire(request, { expectedLease: exact }));
    expect(recovered.lease).toEqual(lease);
    expect(await readFile(tracked, "utf8")).toBe("original working copy\n");
    expect(await git(path, ["show", ":tracked.txt"])).toBe("original index\n");
    expect(await readFile(extra, "utf8")).toBe("private note\n");
    expect(await readFile(await adminFile("logs/HEAD"))).toEqual(history);
    expect(existsSync(await adminFile("AUTO_MERGE"))).toBe(false);
    reopened.dispose();
  });

  test("hibernation fences private history tampering before claiming success or restoring a checkout", { timeout: 70_000 }, async () => {
    const { repositoryRoot: root, storageRoot } = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot, recycle: true });
    unwrap(await service.initialize());
    const request = { sessionId: "protected-reflog", cwd: root };
    const { lease } = unwrap(await service.acquire(request));
    const { id: leaseId, ...rest } = lease, exact = { ...rest, leaseId };
    const options = { checkReferences: async () => true };
    unwrap(await service.hibernateExact(exact, options));
    const ref = "refs/joko/worktree-operations/hibernate-" + leaseId;
    const pin = (await git(root, ["rev-parse", ref])).trim();
    await git(root, ["update-ref", "-d", ref, pin]);
    expectFailure(await service.hibernateExact(exact, options), "SESSION_CONFLICT");
    expectFailure(await service.acquire(request, { expectedLease: exact }), "SESSION_CONFLICT");
    expect(existsSync(lease.path)).toBe(false);
    await git(root, ["update-ref", ref, pin]);
    expect(unwrap(await service.acquire(request, { expectedLease: exact })).lease.id).toBe(leaseId);
  });

  test("lists sparse profiles from a bounded repository configuration and falls back to tracked files only for sparse roots", { timeout: 40_000 }, async () => {
    const { repositoryRoot: root, storageRoot } = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    expect(unwrap(await service.listSparseProfiles(root))).toEqual({ profiles: [] });
    await mkdir(join(root, ".joko"));
    await mkdir(join(root, "configs"));
    const file = join(root, ".joko", "worktree-profiles.json");
    const delegated = join(root, "configs", "scopes.json");
    await writeFile(delegated, JSON.stringify({ profiles: {
      src: { sparse_paths: ["old"] }, shared: { sparse_paths: ["modules\\shared"] }, hidden: { sparse_paths: ["tools"] }
    } }));
    const config = {
      schema_version: 1, profiles_file: "configs/scopes.json", default_profile: "src", exclude_profiles: ["hidden"],
      profiles: {
        src: { sparse_paths: ["src", "src/"], label: " Source ", summary: " Code only ", lfs_exclude: ["*"] },
        "bad id": { sparse_paths: ["src"] }, parent: { sparse_paths: ["../src"] }, args: { sparse_paths: ["--stdin"] },
        git: { sparse_paths: [".git/config"] }, unsafe: { sparse_paths: ["src"], lfs_include: ["a,b"] },
        glob: { sparse_mode: "non-cone", sparse_paths: ["*"] }
      }
    };
    await writeFile(file, JSON.stringify(config));
    const catalog = unwrap(await service.listSparseProfiles(root));
    expect(catalog).toEqual({ defaultProfile: "src", profiles: [
      { id: "src", label: "Source", summary: "Code only", pathCount: 1, revision: expect.any(String) },
      { id: "shared", pathCount: 1, revision: expect.any(String) }
    ] });
    await git(root, ["add", "."]); await git(root, ["commit", "-m", "worktree scopes"]);
    await unlink(delegated);
    expect(unwrap(await service.listSparseProfiles(root)).profiles.map(item => item.id)).toEqual(["src"]);
    await git(root, ["restore", "--", "configs"]);
    await git(root, ["sparse-checkout", "set", "--cone", "src"]);
    expect(existsSync(file)).toBe(false);
    expect(unwrap(await service.listSparseProfiles(root))).toEqual(catalog);
    await git(root, ["sparse-checkout", "disable"]);
    for (const invalid of [{ ...config, profiles_file: "../outside.json" }, { ...config, schema_version: 2 }]) {
      await writeFile(file, JSON.stringify(invalid));
      expectFailure(await service.listSparseProfiles(root), "REPOSITORY_UNSAFE");
    }
    await writeFile(file, JSON.stringify(config));
    await unlink(delegated);
    await writeFile(join(root, "link-source.json"), JSON.stringify({ profiles: {} }));
    await link(join(root, "link-source.json"), delegated);
    expectFailure(await service.listSparseProfiles(root), "REPOSITORY_UNSAFE");
    await unlink(delegated);
    await unlink(file);
    await rename(join(root, ".joko"), join(root, "moved"));
    await symlink(join(root, "moved"), join(root, ".joko"), process.platform === "win32" ? "junction" : "dir");
    expectFailure(await service.listSparseProfiles(root), "REPOSITORY_UNSAFE");
    await unlink(join(root, ".joko"));
    await rename(join(root, "moved"), join(root, ".joko"));
    await writeFile(file, " ".repeat(512 * 1024 + 1));
    expectFailure(await service.listSparseProfiles(root), "REPOSITORY_UNSAFE");
    service.dispose();
  });

  test.each(["empty", "configured", "hook", "edited"] as const)(
    "cancels a sparse profile checkout without removing new work at the %s boundary", { timeout: 40_000 }, async stage => {
      const { repositoryRoot: root, storageRoot } = await createRepositoryFixture();
      const service = new EphemeralWorktreeService({ storageRoot });
      unwrap(await service.initialize());
      const sparseProfile = await addSparseProfile(root, service);
      const original = gitCommands.runGit;
      let slot = "", branch = "";
      const wrapped = vi.spyOn(gitCommands, "runGit").mockImplementation(async (args, cwd, control, options) => {
        const result = await original(args, cwd, control, options);
        if (args.includes("--no-checkout")) {
          slot = args[args.indexOf("-b") + 2]!;
          branch = args[args.indexOf("-b") + 1]!;
        }
        if (stage === "empty" ? args.includes("--no-checkout") : stage === "configured"
          ? args.includes("sparse-checkout") && args.includes("--cone") : args.includes("post-checkout")) {
          if (stage === "edited") await writeFile(join(slot, "tracked.txt"), "keep this edit\n");
          throw new WorktreeServiceError("ABORTED", "Test checkout was interrupted.");
        }
        return result;
      });
      try {
        expectFailure(await service.acquire({ sessionId: "cancel-sparse", cwd: root, sparseProfile }), "ABORTED");
        expect(slot).not.toBe("");
        expect(existsSync(slot)).toBe(stage === "edited");
        expect(await gitBranchExists(root, branch)).toBe(stage === "edited");
        expect(service.snapshot().residualCount).toBe(stage === "edited" ? 1 : 0);
        if (stage === "edited") expect(await readFile(join(slot, "tracked.txt"), "utf8")).toBe("keep this edit\n");
      } finally { wrapped.mockRestore(); service.dispose(); }
    }
  );

  test("checks out long paths in a sparse profile without changing siblings or the primary worktree", { timeout: 55_000 }, async () => {
    const { repositoryRoot: cwd, storageRoot } = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    const sparseProfile = await addSparseProfile(cwd, service);
    const padding = "a".repeat(Math.max(1, 245 - join(cwd, "src", "long.txt").length));
    const marker = join("src", padding, "long.txt");
    await mkdir(join(cwd, "src", padding));
    await writeFile(join(cwd, marker), "long path");
    await git(cwd, ["-c", "core.longpaths=true", "add", "src"]);
    await git(cwd, ["-c", "core.longpaths=true", "commit", "-m", "long"]);
    const sibling = join(dirname(cwd), "sibling");
    await git(cwd, ["worktree", "add", "-b", "sibling", sibling]);
    await git(cwd, ["config", "--local", "core.worktree", cwd]);
    const { lease } = unwrap(await service.acquire({ sessionId: "long-path", cwd, sparseProfile }));
    expect(join(lease.path, marker).length).toBeGreaterThan(260);
    expect(await readFile(join(lease.path, marker), "utf8")).toBe("long path");
    expect(existsSync(join(lease.path, "other"))).toBe(false);
    for (const root of [cwd, sibling, lease.path]) {
      expect(await realpath((await git(root, ["rev-parse", "--show-toplevel"])).trim())).toBe(await realpath(root));
      expect((await git(root, ["config", "--show-scope", "--list"])).split(/\r?\n/u)
        .filter(line => /^(?:worktree|local)\s+core\.longpaths=/iu.test(line))).toEqual([]);
    }
    expect(existsSync(join(sibling, "other", "private.txt"))).toBe(true);
    expect(unwrap(await service.release(lease.sessionId, { retainForRestore: true })).pathRemoved).toBe(true);
    service.dispose();
  });

  test("pools an unchanged sparse profile only for its exact scope and discards a cancelled lease", { timeout: 70_000 }, async () => {
    const { repositoryRoot: cwd, storageRoot } = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    const sparseProfile = await addSparseProfile(cwd, service);
    const pool = new ProvisionalWorktreePool({ service });
    const first = unwrap(await pool.acquire({ sessionId: "scoped-pool", cwd, sparseProfile })).lease;
    expect((await pool.releaseProvisional(first, { parkForReuse: true })).status).toBe("pooled");
    const full = unwrap(await pool.acquire({ sessionId: "complete", cwd })).lease;
    expect(full.path).not.toBe(first.path);
    expect(existsSync(join(full.path, "other"))).toBe(true);
    const result = await pool.acquire({ sessionId: "next-scope", cwd, sparseProfile });
    const next = unwrap(result).lease;
    expect(result.reusedFromPool).toBe(true);
    expect(next.path).toBe(first.path);
    expect(next.id).not.toBe(first.id);
    expect(existsSync(join(next.path, "other"))).toBe(false);
    expect(await pool.releaseProvisional(next)).toEqual({ status: "discarded", branchDeleted: true });
    expect(existsSync(next.path)).toBe(false);
    expect(await gitBranchExists(cwd, next.branch)).toBe(false);
    service.dispose();
  });

  test("keeps an inherited cone without a named sparse profile and refuses a changed base scope on restore", { timeout: 60_000 }, async () => {
    const { repositoryRoot: cwd, storageRoot } = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    await addSparseProfile(cwd, service);
    await git(cwd, ["sparse-checkout", "set", "--cone", "src"]);
    const request = { sessionId: "inherited", cwd };
    const { lease } = unwrap(await service.acquire(request));
    expect(existsSync(join(lease.path, "src", "index.ts"))).toBe(true);
    expect(existsSync(join(lease.path, "other"))).toBe(false);
    expect(unwrap(await service.release(request.sessionId, { retainForRestore: true })).pathRemoved).toBe(true);
    await git(cwd, ["sparse-checkout", "disable"]);
    expectFailure(await service.acquire(request), "SESSION_CONFLICT");
    expect(existsSync(lease.path)).toBe(false);
    await git(cwd, ["sparse-checkout", "set", "--cone", "src"]);
    expect(unwrap(await service.acquire(request)).lease.id).toBe(lease.id);
    expect(existsSync(join(lease.path, "other"))).toBe(false);
    service.dispose();
  });

  test("never replaces a missing or mismatched sparse profile lease when restoring a Session", { timeout: 40_000 }, async () => {
    const { repositoryRoot: cwd, storageRoot } = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    const sparseProfile = await addSparseProfile(cwd, service);
    const sessionId = "restore-original";
    const { lease } = unwrap(await service.acquire({ sessionId, cwd, sparseProfile }));
    const { id: leaseId, ...binding } = lease;
    const expectedLease = { leaseId, ...binding };
    unwrap(await service.release(sessionId, { retainForRestore: true }));
    const { sparseProfile: _scope, ...full } = lease.source;
    expectFailure(await service.acquire({ sessionId, cwd }, { expectedLease: { ...expectedLease, source: full } }), "SESSION_CONFLICT");
    expect(existsSync(lease.path)).toBe(false);
    expect(unwrap(await service.acquire({ sessionId, cwd }, { expectedLease })).lease.id).toBe(leaseId);
    unwrap(await service.releaseExact(expectedLease));
    const listing = await git(cwd, ["worktree", "list", "--porcelain"]);
    expectFailure(await service.acquire({ sessionId, cwd }, { expectedLease }), "SESSION_CONFLICT");
    expect(await git(cwd, ["worktree", "list", "--porcelain"])).toBe(listing);
    expect(service.snapshot().active).toEqual([]);
    service.dispose();
  });

  test("retries an interrupted sparse profile restore and preserves hidden edits and a changed cone", { timeout: 60_000 }, async () => {
    const { repositoryRoot: cwd, storageRoot } = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    const sparseProfile = await addSparseProfile(cwd, service);
    const request = { sessionId: "scoped-restore", cwd, sparseProfile };
    const { lease } = unwrap(await service.acquire(request));
    expect(unwrap(await service.release(request.sessionId, { retainForRestore: true })).pathRemoved).toBe(true);
    const original = gitCommands.runGit;
    const wrapped = vi.spyOn(gitCommands, "runGit").mockImplementation(async (args, path, control, options) => {
      const result = await original(args, path, control, options);
      if (args.includes("--no-checkout")) throw new WorktreeServiceError("ABORTED", "Test restore was interrupted.");
      return result;
    });
    try { expectFailure(await service.acquire(request), "ABORTED"); } finally { wrapped.mockRestore(); }
    expect(await readdir(lease.path)).toEqual([".git"]);
    expect(unwrap(await service.acquire(request)).lease.id).toBe(lease.id);
    expect(existsSync(join(lease.path, "other"))).toBe(false);
    await git(lease.path, ["update-index", "--skip-worktree", "src/index.ts"]);
    await writeFile(join(lease.path, "src", "index.ts"), "hidden edit\n");
    expectFailure(await service.parkLease(lease, "owner"), "SESSION_CONFLICT");
    expect(await readFile(join(lease.path, "src", "index.ts"), "utf8")).toBe("hidden edit\n");
    await git(lease.path, ["update-index", "--no-skip-worktree", "src/index.ts"]);
    await git(lease.path, ["sparse-checkout", "add", "other"]);
    expectFailure(await service.acquire(request), "SESSION_CONFLICT");
    expectFailure(await service.release(request.sessionId, { retainForRestore: true }), "SESSION_CONFLICT");
    expect(await readFile(join(lease.path, "src", "index.ts"), "utf8")).toBe("hidden edit\n");
    service.dispose();
  });

  test("keeps a sparse profile across dirty archive, restart and derivation without broadening the checkout", { timeout: 70_000 }, async () => {
    const { repositoryRoot: root, storageRoot } = await createRepositoryFixture();
    await mkdir(join(root, ".joko"));
    await mkdir(join(root, "other"));
    await writeFile(join(root, "other", "private.txt"), "not requested\n");
    const file = join(root, ".joko", "worktree-profiles.json");
    const configure = (path: string) => writeFile(file, JSON.stringify({ default_profile: "code",
      profiles: { code: { sparse_paths: [path], lfs_exclude: ["*"] } } }));
    await configure("src");
    await git(root, ["add", "."]); await git(root, ["commit", "-m", "two scopes"]);
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    const { id, revision } = unwrap(await service.listSparseProfiles(root)).profiles[0]!;
    const sparseProfile = { id, revision };
    const request = { sessionId: "sparse", cwd: root, sparseProfile };
    await configure("other");
    expectFailure(await service.acquire(request), "SESSION_CONFLICT");
    expect(unwrap(await service.listSources(root)).filter(source => source.name.includes("sparse"))).toEqual([]);
    await configure("src");
    const { lease } = unwrap(await service.acquire(request));
    expect(lease.source.sparseProfile).toEqual(sparseProfile);
    expect(existsSync(join(lease.path, "tracked.txt"))).toBe(true);
    expect(existsSync(join(lease.path, "src", "index.ts"))).toBe(true);
    expect(existsSync(join(lease.path, "other"))).toBe(false);
    expect((await git(lease.path, ["config", "--worktree", "--get", "lfs.fetchexclude"])).trim()).toBe("*");
    expect((await git(lease.path, ["config", "--worktree", "--get", "joko.worktreeSparseProfile"])).trim()).toBe("code");
    expect(await git(root, ["config", "--local", "--list"])).not.toContain("lfs.fetchexclude");
    expect(existsSync(join(root, "other", "private.txt"))).toBe(true);
    const { id: leaseId, source: { sparseProfile: _selection, ...fullSource }, ...owner } = lease;
    expectFailure(await service.releaseExact({ ...owner, leaseId, source: fullSource }), "SESSION_CONFLICT");
    const sourceFile = join(lease.path, "src", "index.ts");
    await writeFile(sourceFile, "staged\n"); await git(lease.path, ["add", "src/index.ts"]);
    await writeFile(sourceFile, "unstaged\n");
    expect(unwrap(await service.release(request.sessionId, { retainForRestore: true }))).toMatchObject({ status: "preserved", pathRemoved: true });
    service.dispose();
    const recovered = new EphemeralWorktreeService({ storageRoot });
    unwrap(await recovered.initialize({ preserveSessionIds: [request.sessionId] }));
    await unlink(file);
    expectFailure(await recovered.acquire({ sessionId: request.sessionId, cwd: root }), "SESSION_CONFLICT");
    expect(existsSync(lease.path)).toBe(false);
    await configure("other");
    expectFailure(await recovered.acquire(request), "SESSION_CONFLICT");
    expect(existsSync(lease.path)).toBe(false);
    await configure("src");
    const restored = unwrap(await recovered.acquire({ sessionId: request.sessionId, cwd: root }));
    expect(restored).toMatchObject({ existing: true, lease: { id: lease.id, source: { sparseProfile } } });
    const derived = unwrap(await recovered.derive({ sessionId: "sparse-copy", sourceSessionId: request.sessionId, sourceLeaseId: lease.id }));
    for (const selected of [restored.lease, derived.lease]) {
      expect(selected.source.sparseProfile).toEqual(sparseProfile);
      expect((await git(selected.path, ["show", ":src/index.ts"])).trim()).toBe("staged");
      expect((await readFile(join(selected.path, "src", "index.ts"), "utf8")).trim()).toBe("unstaged");
      expect(existsSync(join(selected.path, "other"))).toBe(false);
    }
    const full = unwrap(await recovered.acquire({ sessionId: "full", cwd: root }));
    expect(existsSync(join(full.lease.path, "other", "private.txt"))).toBe(true);
    expect(full.lease.source.sparseProfile).toBeUndefined();
    recovered.dispose();
  });

  test("copies both local include conventions and restores captured edits before refreshing files", { timeout: 40_000 }, async () => {
    const fixture = await createRepositoryFixture();
    await writeFile(join(fixture.repositoryRoot, ".worktreeinclude"), "# local files\n*.ignored\n!excluded.ignored\n*.ignored\n!excluded.ignored\n!extra.ignored\ntracked.txt\n");
    await writeFile(join(fixture.repositoryRoot, ".jokoworktreeinclude"), "extra.ignored\n");
    await git(fixture.repositoryRoot, ["add", ".worktreeinclude", ".jokoworktreeinclude"]);
    await git(fixture.repositoryRoot, ["commit", "-m", "configure local include files"]);
    await writeFile(join(fixture.repositoryRoot, "config.ignored"), "original local config\n");
    await writeFile(join(fixture.repositoryRoot, "extra.ignored"), "selected by independent rules\n");
    await writeFile(join(fixture.repositoryRoot, "excluded.ignored"), "excluded\n");
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const checkout = unwrap(await service.acquire({ sessionId: "include-source", cwd: fixture.repositoryRoot }));
    expect(await readFile(join(checkout.lease.path, "config.ignored"), "utf8")).toBe("original local config\n");
    expect(await readFile(join(checkout.lease.path, "extra.ignored"), "utf8")).toBe("selected by independent rules\n");
    await expect(lstat(join(checkout.lease.path, "excluded.ignored"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readFile(join(checkout.lease.path, "tracked.txt"), "utf8")).trim()).toBe("initial");
    await writeFile(join(checkout.lease.path, "config.ignored"), "edited in isolated checkout\n");
    const archived = unwrap(await service.release("include-source", { retainForRestore: true }));
    expect(archived).toMatchObject({ reason: "restorable", pathRemoved: true });
    await writeFile(join(fixture.repositoryRoot, "config.ignored"), "new source config\n");
    const restored = unwrap(await service.acquire({ sessionId: "include-source", cwd: fixture.repositoryRoot }));
    expect((await readFile(join(restored.lease.path, "config.ignored"), "utf8")).replaceAll("\r\n", "\n")).toBe("edited in isolated checkout\n");
    expect(await git(restored.lease.path, ["diff", "--cached", "--name-only"])).toBe("");
    const derived = unwrap(await service.derive({ sessionId: "include-copy", sourceSessionId: "include-source", sourceLeaseId: restored.lease.id }));
    expect((await readFile(join(derived.lease.path, "config.ignored"), "utf8")).replaceAll("\r\n", "\n")).toBe("edited in isolated checkout\n");
    service.dispose();
  });

  test("retains the exact checkout behind a Product reference guard across reopen until its last reference retires", { timeout: 40_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot, recycle: true });
    unwrap(await service.initialize());
    const checkout = unwrap(await service.acquire({ sessionId: "guarded-source", cwd: fixture.repositoryRoot }));
    let referenced = true;
    const guard = async (lease: { readonly id: string }): Promise<boolean> => {
      expect(lease.id).toBe(checkout.lease.id); return !referenced;
    };
    expect(unwrap(await service.release("guarded-source", { retainForRestore: true }, guard)))
      .toMatchObject({ status: "preserved", reason: "in_use", pathRemoved: false });
    const pending = service.listRecycleStatus()[0]!;
    expect(pending).toMatchObject({ id: checkout.lease.id, state: "waiting", reason: "in_use", retainForRestore: true });
    expect((await lstat(checkout.lease.path)).isDirectory()).toBe(true);
    // A rejected Product guard has not captured an archive, so the original
    // physical lease must remain active rather than claim a preserved snapshot.
    expect(service.snapshot().active).toEqual([checkout.lease]);
    service.dispose();
    const reopened = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot, recycle: true });
    try {
      unwrap(await reopened.initialize({ deferRecycle: true, preserveSessionIds: ["guarded-source"] }));
      expect(reopened.snapshot().active).toEqual([checkout.lease]);
      const unknown = await reopened.retryRecycle(pending, async () => { throw new Error("Reference owner is unavailable"); });
      expect(unknown.ok).toBe(false);
      expect((await lstat(checkout.lease.path)).isDirectory()).toBe(true);
      expect(unwrap(await reopened.retryRecycle(pending, guard))).toMatchObject({ reason: "in_use", pathRemoved: false });
      expect((await lstat(checkout.lease.path)).isDirectory()).toBe(true);
      referenced = false;
      expect(unwrap(await reopened.retryRecycle(pending, guard))).toMatchObject({ status: "preserved", reason: "restorable", pathRemoved: true });
      await expect(lstat(checkout.lease.path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(reopened.snapshot().active).toEqual([]);
      expect(reopened.listRecycleStatus()).toEqual([]);
    } finally { reopened.dispose(); }
  });

  test.each(["fresh", "interrupted"] as const)("releases a %s checkout when the OS temporary directory is an alias", { timeout: 30_000 }, async state => {
    const fixture = await createRepositoryFixture();
    const physical = join(fixture.root, "physical-temp");
    const alias = join(fixture.root, "temp-alias");
    await mkdir(physical);
    await symlink(physical, alias, process.platform === "win32" ? "junction" : "dir");
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    try {
      unwrap(await service.initialize());
      const { lease } = unwrap(await service.acquire({ sessionId: "temp-alias", cwd: fixture.repositoryRoot }));
      for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, alias);
      expect(tmpdir()).toBe(alias);
      if (state === "interrupted") {
        const lockNames = await withWorktreeSourceLock(lease.path, () => readdir(physical));
        expect(lockNames).toHaveLength(1);
        expect(lockNames[0]).toMatch(/^joko-worktree-\d+-[0-9a-f]{64}\.lock$/u);
        // Older versions could stop after creating this directory, before publishing owner.json.
        await mkdir(join(physical, lockNames[0]!), { mode: 0o700 });
      }
      expect(unwrap(await service.release("temp-alias"))).toMatchObject({ status: "destroyed", pathRemoved: true });
      await expect(lstat(lease.path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(physical)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      service.dispose();
    }
  });

  test("serializes concurrent resource lock publications for the same checkout", { timeout: 30_000 }, async () => {
    const root = await createTemporaryRoot();
    let active = 0, completed = 0;
    for (let round = 0; round < 16; round++) {
      await Promise.all(Array.from({ length: 8 }, () => withWorktreeSourceLock(root, async () => {
        active += 1;
        try {
          expect(active).toBe(1);
          await new Promise(resolveWait => setTimeout(resolveWait, 5));
          expect(active).toBe(1);
          completed++;
        } finally { active -= 1; }
      })));
    }
    expect(completed).toBe(128);
  });

  test("recovers an exact dead short-lock owner when a legacy gate is left behind", async () => {
    const root = await createTemporaryRoot();
    const temporary = join(root, "locks");
    await mkdir(temporary);
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, temporary);
    try {
      const { directory, name, record } = await withWorktreeSourceLock(root, async () => {
        const [lock] = await readdir(temporary);
        const directory = join(temporary, lock!);
        const [name] = await readdir(directory);
        const record = JSON.parse(await readFile(join(directory, name!), "utf8")) as { readonly nonce: string; readonly format: number };
        expect(name).toBe(`owner-${record.nonce}.json`);
        return { directory, name: name!, record };
      });
      const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      const pid = child.pid;
      await new Promise<void>((complete, fail) => {
        child.once("error", fail);
        child.once("exit", code => code === 0 ? complete() : fail(new Error("The test child failed to exit normally.")));
      });
      expect(pid).toBeDefined();
      await mkdir(`${directory}.reclaim`);
      await mkdir(directory);
      await writeFile(join(directory, name), JSON.stringify({ ...record, pid }));

      await expect(withWorktreeSourceLock(root, async () => (await readdir(directory))[0])).resolves.not.toBe(name);
      await expect(lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { vi.unstubAllEnvs(); }
  });

  test("persists exact recycle controls without charging native and source writer waits", { timeout: 40_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot, recycle: true });
    unwrap(await service.initialize());
    const checkout = unwrap(await service.acquire({ sessionId: "recycle-source", cwd: fixture.repositoryRoot }));
    const source = await acquireWorktreeSourceUse(checkout.lease.path, "recycle-build", new AbortController());
    expect(unwrap(await service.release("recycle-source", { retainForRestore: true })))
      .toMatchObject({ status: "preserved", reason: "in_use", pathRemoved: false });
    const pending = service.listRecycleStatus()[0]!;
    expect(pending).toMatchObject({ id: checkout.lease.id, state: "waiting", reason: "in_use", failures: 0 });
    const statePath = join(fixture.storageRoot, "state.json");
    const before = await readFile(statePath, "utf8");
    let entered!: () => void, releaseLock!: () => void, admitted!: () => void;
    const locked = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { releaseLock = resolve; });
    const started = new Promise<void>(resolve => { admitted = resolve; });
    const lock = withWorktreeSourceLock(checkout.lease.path, async () => { entered(); await held; });
    await locked;
    let retired = false;
    const keep = service.controlRecycle({ id: pending.id, generation: pending.generation, action: "keep" }, undefined, () => {
      if (retired) throw new WorktreeServiceError("ABORTED", "The test owner retired.");
      admitted();
    });
    await started; retired = true; releaseLock(); await lock;
    expectFailure(await keep, "ABORTED");
    let publicationChecks = 0;
    expectFailure(await service.controlRecycle({ id: pending.id, generation: pending.generation, action: "retry" }, undefined, () => {
      if (++publicationChecks === 3) throw new WorktreeServiceError("ABORTED", "The test owner retired before publication.");
    }), "ABORTED");
    expect(service.listRecycleStatus()[0]).toEqual(pending);
    expect(await readFile(statePath, "utf8")).toBe(before);
    await expect(lstat(checkout.lease.path)).resolves.toBeDefined();
    unwrap(await service.controlRecycle({ id: pending.id, generation: pending.generation, action: "keep" }));
    await source.release({ writerRetired: true });
    service.dispose();

    const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot, recycle: true });
    unwrap(await restarted.initialize({ deferRecycle: true, preserveSessionIds: ["recycle-source"] }));
    expect(restarted.listRecycleStatus()[0]).toMatchObject({ generation: pending.generation, state: "kept", reason: "kept", failures: 0 });
    let checks = 0;
    expect(unwrap(await restarted.retryRecycle(pending, async () => { checks += 1; return true; })))
      .toMatchObject({ status: "preserved", reason: "keep" });
    expect(checks).toBe(0);
    expectFailure(await restarted.controlRecycle({ ...pending, generation: "00000000-0000-0000-0000-000000000000", action: "retry" }), "INVALID_ARGUMENT");
    expectFailure(await restarted.controlRecycle({ id: pending.id, generation: "00000000-0000-0000-0000-000000000000", action: "retry" }), "SESSION_CONFLICT");
    unwrap(await restarted.controlRecycle({ id: pending.id, generation: pending.generation, action: "retry" }));
    expect(unwrap(await restarted.retryRecycle(pending, async () => false))).toMatchObject({ reason: "in_use" });
    expect(restarted.listRecycleStatus()[0]).toMatchObject({ state: "waiting", failures: 0 });
    await writeFile(join(checkout.lease.path, "tracked.txt"), "staged recovery\n");
    await git(checkout.lease.path, ["add", "tracked.txt"]);
    await writeFile(join(checkout.lease.path, "untracked.txt"), "untracked recovery\n");
    expect(unwrap(await restarted.retryRecycle(pending, async () => true))).toMatchObject({ reason: "restorable", pathRemoved: true });
    expect(restarted.listRecycleStatus()).toEqual([]);
    const restored = unwrap(await restarted.acquire({ sessionId: "recycle-source", cwd: fixture.repositoryRoot }));
    expect((await readFile(join(restored.lease.path, "tracked.txt"), "utf8")).replaceAll("\r\n", "\n")).toBe("staged recovery\n");
    expect(await git(restored.lease.path, ["diff", "--cached", "--name-only"])).toContain("tracked.txt");
    expect((await readFile(join(restored.lease.path, "untracked.txt"), "utf8")).replaceAll("\r\n", "\n")).toBe("untracked recovery\n");
    const nextUse = await acquireWorktreeSourceUse(restored.lease.path, "next-recycle-build", new AbortController());
    unwrap(await restarted.release("recycle-source", { retainForRestore: true }));
    expect(restarted.listRecycleStatus()[0]?.generation).not.toBe(pending.generation);
    expectFailure(await restarted.controlRecycle({ id: pending.id, generation: pending.generation, action: "keep" }), "SESSION_CONFLICT");
    await nextUse.release({ writerRetired: true });
    restarted.dispose();
  });

  test("pauses real removal failures across restart until an exact explicit retry", { timeout: 40_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot, recycle: true });
    unwrap(await service.initialize());
    const checkout = unwrap(await service.acquire({ sessionId: "locked-recycle", cwd: fixture.repositoryRoot }));
    await git(fixture.repositoryRoot, ["worktree", "lock", "--reason", "fixture writer lock", checkout.lease.path]);
    expectFailure(await service.release("locked-recycle", { retainForRestore: true }), "SESSION_CONFLICT");
    const pending = service.listRecycleStatus()[0]!;
    expect(pending).toMatchObject({ state: "retrying", reason: "failed", failures: 1 });
    expectFailure(await service.retryRecycle(pending, async () => true), "SESSION_CONFLICT");
    expectFailure(await service.retryRecycle(pending, async () => true), "SESSION_CONFLICT");
    expect(service.listRecycleStatus()[0]).toMatchObject({ state: "paused", failures: 3, nextAttemptAt: 0 });
    service.dispose();
    const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot, recycle: true });
    unwrap(await restarted.initialize({ preserveSessionIds: ["locked-recycle"] }));
    expect(restarted.listRecycleStatus()[0]).toMatchObject({ generation: pending.generation, state: "paused", failures: 3 });
    expect(unwrap(await restarted.retryRecycle(pending, async () => { throw new Error("Paused records must not reach native owners."); })))
      .toMatchObject({ reason: "paused", pathRemoved: false });
    await git(fixture.repositoryRoot, ["worktree", "unlock", checkout.lease.path]);
    unwrap(await restarted.controlRecycle({ id: pending.id, generation: pending.generation, action: "retry" }));
    expect(unwrap(await restarted.retryRecycle(pending, async () => true))).toMatchObject({ pathRemoved: true, reason: "restorable" });
    expect(restarted.listRecycleStatus()).toEqual([]);
    restarted.dispose();
  });

  test("resumes partial Git removal with a surviving registration only on manual retry and restores the original index", { timeout: 40_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const repo = fixture.repositoryRoot;
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot, recycle: true });
    unwrap(await service.initialize());
    const sessionId = "registered-residual";
    const { lease } = unwrap(await service.acquire({ sessionId, cwd: repo }));
    const { path } = lease;
    const tracked = join(path, "tracked.txt");
    await writeFile(tracked, "original staged edit\n");
    await git(path, ["add", "tracked.txt"]);
    // Capture the exact native checkout bytes after the repository's own filters.
    await unlink(tracked);
    await git(path, ["checkout-index", "--", "tracked.txt"]);
    const original = await readFile(tracked);
    const originalIndex = await git(path, ["rev-parse", ":tracked.txt"]);
    const admin = (await git(path, ["rev-parse", "--absolute-git-dir"])).trimEnd();
    const adminRoot = await realpath(join(repo, ".git", "worktrees"));
    expect(await realpath(dirname(admin))).toBe(adminRoot);
    const unrelated = join(fixture.root, "unplugged");
    await git(repo, ["worktree", "add", "-b", "unplugged", unrelated]);
    await rename(unrelated, join(fixture.root, "offline"));
    await git(repo, ["worktree", "lock", path]);
    expectFailure(await service.release(sessionId, { retainForRestore: true }), "SESSION_CONFLICT");
    const pending = service.listRecycleStatus()[0]!;
    service.dispose();
    await unlink(join(path, ".git"));

    const reopened = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot, recycle: true });
    try {
      unwrap(await reopened.initialize({ deferRecycle: true, preserveSessionIds: [sessionId] }));
      const retry = async (manual: boolean, available = true) => {
        if (manual) unwrap(await reopened.controlRecycle({ id: pending.id, generation: pending.generation, action: "retry" }));
        const result = await reopened.retryRecycle(pending, async () => available, { manual });
        return result.ok && result.value.pathRemoved === true;
      };
      expect(await retry(true)).toBe(false);
      expect(await git(repo, ["worktree", "list", "--porcelain"])).toContain("locked");
      await git(repo, ["worktree", "unlock", path]);
      expect(await retry(false)).toBe(false);
      expect(await retry(true, false)).toBe(false);
      const lock = join(admin, "index.lock");
      await writeFile(lock, "Another Git operation", { flag: "wx" });
      expect(await retry(true)).toBe(false);
      expect(await readFile(lock, "utf8")).toBe("Another Git operation");
      await unlink(lock);
      const late = join(path, "late.txt");
      await writeFile(late, "created after archive\n", { flag: "wx" });
      expect(await retry(true)).toBe(false);
      expect(await readFile(late, "utf8")).toContain("created after archive");
      expect(await readFile(tracked, "utf8")).toContain("initial");
      await unlink(late);
      expect(await retry(true)).toBe(true);
      await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
      const registrations = await git(repo, ["worktree", "list", "--porcelain"]);
      expect(registrations).toContain("refs/heads/unplugged");
      expect(registrations).not.toContain("refs/heads/" + lease.branch);
      const restored = unwrap(await reopened.acquire({ sessionId, cwd: repo }));
      expect(restored.lease.branch).toBe(lease.branch);
      expect(await readFile(tracked)).toEqual(original);
      expect(await git(path, ["rev-parse", ":tracked.txt"])).toBe(originalIndex);
      expect(await git(path, ["diff", "--cached", "--name-only"])).toContain("tracked.txt");
    } finally { reopened.dispose(); }
  });

  test("resumes partial Git removal from the original archive and preserves late files", { timeout: 40_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot, recycle: true });
    unwrap(await service.initialize());
    const sessionId = "partial-recycle";
    const checkout = unwrap(await service.acquire({ sessionId, cwd: fixture.repositoryRoot }));
    const path = checkout.lease.path;
    const tracked = join(path, "tracked.txt");
    await writeFile(tracked, "original staged edit\n");
    await git(path, ["add", "tracked.txt"]);
    const metadata = await realpath((await git(path, ["rev-parse", "--absolute-git-dir"])).replace(/\r?\n$/u, ""));
    const metadataRoot = await realpath(join(fixture.repositoryRoot, ".git", "worktrees"));
    const metadataRelative = relative(metadataRoot, metadata);
    if (!metadataRelative || isAbsolute(metadataRelative) || metadataRelative === ".." || metadataRelative.startsWith(`..${sep}`)) {
      throw new Error("The test worktree metadata escaped its fixture.");
    }
    await git(fixture.repositoryRoot, ["worktree", "lock", path]);
    expectFailure(await service.release(sessionId, { retainForRestore: true }), "SESSION_CONFLICT");
    const pending = service.listRecycleStatus()[0]!;
    service.dispose();

    // Model Git retiring its private registration while an ordinary file survives removal.
    await unlink(join(path, ".git"));
    await rm(metadata, { recursive: true });
    const late = join(path, "late.txt");
    await writeFile(late, "created after archive\n", { flag: "wx" });

    const reopened = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot, recycle: true });
    try {
      unwrap(await reopened.initialize({ deferRecycle: true, preserveSessionIds: [sessionId] }));
      expectFailure(await reopened.retryRecycle(pending, async () => true), "SESSION_CONFLICT");
      expect((await readFile(tracked, "utf8")).trim()).toBe("initial");
      expect((await readFile(late, "utf8")).trim()).toBe("created after archive");

      await unlink(late);
      expect(unwrap(await reopened.retryRecycle(pending, async () => true)))
        .toMatchObject({ status: "preserved", reason: "restorable", pathRemoved: true, branchPreserved: true });
      await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
      const restored = unwrap(await reopened.acquire({ sessionId, cwd: fixture.repositoryRoot }));
      expect(restored.lease.branch).toBe(checkout.lease.branch);
      expect((await readFile(tracked, "utf8")).trim()).toBe("original staged edit");
      expect(await git(path, ["diff", "--cached", "--name-only"])).toContain("tracked.txt");
    } finally { reopened.dispose(); }
  });

  test("cancels a project source borrower before recycling and releases only after its writer retires", { timeout: 30_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const checkout = unwrap(await service.acquire({ sessionId: "build-source", cwd: fixture.repositoryRoot }));
    const controller = new AbortController();
    const source = await acquireWorktreeSourceUse(join(checkout.lease.path, "src"), "simulator-build", controller);
    await source.verify();
    expect(unwrap(await service.release("build-source"))).toMatchObject({ status: "preserved", pathRemoved: false });
    expect(controller.signal.aborted).toBe(true);
    await expect(source.verify()).rejects.toBeTruthy();
    expect(await readFile(join(checkout.lease.path, "tracked.txt"), "utf8")).toContain("initial");
    await source.release({ writerRetired: true });
    expect(unwrap(await service.release("build-source"))).toMatchObject({ status: "destroyed", pathRemoved: true });
    service.dispose();
  });

  test("keeps an unconfirmed project writer through worktree owner restart", { timeout: 30_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const checkout = unwrap(await service.acquire({ sessionId: "unknown-build-source", cwd: fixture.repositoryRoot }));
    const source = await acquireWorktreeSourceUse(checkout.lease.path, "unknown-simulator-build", new AbortController());
    await source.release({ writerRetired: false });
    service.dispose();
    const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    expect(unwrap(await restarted.initialize())).toMatchObject({ removed: 0, preserved: 1 });
    expect(unwrap(await restarted.release("unknown-build-source"))).toMatchObject({ status: "preserved", pathRemoved: false });
    expect(await readFile(join(checkout.lease.path, "tracked.txt"), "utf8")).toContain("initial");
    await source.release({ writerRetired: true });
    expect(unwrap(await restarted.release("unknown-build-source"))).toMatchObject({ status: "destroyed", pathRemoved: true });
    restarted.dispose();
  });

  test("notifies a project source borrower in another process before retrying reclamation", { timeout: 30_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const checkout = unwrap(await service.acquire({ sessionId: "process-build-source", cwd: fixture.repositoryRoot }));
    const script = `import { acquireWorktreeSourceUse } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
      const controller = new AbortController();
      const source = await acquireWorktreeSourceUse(process.argv[1], "process-simulator-build", controller);
      const keepAlive = setInterval(() => {}, 50);
      process.stdout.write("ready\\n");
      await new Promise(resolve => controller.signal.addEventListener("abort", resolve, {once:true}));
      await source.release({writerRetired:true});
      clearInterval(keepAlive);`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, checkout.lease.path],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const closed = new Promise<number | null>((resolveExit, rejectExit) => {
      child.once("error", rejectExit); child.once("close", resolveExit);
    });
    const ready = new Promise<void>((resolveReady, rejectReady) => {
      let text = "";
      child.stdout.on("data", chunk => { text += String(chunk); if (text.includes("ready\n")) resolveReady(); });
      child.once("error", rejectReady);
      child.once("close", () => rejectReady(new Error("Source borrower exited before readiness.")));
    });
    try {
      await ready;
      expect(unwrap(await service.release("process-build-source"))).toMatchObject({ status: "preserved", pathRemoved: false });
      expect(await closed).toBe(0);
      expect(unwrap(await service.release("process-build-source"))).toMatchObject({ status: "destroyed", pathRemoved: true });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
      service.dispose();
    }
  });

  test("detects a primary checkout, resolves its source, and gives a session an idempotent lease", { timeout: 15_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });

    const initialized = unwrap(await service.initialize());
    expect(initialized).toMatchObject({ removed: 0, preserved: 0 });
    expect(initialized.storageRoot).toBe(resolve(fixture.storageRoot));

    const detection = unwrap(await service.detectCwd(join(fixture.repositoryRoot, "src")));
    expect(detection).toMatchObject({
      repositoryRoot: resolve(fixture.repositoryRoot),
      currentBranch: "main",
      isLinkedWorktree: false
    });
    expect(detection.headCommit).toMatch(/^[a-f0-9]{40,64}$/u);

    const source = unwrap(await service.resolveSource({ cwd: fixture.repositoryRoot }));
    expect(source).toMatchObject({ strategy: "current_branch", ref: "refs/heads/main" });
    expect(unwrap(await service.listSources(fixture.repositoryRoot))).toEqual(expect.arrayContaining([
      expect.objectContaining({ ref: "refs/heads/main", name: "main", kind: "local", current: true })
    ]));

    const first = unwrap(await service.acquire({ sessionId: "session-a", cwd: fixture.repositoryRoot }));
    expect(first).toMatchObject({ existing: false });
    expect(relative(fixture.storageRoot, first.lease.path)).not.toMatch(/^\.\./u);
    expect(first.lease.branch).toMatch(/^joko\/ephemeral\/[a-f0-9]{12}-[a-f0-9]{8}$/u);
    expect((await readFile(join(first.lease.path, "tracked.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("initial\n");

    const again = unwrap(await service.acquire({ sessionId: "session-a", cwd: fixture.repositoryRoot }));
    expect(again.existing).toBe(true);
    expect(again.lease.path).toBe(first.lease.path);
    expect(unwrap(await service.previewRemoval({ sessionId: "session-a", leaseId: first.lease.id })))
      .toEqual({ state: "active", gitOperation: false, dirty: false });
    expectFailure(await service.previewRemoval({
      sessionId: "session-a",
      leaseId: "0".repeat(24)
    }), "SESSION_CONFLICT");
    await writeFile(join(first.lease.path, "preview-only.txt"), "uncommitted\n", "utf8");
    expect(unwrap(await service.previewRemoval({ sessionId: "session-a", leaseId: first.lease.id })))
      .toEqual({ state: "active", gitOperation: false, dirty: true });
    expect(service.snapshot()).toMatchObject({ initialized: true, residualCount: 0 });
    expect(service.snapshot().active).toHaveLength(1);
  });

  test.each(["abort", "timeout"] as const)("rolls back a worktree creation after %s without losing the original failure", { timeout: 35_000 }, async mode => {
    const fixture = await createRepositoryFixture();
    const hooks = join(fixture.root, "hooks");
    const entered = join(hooks, "entered");
    const releaseHook = join(hooks, "release");
    await mkdir(hooks);
    await git(fixture.repositoryRoot, ["config", "core.hooksPath", hooks]);
    await writeFile(join(hooks, "post-checkout"), [
      "#!/bin/sh",
      'printf ready > "$(dirname "$0")/entered"',
      mode === "abort" ? 'attempt=0; while [ "$attempt" -lt 200 ]; do test -f "$(dirname "$0")/release" && exit 0; sleep 0.1; attempt=$((attempt + 1)); done' : "",
      ""
    ].join("\n"), { mode: 0o755 });
    const service = new EphemeralWorktreeService({
      storageRoot: fixture.storageRoot,
      now: () => mode === "timeout" && existsSync(entered) ? 61_000 : 1
    });
    unwrap(await service.initialize());
    const abort = new AbortController();
    const request = { sessionId: "unpublished", cwd: fixture.repositoryRoot };
    const pending = service.acquire(request, { signal: abort.signal, timeoutMs: 60_000 });
    if (mode === "abort") {
      try {
        await vi.waitFor(() => expect(existsSync(entered)).toBe(true), { timeout: 8_000 });
      } finally {
        abort.abort();
        await writeFile(releaseHook, "");
      }
    }
    expectFailure(await pending, mode === "abort" ? "ABORTED" : "OPERATION_TIMEOUT");
    expect(service.snapshot()).toMatchObject({ active: [], residualCount: 0 });
    expect(await persistedEntries(fixture.storageRoot)).toEqual([]);
    expect(await git(fixture.repositoryRoot, ["for-each-ref", "refs/heads/joko/ephemeral"])).toBe("");
    expect((await git(fixture.repositoryRoot, ["worktree", "list"])).trim().split("\n")).toHaveLength(1);
    await git(fixture.repositoryRoot, ["config", "--unset", "core.hooksPath"]);
    expect(unwrap(await service.acquire(request)).existing).toBe(false);
  });

  test("rolls back a worktree creation after the original Git child closes late", { timeout: 35_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const original = gitCommands.runGit;
    let confirmExit!: () => void;
    const closed = new Promise<void>(resolve => { confirmExit = resolve; });
    const wrapped = vi.spyOn(gitCommands, "runGit").mockImplementation(async (args, cwd, control, options) => {
      const result = await original(args, cwd, control, options);
      if (options?.onUnconfirmedExit !== undefined && args.includes("worktree") && args.includes("add")) {
        options.onUnconfirmedExit(closed);
        throw new WorktreeServiceError("ABORTED", "Test Git exit is pending.", { gitExitUnconfirmed: true });
      }
      return result;
    });
    try {
      const request = { sessionId: "late-exit", cwd: fixture.repositoryRoot };
      expect(await service.acquire(request)).toMatchObject({
        ok: false, error: { code: "ABORTED", details: { gitExitUnconfirmed: true, cleanupPending: true } }
      });
      const [entry] = await persistedEntries(fixture.storageRoot);
      expect(entry).toMatchObject({ status: "creating", creationGitExitUnconfirmed: true });
      expect(await gitBranchExists(fixture.repositoryRoot, String(entry!.branch))).toBe(true);
      expectFailure(await service.acquire(request), "CLEANUP_FAILED");
      confirmExit();
      await vi.waitFor(() => expect(service.snapshot()).toMatchObject({ active: [], residualCount: 0 }), { timeout: 10_000 });
      expect(await gitBranchExists(fixture.repositoryRoot, String(entry!.branch))).toBe(false);
    } finally { wrapped.mockRestore(); service.dispose(); }
  });

  test.each(["clean", "edited", "moved", "unconfirmed"] as const)("reconciles an interrupted worktree creation on restart when its checkout is %s", { timeout: 30_000 }, async state => {
    const fixture = await createRepositoryFixture();
    const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await first.initialize());
    const sessionId = "interrupted-creation";
    const { lease } = unwrap(await first.acquire({ sessionId, cwd: fixture.repositoryRoot }));
    first.dispose();
    await rewriteOnlyEntry(fixture.storageRoot, entry => ({
      ...entry, status: "creating", ...(state === "unconfirmed" ? { creationGitExitUnconfirmed: true } : {})
    }));
    const marker = join(lease.path, "user.ignored");
    if (state === "edited") await writeFile(marker, "keep this edit\n");
    if (state === "moved") await git(lease.path, ["commit", "--allow-empty", "-m", "late commit"]);
    const tip = await git(lease.path, ["rev-parse", "HEAD"]);

    const reopened = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    const recovered = unwrap(await reopened.initialize({ retainSessionIds: [sessionId] }));
    expect(recovered.removed).toBe(state === "clean" ? 1 : 0);
    expect(reopened.snapshot().active).toEqual([]);
    if (state === "clean") {
      expect(await persistedEntries(fixture.storageRoot)).toEqual([]);
      expect(existsSync(lease.path)).toBe(false);
      expect(await gitBranchExists(fixture.repositoryRoot, lease.branch)).toBe(false);
    } else {
      expect(await persistedEntries(fixture.storageRoot)).toMatchObject([{ id: lease.id, status: "creating" }]);
      expect(await git(lease.path, ["rev-parse", "HEAD"])).toBe(tip);
      if (state === "edited") expect(await readFile(marker, "utf8")).toBe("keep this edit\n");
    }
  });

  test.each(["abort", "timeout", "late exit"] as const)(
    "rolls back a worktree creation interrupted before applying the derived snapshot: %s",
    { timeout: 35_000 }, async mode => {
      const fixture = await createRepositoryFixture();
      await writeFile(join(fixture.repositoryRoot, "tracked.txt"), "staged source\n");
      await git(fixture.repositoryRoot, ["add", "tracked.txt"]);
      const sourceIndex = await git(fixture.repositoryRoot, ["diff", "--cached", "--binary"]);
      let now = 1;
      const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot, now: () => now });
      unwrap(await service.initialize());
      const request = { sessionId: "pending-derive", sourceSessionId: "ordinary", sourceCwd: fixture.repositoryRoot };
      const abort = new AbortController();
      let confirmExit!: () => void;
      const closed = new Promise<void>(resolve => { confirmExit = resolve; });
      const original = gitCommands.runGit;
      const wrapped = vi.spyOn(gitCommands, "runGit").mockImplementation(async (args, cwd, control, options) => {
        if (args[0] === "stash" && args[1] === "apply") {
          expect(await persistedEntries(fixture.storageRoot)).toMatchObject([
            { sessionId: request.sessionId, status: "creating", path: cwd }
          ]);
          expect(service.snapshot().active).toEqual([]);
          if (mode === "late exit") {
            options?.onUnconfirmedExit?.(closed);
            throw new WorktreeServiceError("ABORTED", "Test apply exit is pending.", { gitExitUnconfirmed: true });
          }
          if (mode === "abort") abort.abort();
          else now = 61_000;
        }
        return original(args, cwd, control, options);
      });
      try {
        const result = await service.deriveFromCheckout(request, { signal: abort.signal, timeoutMs: 60_000 });
        expectFailure(result, mode === "timeout" ? "OPERATION_TIMEOUT" : "ABORTED");
        if (mode === "late exit") {
          expect(result).toMatchObject({ error: { details: { gitExitUnconfirmed: true, cleanupPending: true } } });
          expect(await persistedEntries(fixture.storageRoot)).toMatchObject([
            { sessionId: request.sessionId, status: "creating", creationGitExitUnconfirmed: true }
          ]);
          expect((await git(fixture.repositoryRoot, ["worktree", "list"])).trim().split("\n")).toHaveLength(2);
          confirmExit();
          await vi.waitFor(() => expect(service.snapshot().residualCount).toBe(0), { timeout: 10_000 });
        }
        expect(service.snapshot()).toMatchObject({ active: [], residualCount: 0 });
        expect(await persistedEntries(fixture.storageRoot)).toEqual([]);
        expect(await git(fixture.repositoryRoot, ["for-each-ref", "refs/heads/joko/ephemeral"])).toBe("");
        expect((await git(fixture.repositoryRoot, ["worktree", "list"])).trim().split("\n")).toHaveLength(1);
        expect(await git(fixture.repositoryRoot, ["diff", "--cached", "--binary"])).toBe(sourceIndex);
      } finally { wrapped.mockRestore(); service.dispose(); }
    }
  );

  test("rolls back a worktree creation when the derivation source switches branches at the same commit", { timeout: 30_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const head = await git(fixture.repositoryRoot, ["rev-parse", "HEAD"]);
    const original = gitCommands.runGit;
    const wrapped = vi.spyOn(gitCommands, "runGit").mockImplementation(async (args, cwd, control, options) => {
      const result = await original(args, cwd, control, options);
      if (args.includes("worktree") && args.includes("add")) {
        await git(fixture.repositoryRoot, ["switch", "-c", "replacement"]);
      }
      return result;
    });
    try {
      expectFailure(await service.deriveFromCheckout({
        sessionId: "switched-derive", sourceSessionId: "ordinary", sourceCwd: fixture.repositoryRoot
      }), "SESSION_CONFLICT");
      expect(service.snapshot()).toMatchObject({ active: [], residualCount: 0 });
      expect(await persistedEntries(fixture.storageRoot)).toEqual([]);
      expect(await git(fixture.repositoryRoot, ["for-each-ref", "refs/heads/joko/ephemeral"])).toBe("");
      expect((await git(fixture.repositoryRoot, ["branch", "--show-current"])).trim()).toBe("replacement");
      expect(await git(fixture.repositoryRoot, ["rev-parse", "HEAD"])).toBe(head);
    } finally { wrapped.mockRestore(); service.dispose(); }
  });

  test.each(["abort", "edited"] as const)(
    "reconciles an interrupted worktree creation after applying the derived snapshot: %s",
    { timeout: 35_000 }, async mode => {
      const fixture = await createRepositoryFixture();
      await writeFile(join(fixture.repositoryRoot, "tracked.txt"), "staged source\n");
      await git(fixture.repositoryRoot, ["add", "tracked.txt"]);
      await writeFile(join(fixture.repositoryRoot, "tracked.txt"), "unstaged source\n");
      const sourceIndex = await git(fixture.repositoryRoot, ["diff", "--cached", "--binary"]);
      const sourceWorktree = await git(fixture.repositoryRoot, ["diff", "--binary"]);
      const request = { sessionId: "interrupted-derive", sourceSessionId: "ordinary", sourceCwd: fixture.repositoryRoot };
      const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
      unwrap(await service.initialize());
      const abort = new AbortController();
      const original = gitCommands.runGit;
      const wrapped = vi.spyOn(gitCommands, "runGit").mockImplementation(async (args, cwd, control, options) => {
        const result = await original(args, cwd, control, options);
        if (args[0] === "stash" && args[1] === "apply" && cwd !== undefined) {
          if (mode === "abort") abort.abort();
          else await writeFile(join(cwd, "late.txt"), "keep this edit\n");
        }
        return result;
      });
      try {
        const result = await service.deriveFromCheckout(request, { signal: abort.signal });
        if (mode === "abort") {
          expect(result).toMatchObject({ ok: false, error: { code: "ABORTED", details: { cleanupPending: true } } });
        } else {
          expectFailure(result, "CLEANUP_FAILED");
        }
        expect(service.snapshot()).toMatchObject({ active: [], residualCount: 1 });
        expectFailure(await service.release(request.sessionId), "SESSION_CONFLICT");
      } finally { wrapped.mockRestore(); service.dispose(); }

      const entries = await persistedEntries(fixture.storageRoot);
      expect(entries).toMatchObject([{ status: "creating", sessionId: request.sessionId }]);
      const pendingPath = String(entries[0]!.path);
      const reopened = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
      try {
        const recovery = unwrap(await reopened.initialize({ retainSessionIds: [request.sessionId] }));
        expect(recovery).toMatchObject({ removed: 0, preserved: 1 });
        expect(reopened.snapshot()).toMatchObject({ active: [], residualCount: 1 });
        expect(await persistedEntries(fixture.storageRoot)).toEqual(entries);
        expect(await gitBranchExists(fixture.repositoryRoot, String(entries[0]!.branch))).toBe(true);
        for (const root of [fixture.repositoryRoot, pendingPath]) {
          expect(await git(root, ["diff", "--cached", "--binary"])).toBe(sourceIndex);
          expect(await git(root, ["diff", "--binary"])).toBe(sourceWorktree);
        }
        if (mode === "edited") expect(await readFile(join(pendingPath, "late.txt"), "utf8")).toBe("keep this edit\n");
      } finally { reopened.dispose(); }
    }
  );

  test("derives a distinct lease from one stable HEAD, index, tracked tree, and untracked tree", { timeout: 20_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const source = unwrap(await service.acquire({ sessionId: "source-session", cwd: fixture.repositoryRoot }));

    await writeFile(join(source.lease.path, "committed.txt"), "branch commit\n", "utf8");
    await writeFile(join(source.lease.path, "deleted.txt"), "delete after commit\n", "utf8");
    await git(source.lease.path, ["add", "committed.txt", "deleted.txt"]);
    await git(source.lease.path, ["commit", "-m", "advance source task"]);
    const sourceHead = (await git(source.lease.path, ["rev-parse", "HEAD"])).trim();
    await writeFile(join(source.lease.path, "src", "index.ts"), "export const value = 2;\n", "utf8");
    await git(source.lease.path, ["add", "src/index.ts"]);
    await writeFile(join(source.lease.path, "tracked.txt"), "unstaged source change\n", "utf8");
    await unlink(join(source.lease.path, "deleted.txt"));
    await writeFile(join(source.lease.path, "untracked.txt"), "untracked source file\n", "utf8");

    expectFailure(await service.derive({
      sessionId: "wrong-lease-child",
      sourceSessionId: "source-session",
      sourceLeaseId: "0".repeat(24)
    }), "SESSION_CONFLICT");
    const derived = unwrap(await service.derive({
      sessionId: "derived-session",
      sourceSessionId: "source-session",
      sourceLeaseId: source.lease.id
    }));

    expect(derived).toMatchObject({ existing: false });
    expect(derived.lease.id).not.toBe(source.lease.id);
    expect(derived.lease.path).not.toBe(source.lease.path);
    expect(derived.lease.branch).not.toBe(source.lease.branch);
    expect(derived.lease.source).toMatchObject({
      ref: sourceHead,
      commit: sourceHead,
      strategy: "explicit",
      refreshed: false,
      reason: "derived_session_snapshot"
    });
    expect((await git(derived.lease.path, ["rev-parse", "HEAD"])).trim()).toBe(sourceHead);
    expect(await git(derived.lease.path, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]))
      .toBe(await git(source.lease.path, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
    expect(await git(derived.lease.path, ["diff", "--cached", "--binary"]))
      .toBe(await git(source.lease.path, ["diff", "--cached", "--binary"]));
    expect(await git(derived.lease.path, ["diff", "--binary"]))
      .toBe(await git(source.lease.path, ["diff", "--binary"]));
    expect((await readFile(join(derived.lease.path, "untracked.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("untracked source file\n");
    expect(service.snapshot().active.map((lease) => lease.sessionId).sort())
      .toEqual(["derived-session", "source-session"]);
  });

  test("derives an ordinary primary checkout without mutating or leasing the source", { timeout: 20_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    await writeFile(join(fixture.repositoryRoot, "tracked.txt"), "staged ordinary state\n", "utf8");
    await git(fixture.repositoryRoot, ["add", "tracked.txt"]);
    await writeFile(join(fixture.repositoryRoot, "tracked.txt"), "final ordinary state\n", "utf8");
    await writeFile(join(fixture.repositoryRoot, "ordinary-untracked.txt"), "ordinary untracked\n", "utf8");
    const sourceHead = (await git(fixture.repositoryRoot, ["rev-parse", "HEAD"])).trim();
    const sourceStatus = await git(fixture.repositoryRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const sourceIndex = await git(fixture.repositoryRoot, ["diff", "--cached", "--binary"]);
    const sourceWorktree = await git(fixture.repositoryRoot, ["diff", "--binary"]);

    const derived = unwrap(await service.deriveFromCheckout({
      sessionId: "ordinary-derived-session",
      sourceSessionId: "ordinary-source-session",
      sourceCwd: join(fixture.repositoryRoot, "src")
    }));

    expect(derived).toMatchObject({ existing: false });
    expect(derived.lease.path).not.toBe(fixture.repositoryRoot);
    expect(derived.lease.source).toMatchObject({
      ref: sourceHead,
      commit: sourceHead,
      strategy: "explicit",
      refreshed: false,
      reason: "derived_session_snapshot"
    });
    expect((await git(derived.lease.path, ["rev-parse", "HEAD"])).trim()).toBe(sourceHead);
    expect(await git(derived.lease.path, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]))
      .toBe(sourceStatus);
    expect(await git(derived.lease.path, ["diff", "--cached", "--binary"])).toBe(sourceIndex);
    expect(await git(derived.lease.path, ["diff", "--binary"])).toBe(sourceWorktree);
    expect((await readFile(join(derived.lease.path, "ordinary-untracked.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("ordinary untracked\n");
    expect((await git(fixture.repositoryRoot, ["rev-parse", "HEAD"])).trim()).toBe(sourceHead);
    expect(await git(fixture.repositoryRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]))
      .toBe(sourceStatus);
    expect(service.snapshot().active.map((lease) => lease.sessionId)).toEqual(["ordinary-derived-session"]);
  });

  test("rejects ordinary checkout derivation before allocation when snapshot content is unsafe", async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());

    await git(fixture.repositoryRoot, ["update-index", "--skip-worktree", "tracked.txt"]);
    expectFailure(await service.deriveFromCheckout({
      sessionId: "unsafe-index-derived",
      sourceSessionId: "ordinary-source",
      sourceCwd: fixture.repositoryRoot
    }), "SESSION_CONFLICT");
    expect(service.snapshot().active).toEqual([]);

    await git(fixture.repositoryRoot, ["update-index", "--no-skip-worktree", "tracked.txt"]);
    await writeFile(join(fixture.repositoryRoot, "private.ignored"), "must not be omitted\n", "utf8");
    expectFailure(await service.deriveFromCheckout({
      sessionId: "ignored-content-derived",
      sourceSessionId: "ordinary-source",
      sourceCwd: fixture.repositoryRoot
    }), "SESSION_CONFLICT");
    expect(service.snapshot().active).toEqual([]);
  });

  test("retains every valid worktree source after the thousandth local branch", { timeout: 15_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const head = (await git(fixture.repositoryRoot, ["rev-parse", "HEAD"])).trim();
    const branchNames = Array.from(
      { length: 1_001 },
      (_, index) => `branch-${String(index + 1).padStart(4, "0")}`
    );
    await git(
      fixture.repositoryRoot,
      ["update-ref", "--stdin"],
      `${branchNames.map((name) => `create refs/heads/${name} ${head}`).join("\n")}\n`
    );
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());

    const sources = unwrap(await service.listSources(fixture.repositoryRoot));
    const localSources = sources.filter((source) => source.kind === "local");

    expect(localSources).toHaveLength(branchNames.length + 1);
    expect(localSources[0]).toMatchObject({ ref: "refs/heads/main", name: "main", current: true });
    expect(new Set(localSources.map((source) => source.ref)).size).toBe(localSources.length);
    expect(localSources.slice(1).map((source) => source.name)).toEqual(branchNames);
    expect(localSources.at(-1)).toMatchObject({
      ref: "refs/heads/branch-1001",
      name: "branch-1001",
      current: false
    });
  });

  test("serializes concurrent acquisition, removes clean checkouts, and preserves ignored content", { timeout: 15_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());

    const [leftResult, rightResult] = await Promise.all([
      service.acquire({ sessionId: "left", cwd: fixture.repositoryRoot }),
      service.acquire({ sessionId: "right", cwd: fixture.repositoryRoot })
    ]);
    const left = unwrap(leftResult);
    const right = unwrap(rightResult);
    expect(left.lease.path).not.toBe(right.lease.path);
    expect(left.lease.branch).not.toBe(right.lease.branch);

    expect(unwrap(await service.release("left"))).toMatchObject({
      status: "destroyed",
      pathRemoved: true,
      branchPreserved: true
    });
    await writeFile(join(right.lease.path, "runtime.ignored"), "must make the slot dirty\n", "utf8");
    const dirtyRelease = unwrap(await service.release("right"));
    expect(dirtyRelease).toMatchObject({ status: "preserved", reason: "dirty", pathRemoved: false });
    expect(await readFile(join(right.lease.path, "runtime.ignored"), "utf8")).toContain("must make the slot dirty");
    expect(await gitBranchExists(fixture.repositoryRoot, right.lease.branch)).toBe(true);

    const next = unwrap(await service.acquire({ sessionId: "next", cwd: fixture.repositoryRoot }));
    expect(next).toMatchObject({ existing: false });
    expect(next.lease.path).not.toBe(left.lease.path);
    expect(next.lease.branch).not.toBe(left.lease.branch);
    expect(unwrap(await service.release("next"))).toMatchObject({ status: "destroyed", pathRemoved: true });
    expect(unwrap(await service.release("missing"))).toEqual({ status: "not_found" });
  });

  test("destroys clean worktrees while preserving their branches", async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const acquired = unwrap(await service.acquire({ sessionId: "one-shot", cwd: fixture.repositoryRoot }));

    expect(unwrap(await service.release("one-shot"))).toMatchObject({
      status: "destroyed",
      pathRemoved: true,
      branchPreserved: true
    });
    await expect(lstat(acquired.lease.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await gitBranchExists(fixture.repositoryRoot, acquired.lease.branch)).toBe(true);
  });

  test.each(["preview", "restore", "release", "wrong backlink", "archived"] as const)(
    "refuses a substituted checkout during %s without changing either checkout",
    { timeout: 35_000 },
    async stage => {
      const fixture = await createRepositoryFixture();
      const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
      unwrap(await service.initialize());
      const request = { sessionId: "substituted", cwd: fixture.repositoryRoot };
      const { lease } = unwrap(await service.acquire(request));
      const target = { sessionId: request.sessionId, leaseId: lease.id };
      const moved = join(fixture.root, "moved");
      if (stage === "archived") {
        unwrap(await service.release(request.sessionId, { retainForRestore: true }));
      } else {
        await git(fixture.repositoryRoot, ["worktree", "move", lease.path, moved]);
      }
      if (stage === "wrong backlink") {
        await rename(moved, lease.path);
      } else {
        await git(fixture.root, ["clone", "--no-local", "--branch", lease.branch, fixture.repositoryRoot, lease.path]);
      }
      const registrations = await git(fixture.repositoryRoot, ["worktree", "list", "--porcelain"]);
      const head = await git(lease.path, ["rev-parse", "HEAD"]);
      if (stage === "preview") expectFailure(await service.previewRemoval(target), "SESSION_CONFLICT");
      else if (stage === "release") expectFailure(await service.release(request.sessionId), "SESSION_CONFLICT");
      else expectFailure(await service.acquire(request), "SESSION_CONFLICT");
      expect(await git(lease.path, ["rev-parse", "HEAD"])).toBe(head);
      expect(await git(fixture.repositoryRoot, ["worktree", "list", "--porcelain"])).toBe(registrations);
      if (stage !== "archived" && stage !== "wrong backlink") {
        expect(await git(moved, ["rev-parse", "HEAD"])).toBe(head);
      }
    }
  );

  test("rejects a .git link on a leased checkout without losing the original registration", { timeout: 40_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const sessionId = "linked-pointer";
    const { lease } = unwrap(await service.acquire({ sessionId, cwd: fixture.repositoryRoot }));
    const pointer = join(lease.path, ".git");
    const original = join(fixture.root, "pointer");
    const bytes = await readFile(pointer);
    const target = { sessionId, leaseId: lease.id };
    unwrap(await service.previewRemoval(target));
    await rename(pointer, original);
    if (process.platform === "win32") await symlink(join(fixture.repositoryRoot, ".git"), pointer, "junction");
    else await symlink(original, pointer, "file");
    const registration = await git(fixture.repositoryRoot, ["worktree", "list", "--porcelain"]);
    expectFailure(await service.previewRemoval(target), "SESSION_CONFLICT");
    expectFailure(await service.release(sessionId), "SESSION_CONFLICT");
    expect(await git(fixture.repositoryRoot, ["worktree", "list", "--porcelain"])).toBe(registration);
    expect(await readFile(original)).toEqual(bytes);
    await unlink(pointer);
    await rename(original, pointer);
    expect(unwrap(await service.release(sessionId)).pathRemoved).toBe(true);
  });

  test("preserves an unrelated disconnected worktree registration after release", { timeout: 35_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const sessionId = "independent";
    unwrap(await service.acquire({ sessionId, cwd: fixture.repositoryRoot }));
    const unrelated = join(fixture.root, "unplugged");
    await git(fixture.repositoryRoot, ["worktree", "add", "-b", "unplugged", unrelated]);
    await writeFile(join(unrelated, "local.txt"), "keep\n", "utf8");
    await rename(unrelated, join(fixture.root, "offline"));
    const old = new Date("2000-01-01T00:00:00Z");
    await utimes(join(fixture.repositoryRoot, ".git", "worktrees", "unplugged", "gitdir"), old, old);
    await git(fixture.repositoryRoot, ["config", "gc.worktreePruneExpire", "now"]);
    const registrations = () => git(fixture.repositoryRoot, ["worktree", "list", "--porcelain"]);
    expect(await registrations()).toContain("branch refs/heads/unplugged");
    unwrap(await service.release(sessionId));
    expect(await registrations()).toContain("branch refs/heads/unplugged");
  });

  test.each(["clean", "dirty"] as const)(
    "restores Git LFS bytes after losing the local object cache (%s)",
    { timeout: 65_000 },
    async scenario => {
      const fixture = await createLfsFixture();
      const request = { sessionId: "lfs-recovery", cwd: fixture.repositoryRoot };
      const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
      unwrap(await service.initialize());
      const { lease } = unwrap(await service.acquire(request));
      const working = join(lease.path, "tracked.bin");
      expect(await readFile(working)).toEqual(fixture.payload);
      const edited = Buffer.from([8, 0, 9, 254, 1, 0]);
      const staged = Buffer.from([1, 4, 8, 12, 0, 129]);
      if (scenario === "dirty") {
        await writeFile(working, staged);
        await git(lease.path, ["add", "tracked.bin"]);
        await writeFile(working, edited);
        await writeFile(join(lease.path, "untracked.bin"), fixture.payload);
      }
      const index = await git(lease.path, ["show", ":tracked.bin"]);
      expect(index).toContain("oid sha256:");
      expect(unwrap(await service.release(request.sessionId, { retainForRestore: true })))
        .toMatchObject({ status: "preserved", pathRemoved: true });
      service.dispose();
      await rename(fixture.media, join(fixture.root, "offline"));
      const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
      unwrap(await restarted.initialize({ preserveSessionIds: [request.sessionId] }));
      const restored = unwrap(await restarted.acquire(request));
      expect(restored.lease.id).toBe(lease.id);
      expect(await readFile(working)).toEqual(scenario === "dirty" ? edited : fixture.payload);
      expect(await git(lease.path, ["show", ":tracked.bin"])).toBe(index);
      if (scenario === "dirty") {
        expect(await readFile(join(lease.path, "untracked.bin"))).toEqual(fixture.payload);
        expect(await git(lease.path, ["status", "--porcelain"])).toContain("MM tracked.bin");
      } else {
        expect(await git(lease.path, ["status", "--porcelain"])).toBe("");
      }
    }
  );

  test("recovers Git LFS after an interruption without trusting a damaged receipt or overwriting local bytes", { timeout: 65_000 }, async () => {
    const { storageRoot, repositoryRoot, payload, media, root } = await createLfsFixture();
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    const request = { sessionId: "lfs-interrupted", cwd: repositoryRoot };
    const { lease } = unwrap(await service.acquire(request));
    const file = join(lease.path, "tracked.bin");
    const sha = createHash("sha256").update(payload).digest("hex");
    const raw = createHash("sha1").update("blob " + payload.length + "\0").update(payload).digest("hex");
    unwrap(await service.release(request.sessionId, { retainForRestore: true }));
    await rename(media, join(root, "offline"));
    const directory = join(dirname(lease.path), (await readdir(dirname(lease.path))).find(name => name.startsWith("lfs-"))!);
    const receipt = join(directory, "receipt");
    const original = await readFile(receipt);
    await writeFile(receipt, "another lease");
    expectFailure(await service.acquire(request), "STATE_CORRUPT");
    expect(existsSync(lease.path)).toBe(false);
    await writeFile(receipt, original);
    await writeFile(join(directory, sha), Buffer.alloc(payload.length));
    expectFailure(await service.acquire(request), "STATE_CORRUPT");
    expect(existsSync(lease.path)).toBe(false);
    await writeFile(join(directory, sha), payload);
    await git(repositoryRoot, ["gc", "--prune=now"]);
    await expect(git(repositoryRoot, ["cat-file", "-e", raw])).rejects.toThrow();
    const restore = lfsRecovery.restoreLfsArchive;
    const interrupted = vi.spyOn(lfsRecovery, "restoreLfsArchive").mockImplementationOnce(async (...args) => {
      await restore(...args);
      await unlink(file);
      throw new WorktreeServiceError("ABORTED", "Stopped during restore.");
    });
    try { expectFailure(await service.acquire(request), "ABORTED"); }
    finally { interrupted.mockRestore(); }
    service.dispose();
    const restarted = new EphemeralWorktreeService({ storageRoot });
    unwrap(await restarted.initialize({ preserveSessionIds: [request.sessionId] }));
    expect(existsSync(join(lease.path, ".gitattributes"))).toBe(true);
    await writeFile(file, "new work", { flag: "wx" });
    expectFailure(await restarted.acquire(request), "SESSION_CONFLICT");
    expect(await readFile(file, "utf8")).toBe("new work");
    expect(await readFile(receipt)).toEqual(original);
    await unlink(file);
    expect(unwrap(await restarted.acquire(request)).lease.id).toBe(lease.id);
    expect(await readFile(file)).toEqual(payload);
    expect(existsSync(directory)).toBe(false);
    await expect(git(repositoryRoot, ["cat-file", "-e", raw])).rejects.toThrow();
  });

  test("keeps a Git LFS pointer and sparse profile without broadening the original scope", { timeout: 70_000 }, async () => {
    const { storageRoot, repositoryRoot, media, root } = await createLfsFixture();
    await mkdir(join(repositoryRoot, ".joko"));
    await mkdir(join(repositoryRoot, "outside"));
    await writeFile(join(repositoryRoot, "outside", "secret.bin"), Buffer.from([8, 6, 9]));
    await writeFile(join(repositoryRoot, ".joko", "worktree-profiles.json"), JSON.stringify({
      profiles: { src: { sparse_paths: ["src"], lfs_exclude: ["*"] } }
    }));
    await git(repositoryRoot, ["add", "."]); await git(repositoryRoot, ["commit", "-m", "two scopes"]);
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    const { id, revision } = unwrap(await service.listSparseProfiles(repositoryRoot)).profiles[0]!;
    const request = { sessionId: "lfs-sparse", cwd: repositoryRoot, sparseProfile: { id, revision } };
    const { lease } = unwrap(await service.acquire(request));
    const pointer = await readFile(join(lease.path, "tracked.bin"));
    expect(pointer.toString("utf8")).toContain("oid sha256:");
    expect(existsSync(join(lease.path, "outside"))).toBe(false);
    unwrap(await service.release(request.sessionId, { retainForRestore: true }));
    await rename(media, join(root, "offline"));
    expect(unwrap(await service.acquire(request)).lease.id).toBe(lease.id);
    expect(await readFile(join(lease.path, "tracked.bin"))).toEqual(pointer);
    expect(existsSync(join(lease.path, "outside"))).toBe(false);
    expect(existsSync(join(lease.path, "src", "index.ts"))).toBe(true);
    expect(await git(lease.path, ["status", "--porcelain"])).toBe("");
  });

  test("refuses Git LFS content that a clean filter misreports as the original pointer", { timeout: 45_000 }, async () => {
    const { storageRoot, repositoryRoot } = await createLfsFixture();
    // Isolate Git before checkout. Changing global configuration afterwards
    // also changes how Git compares CRLF files unrelated to the LFS filter.
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(storageRoot, "no-global-config"));
    try {
      await git(repositoryRoot, ["config", "core.autocrlf", "true"]);
      const service = new EphemeralWorktreeService({ storageRoot });
      unwrap(await service.initialize());
      const sessionId = "lfs-changed";
      const { lease } = unwrap(await service.acquire({ sessionId, cwd: repositoryRoot }));
      await git(repositoryRoot, ["config", "--unset", "filter.lfs.process"]);
      await git(repositoryRoot, ["config", "filter.lfs.clean", "cat >/dev/null && git show HEAD:tracked.bin"]);
      // Force Git to check the text files even outside its racy-index window.
      const old = new Date("2000-01-01T00:00:00Z");
      for (const name of [".gitattributes", ".gitignore", "src/index.ts", "tracked.txt"]) {
        await utimes(join(lease.path, name), old, old);
      }
      const file = join(lease.path, "tracked.bin");
      await writeFile(file, "different");
      expect(await git(lease.path, ["status", "--porcelain"])).toBe("");
      expectFailure(await service.release(sessionId, { retainForRestore: true }), "SESSION_CONFLICT");
      expect(await readFile(file, "utf8")).toBe("different");
      expect((await readdir(dirname(lease.path))).filter(name => name.startsWith("lfs-"))).toHaveLength(0);
    } finally { vi.unstubAllEnvs(); }
  });

  test("transfers offline Git LFS contents with the user's stash on deletion", { timeout: 80_000 }, async () => {
    const { storageRoot, repositoryRoot, media, root } = await createLfsFixture();
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    const sessionId = "lfs-delete";
    const { lease } = unwrap(await service.acquire({ sessionId, cwd: repositoryRoot }));
    const edited = Buffer.from([8, 0, 9, 254, 1, 0]);
    await writeFile(join(lease.path, "tracked.bin"), edited);
    unwrap(await service.release(sessionId, { retainForRestore: true }));
    await rename(media, join(root, "offline"));
    expect(unwrap(await service.release(sessionId)).status).toBe("destroyed");
    await git(repositoryRoot, ["stash", "apply", "--index", "stash@{0}"]);
    expect(await readFile(join(repositoryRoot, "tracked.bin"))).toEqual(edited);
    expect((await readdir(storageRoot)).filter(name => name.startsWith("repo-"))).toHaveLength(0);
  });

  test("keeps the original Git LFS checkout when private storage has no free space", { timeout: 50_000 }, async () => {
    const { storageRoot, repositoryRoot, payload } = await createLfsFixture();
    const service = new EphemeralWorktreeService({ storageRoot });
    unwrap(await service.initialize());
    const sessionId = "lfs-space";
    const { lease } = unwrap(await service.acquire({ sessionId, cwd: repositoryRoot }));
    const disk = await fs.statfs(storageRoot, { bigint: true });
    const space = vi.spyOn(fs, "statfs").mockResolvedValue({ ...disk, bavail: 0n });
    try {
      expectFailure(await service.release(sessionId, { retainForRestore: true }), "STORAGE_UNSAFE");
      expect(space).toHaveBeenCalled();
    } finally { space.mockRestore(); }
    expect(await readFile(join(lease.path, "tracked.bin"))).toEqual(payload);
    expect((await readdir(dirname(lease.path))).filter(name => name.startsWith("lfs-"))).toHaveLength(0);
    expect(unwrap(await service.release(sessionId, { retainForRestore: true })).pathRemoved).toBe(true);
  });

  test("reopens a Git LFS archive when a lock stopped clean checkout removal", { timeout: 75_000 }, async () => {
    const { storageRoot, repositoryRoot, media, root } = await createLfsFixture();
    const service = new EphemeralWorktreeService({ storageRoot, recycle: true });
    unwrap(await service.initialize());
    const sessionId = "lfs-locked";
    const { lease } = unwrap(await service.acquire({ sessionId, cwd: repositoryRoot }));
    const edited = Buffer.from([8, 0, 9, 254, 1, 0]);
    const file = join(lease.path, "tracked.bin");
    await writeFile(file, edited);
    await git(repositoryRoot, ["worktree", "lock", lease.path]);
    expectFailure(await service.release(sessionId, { retainForRestore: true }), "SESSION_CONFLICT");
    await git(repositoryRoot, ["worktree", "unlock", lease.path]);
    await rename(media, join(root, "offline"));
    const late = join(lease.path, "late.txt");
    await writeFile(late, "local work", { flag: "wx" });
    expectFailure(await service.acquire({ sessionId, cwd: repositoryRoot }), "SESSION_CONFLICT");
    expect(await readFile(late, "utf8")).toBe("local work");
    await unlink(late);
    const recovered = unwrap(await service.acquire({ sessionId, cwd: repositoryRoot }));
    expect(recovered.lease.id).toBe(lease.id);
    expect(await readFile(file)).toEqual(edited);
    expect((await readdir(dirname(lease.path))).filter(name => name.startsWith("lfs-"))).toHaveLength(0);
  });

  test("replays only an exact release and distinguishes a removed checkout from lost owner state", async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const acquired = unwrap(await service.acquire({ sessionId: "exact-release", cwd: fixture.repositoryRoot }));
    const exact = {
      sessionId: acquired.lease.sessionId,
      leaseId: acquired.lease.id,
      path: acquired.lease.path,
      repositoryRoot: acquired.lease.repositoryRoot,
      branch: acquired.lease.branch,
      source: acquired.lease.source,
      acquiredAt: acquired.lease.acquiredAt
    };

    expectFailure(await service.releaseExact({ ...exact, leaseId: "0".repeat(24) }), "SESSION_CONFLICT");
    expectFailure(await service.releaseExact({ ...exact, sessionId: "another-session" }), "SESSION_CONFLICT");
    expectFailure(await service.releaseExact({ ...exact, path: `${exact.path}-stale` }), "SESSION_CONFLICT");
    expectFailure(await service.releaseExact({ ...exact, branch: `${exact.branch}-stale` }), "SESSION_CONFLICT");
    expectFailure(await service.releaseExact({
      ...exact,
      source: { ...exact.source, ref: `${exact.source.ref}-stale` }
    }), "SESSION_CONFLICT");
    expectFailure(await service.releaseExact({ ...exact, acquiredAt: exact.acquiredAt + 1 }), "SESSION_CONFLICT");
    expect(service.snapshot().active).toHaveLength(1);

    expect(unwrap(await service.releaseExact(exact))).toMatchObject({
      status: "destroyed",
      pathRemoved: true
    });
    expect(unwrap(await service.releaseExact(exact))).toEqual({ status: "not_found" });

    await mkdir(exact.path, { recursive: true });
    expectFailure(await service.releaseExact(exact), "SESSION_CONFLICT");
  });

  test("removes committed checkouts while preserving their branch and honors explicit keep markers", { timeout: 15_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());

    const committed = unwrap(await service.acquire({ sessionId: "committed", cwd: fixture.repositoryRoot }));
    await writeFile(join(committed.lease.path, "completed.txt"), "retained\n", "utf8");
    await git(committed.lease.path, ["add", "completed.txt"]);
    await git(committed.lease.path, ["commit", "-m", "retain completed task"]);
    expect(unwrap(await service.release("committed"))).toMatchObject({
      status: "destroyed",
      pathRemoved: true,
      branchPreserved: true
    });
    await expect(lstat(committed.lease.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await git(fixture.repositoryRoot, ["show", `${committed.lease.branch}:completed.txt`])).toBe("retained\n");

    const marked = unwrap(await service.acquire({ sessionId: "marked", cwd: fixture.repositoryRoot }));
    await writeFile(join(marked.lease.path, ".worktree-keep"), "owner requested recovery\n", "utf8");
    expect(unwrap(await service.releaseExact({
      sessionId: marked.lease.sessionId,
      leaseId: marked.lease.id,
      path: marked.lease.path,
      repositoryRoot: marked.lease.repositoryRoot,
      branch: marked.lease.branch,
      source: marked.lease.source,
      acquiredAt: marked.lease.acquiredAt
    }))).toMatchObject({
      status: "preserved",
      reason: "keep",
      pathRemoved: false
    });
    expect(await readFile(join(marked.lease.path, ".worktree-keep"), "utf8")).toContain("owner requested");
  });

  test("restores a live dirty worktree and removes already released checkouts after restart", { timeout: 15_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const firstService = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await firstService.initialize());
    const active = unwrap(await firstService.acquire({ sessionId: "active", cwd: fixture.repositoryRoot }));
    const released = unwrap(await firstService.acquire({ sessionId: "released", cwd: fixture.repositoryRoot }));
    expect(unwrap(await firstService.release("released"))).toMatchObject({ status: "destroyed", pathRemoved: true });
    await writeFile(join(active.lease.path, "unfinished.txt"), "uncommitted\n", "utf8");
    firstService.dispose();

    const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    const sweep = unwrap(await restarted.initialize({ retainSessionIds: ["active"] }));
    expect(sweep).toMatchObject({ removed: 0, preserved: 1 });
    expect(sweep.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: active.lease.id, status: "preserved", reason: "live_session" })
    ]));
    expect(await readFile(join(active.lease.path, "unfinished.txt"), "utf8")).toBe("uncommitted\n");
    await expect(lstat(released.lease.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await gitBranchExists(fixture.repositoryRoot, active.lease.branch)).toBe(true);
    expect(await gitBranchExists(fixture.repositoryRoot, released.lease.branch)).toBe(true);
    expect(restarted.snapshot()).toMatchObject({ residualCount: 0 });
    expect(restarted.snapshot().active).toHaveLength(1);
    expect(restarted.snapshot().active[0]?.acquiredAt).toBe(active.lease.acquiredAt);

    const state = JSON.parse(await readFile(join(fixture.storageRoot, "state.json"), "utf8")) as {
      readonly entries: readonly unknown[];
    };
    expect(state.entries).toHaveLength(1);
  });

  test("archives tracked, staged, and untracked changes without polluting the shared stash", { timeout: 15_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const acquired = unwrap(await service.acquire({ sessionId: "restorable-owner", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "changed while archived\n", "utf8");
    await writeFile(join(acquired.lease.path, "new-file.txt"), "untracked content\n", "utf8");
    await git(acquired.lease.path, ["add", "tracked.txt"]);

    expect(unwrap(await service.previewRemoval({
      sessionId: "restorable-owner",
      leaseId: acquired.lease.id
    }))).toEqual({ state: "active", gitOperation: false, dirty: true });

    expect(unwrap(await service.release("restorable-owner", { retainForRestore: true }))).toMatchObject({
      status: "preserved",
      reason: "restorable",
      pathRemoved: true,
      branchPreserved: true
    });
    expect(unwrap(await service.previewRemoval({
      sessionId: "restorable-owner",
      leaseId: acquired.lease.id
    }))).toEqual({ state: "preserved", gitOperation: false, dirty: true });
    await expect(lstat(acquired.lease.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await gitBranchExists(fixture.repositoryRoot, acquired.lease.branch)).toBe(true);
    const cleanupStash = await git(fixture.repositoryRoot, ["stash", "list", "--format=%H%x09%gs"]);
    expect(cleanupStash).toBe("");

    const restored = unwrap(await service.acquire({ sessionId: "restorable-owner", cwd: fixture.repositoryRoot }));
    expect(restored).toMatchObject({ existing: true });
    expect(restored.lease.id).toBe(acquired.lease.id);
    expect(restored.lease.path).toBe(acquired.lease.path);
    expect((await readFile(join(restored.lease.path, "tracked.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("changed while archived\n");
    expect((await readFile(join(restored.lease.path, "new-file.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("untracked content\n");
    expect(await git(restored.lease.path, ["diff", "--cached", "--name-only"])).toBe("tracked.txt\n");
    expect(await git(fixture.repositoryRoot, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/joko/worktree-snapshots"
    ])).toBe("");
    expect(await git(fixture.repositoryRoot, ["stash", "list", "--format=%H%x09%gs"])).toBe(cleanupStash);
  });

  test("reopens the exact conflicted merge across restart and refuses an occupied Session slot", { timeout: 45_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const sessionId = "conflicted-merge";
    const { lease } = unwrap(await service.acquire({ sessionId, cwd: fixture.repositoryRoot }));
    await writeFile(join(fixture.repositoryRoot, "tracked.txt"), "main change\n");
    await git(fixture.repositoryRoot, ["commit", "-am", "main change"]);
    await writeFile(join(lease.path, "tracked.txt"), "Session change\n");
    await git(lease.path, ["commit", "-am", "Session change"]);
    await writeFile(join(lease.path, "src", "index.ts"), "pending autostash\n");
    await expect(git(lease.path, ["merge", "--autostash", "main"])).rejects.toThrow();
    await writeFile(join(lease.path, "staged.txt"), "index bytes\n");
    await git(lease.path, ["add", "staged.txt"]);
    await writeFile(join(lease.path, "staged.txt"), "worktree bytes\n");
    const binary = Buffer.from([0, 255, 13, 10, 168]);
    await writeFile(join(lease.path, "binary"), binary);
    await writeFile(join(lease.path, "private.ignored"), binary);
    const conflict = await readFile(join(lease.path, "tracked.txt"));
    const index = await git(lease.path, ["ls-files", "--stage", "-z"]);
    const status = await git(lease.path, ["status", "--porcelain=v2", "-z"]);
    const mergeParent = await git(lease.path, ["rev-parse", "MERGE_HEAD"]);
    const autostash = (await git(lease.path, ["rev-parse", "MERGE_AUTOSTASH"])).trim();
    const autoMerge = (await git(lease.path, ["rev-parse", "AUTO_MERGE"])).trim();
    expect(await git(lease.path, ["ls-files", "--unmerged"])).toMatch(/ 3\ttracked\.txt/u);
    const archive = () => service.release(sessionId, { retainForRestore: true });
    expect(unwrap(await archive())).toMatchObject({ reason: "restorable", pathRemoved: true });
    expect(unwrap(await archive())).toMatchObject({ reason: "restorable", pathRemoved: true });
    await expect(lstat(lease.path)).rejects.toMatchObject({ code: "ENOENT" });
    const saved = join(dirname(lease.path), `operation-${lease.id}`);
    expect(await git(saved, ["symbolic-ref", "--short", "HEAD"])).toBe(`${lease.branch}\n`);
    await git(fixture.repositoryRoot, ["reflog", "expire", "--expire=now", "--all"]);
    await git(fixture.repositoryRoot, ["gc", "--prune=now"]);
    expect(await git(saved, ["cat-file", "-t", autoMerge])).toBe("tree\n");
    expect(await git(saved, ["show", `${autostash}:src/index.ts`])).toBe("pending autostash\n");
    await expect(acquireWorktreeSourceUse(saved, "other-writer", new AbortController())).rejects.toMatchObject({ code: "SESSION_CONFLICT" });
    service.dispose();

    const reopened = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    expect(unwrap(await reopened.initialize({ preserveSessionIds: [sessionId] }))).toMatchObject({ removed: 0, preserved: 1 });
    expect(unwrap(await reopened.previewRemoval({ sessionId, leaseId: lease.id }))).toEqual({ state: "preserved", gitOperation: true, dirty: true });
    await git(fixture.repositoryRoot, ["worktree", "add", "--detach", lease.path, "HEAD"]);
    expectFailure(await reopened.acquire({ sessionId, cwd: fixture.repositoryRoot }), "SESSION_CONFLICT");
    expectFailure(await reopened.release(sessionId), "SESSION_CONFLICT");
    expect((await readFile(join(lease.path, "tracked.txt"), "utf8")).trim()).toBe("main change");
    expect(await git(saved, ["ls-files", "--stage", "-z"])).toBe(index);
    await git(fixture.repositoryRoot, ["worktree", "remove", lease.path]);

    // A native rename landed but Git did not finish its backlink or the service state.
    await rename(saved, lease.path);
    expect(unwrap(await reopened.acquire({ sessionId, cwd: fixture.repositoryRoot })).lease).toEqual(lease);
    expect(await git(lease.path, ["ls-files", "--stage", "-z"])).toBe(index);
    expect(await git(lease.path, ["status", "--porcelain=v2", "-z"])).toBe(status);
    expect(await git(lease.path, ["rev-parse", "MERGE_HEAD"])).toBe(mergeParent);
    expect(await readFile(join(lease.path, "tracked.txt"))).toEqual(conflict);
    expect(await readFile(join(lease.path, "staged.txt"), "utf8")).toBe("worktree bytes\n");
    expect(await readFile(join(lease.path, "binary"))).toEqual(binary);
    expect(await readFile(join(lease.path, "private.ignored"))).toEqual(binary);
    await writeFile(join(lease.path, "tracked.txt"), "resolved\n");
    await git(lease.path, ["add", "tracked.txt"]);
    await git(lease.path, ["commit", "--no-edit"]);
    expect(await git(lease.path, ["rev-parse", "HEAD^2"])).toBe(mergeParent);
    expect(await git(fixture.repositoryRoot, ["for-each-ref", "--format=%(refname)", "refs/joko/worktree-operations"])).toBe("");
    reopened.dispose();
  });

  test.each(["active", "archived"] as const)("preserves a status-clean pending merge on deletion of the %s Session", { timeout: 30_000 }, async state => {
    const fixture = await createRepositoryFixture();
    const sessionId = "clean-pending-merge";
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot, recycle: true });
    unwrap(await service.initialize());
    const { lease } = unwrap(await service.acquire({ sessionId, cwd: fixture.repositoryRoot }));
    await git(fixture.repositoryRoot, ["commit", "--allow-empty", "-m", "same tree"]);
    await git(lease.path, ["merge", "--no-ff", "--no-commit", "main"]);
    expect(await git(lease.path, ["status", "--porcelain"])).toBe("");
    const parent = await git(lease.path, ["rev-parse", "MERGE_HEAD"]);
    expect(unwrap(await service.previewRemoval({ sessionId, leaseId: lease.id }))).toEqual({ state: "active", gitOperation: true, dirty: true });
    if (state === "archived") {
      expect(unwrap(await service.release(sessionId, { retainForRestore: true }))).toMatchObject({ reason: "restorable", pathRemoved: true });
    }
    expect(unwrap(await service.release(sessionId))).toMatchObject({ status: "destroyed", pathRemoved: true, branchPreserved: true });
    expect(await persistedEntries(fixture.storageRoot)).toHaveLength(0);
    await expect(lstat(lease.path)).rejects.toMatchObject({ code: "ENOENT" });
    const saved = join(dirname(lease.path), `operation-${lease.id}`);
    const listing = await git(fixture.repositoryRoot, ["worktree", "list", "--porcelain", "-z"]);
    expect(listing.split("\0").filter(field => field.startsWith("worktree ")).map(field => resolve(field.slice(9)))).toContain(saved);
    expect(await git(saved, ["rev-parse", "MERGE_HEAD"])).toBe(parent);
    const use = await acquireWorktreeSourceUse(saved, "repository-owner", new AbortController());
    await use.verify();
    await use.release({ writerRetired: true });
    await git(saved, ["commit", "--no-edit"]);
    expect(await git(saved, ["rev-parse", "HEAD^2"])).toBe(parent);
    service.dispose();
  });

  test("preserves the detached HEAD, index and replay state of a conflicted rebase", { timeout: 35_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const sessionId = "paused-rebase";
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const { lease } = unwrap(await service.acquire({ sessionId, cwd: fixture.repositoryRoot }));
    await writeFile(join(lease.path, "tracked.txt"), "Session patch\n");
    await git(lease.path, ["commit", "-am", "Session patch"]);
    await writeFile(join(fixture.repositoryRoot, "tracked.txt"), "upstream\n");
    await git(fixture.repositoryRoot, ["commit", "-am", "upstream"]);
    await expect(git(lease.path, ["rebase", "main"])).rejects.toThrow();
    await expect(git(lease.path, ["symbolic-ref", "--quiet", "HEAD"])).rejects.toThrow();
    const heads = ["rev-parse", "HEAD", "REBASE_HEAD", `refs/heads/${lease.branch}`];
    const before = await git(lease.path, heads);
    const index = await git(lease.path, ["ls-files", "--stage"]);
    expect(unwrap(await service.previewRemoval({ sessionId, leaseId: lease.id }))).toEqual({ state: "active", gitOperation: true, dirty: true });
    expect(unwrap(await service.release(sessionId, { retainForRestore: true }))).toMatchObject({ reason: "restorable", pathRemoved: true });
    service.dispose();
    const live = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await live.initialize({ retainSessionIds: [sessionId] }));
    expect(unwrap(await live.acquire({ sessionId, cwd: fixture.repositoryRoot })).lease).toEqual(lease);
    expect(await git(lease.path, heads)).toBe(before);
    expect(await git(lease.path, ["ls-files", "--stage"])).toBe(index);
    await writeFile(join(lease.path, "tracked.txt"), "resolved replay\n");
    await git(lease.path, ["add", "tracked.txt"]);
    await git(lease.path, ["-c", "core.editor=true", "rebase", "--continue"]);
    expect((await git(lease.path, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(lease.branch);
    expect(await git(lease.path, ["rev-parse", "HEAD^"])).toBe(await git(fixture.repositoryRoot, ["rev-parse", "main"]));
    live.dispose();
  });

  test.each([false, true])("restores a running Git bisect across archival (no checkout %s)", { timeout: 35_000 }, async noCheckout => {
    const fixture = await createRepositoryFixture();
    const sessionId = "bisect-session";
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const { lease } = unwrap(await service.acquire({ sessionId, cwd: fixture.repositoryRoot }));
    const good = (await git(lease.path, ["rev-parse", "HEAD"])).trim();
    await git(lease.path, ["commit", "--allow-empty", "-m", "intermediate"]);
    await git(lease.path, ["commit", "--allow-empty", "-m", "bad"]);
    const bad = await git(lease.path, ["rev-parse", "HEAD"]);
    await git(lease.path, ["bisect", "start", ...(noCheckout ? ["--no-checkout"] : []), "HEAD", good]);
    expect(await git(lease.path, ["status", "--porcelain"])).toBe("");
    const revision = ["rev-parse", noCheckout ? "BISECT_HEAD" : "HEAD"];
    const selected = await git(lease.path, revision);
    const log = await git(lease.path, ["bisect", "log"]);
    const refs = ["for-each-ref", "--format=%(refname) %(objectname)", "refs/bisect/"];
    const marks = await git(lease.path, refs);
    expect(unwrap(await service.previewRemoval({ sessionId, leaseId: lease.id }))).toEqual({ state: "active", gitOperation: true, dirty: true });
    expect(unwrap(await service.release(sessionId, { retainForRestore: true }))).toMatchObject({ reason: "restorable", pathRemoved: true });
    service.dispose();
    await git(fixture.repositoryRoot, ["gc", "--prune=now"]);

    const reopened = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await reopened.initialize({ retainSessionIds: [sessionId] }));
    expect(unwrap(await reopened.acquire({ sessionId, cwd: fixture.repositoryRoot })).lease).toEqual(lease);
    expect(await git(lease.path, revision)).toBe(selected);
    expect(await git(lease.path, refs)).toBe(marks);
    expect(await git(lease.path, ["bisect", "log"])).toBe(log);
    await git(lease.path, ["bisect", "reset"]);
    expect((await git(lease.path, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(lease.branch);
    expect(await git(lease.path, ["rev-parse", "HEAD"])).toBe(bad);
    reopened.dispose();
  });

  test("archives an unmerged index without operation markers", { timeout: 25_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const sessionId = "unmerged-index";
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const { lease } = unwrap(await service.acquire({ sessionId, cwd: fixture.repositoryRoot }));
    const base = (await git(lease.path, ["rev-parse", "HEAD:tracked.txt"])).trim();
    const theirs = (await git(lease.path, ["hash-object", "-w", "--stdin"], "index-only change\n")).trim();
    await git(lease.path, ["update-index", "--index-info"], `0 ${"0".repeat(base.length)}\ttracked.txt\n100644 ${base} 1\ttracked.txt\n100644 ${theirs} 3\ttracked.txt\n`);
    const unmerged = await git(lease.path, ["ls-files", "--unmerged"]);
    expect(unmerged).toContain(`100644 ${theirs} 3\ttracked.txt`);
    expect(unwrap(await service.previewRemoval({ sessionId, leaseId: lease.id }))).toEqual({
      state: "active", gitOperation: true, dirty: true
    });
    expect(unwrap(await service.release(sessionId, { retainForRestore: true }))).toMatchObject({ reason: "restorable", pathRemoved: true });
    await expect(lstat(lease.path)).rejects.toMatchObject({ code: "ENOENT" });
    await git(fixture.repositoryRoot, ["gc", "--prune=now"]);
    unwrap(await service.acquire({ sessionId, cwd: fixture.repositoryRoot }));
    expect(await git(lease.path, ["ls-files", "--unmerged"])).toBe(unmerged);
    expect(await git(lease.path, ["cat-file", "-p", theirs])).toBe("index-only change\n");
    service.dispose();
  });

  test("honors Git locks, late keep markers and the recorded recovery ref during operation recycling", { timeout: 35_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const sessionId = "guarded-operation";
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const { lease } = unwrap(await service.acquire({ sessionId, cwd: fixture.repositoryRoot }));
    await git(fixture.repositoryRoot, ["commit", "--allow-empty", "-m", "merge candidate"]);
    await git(lease.path, ["merge", "--no-ff", "--no-commit", "main"]);
    const parent = await git(lease.path, ["rev-parse", "MERGE_HEAD"]);
    const admin = (await git(lease.path, ["rev-parse", "--absolute-git-dir"])).trim();
    await writeFile(join(admin, "index.lock"), "busy");
    const archive = () => service.release(sessionId, { retainForRestore: true });
    expectFailure(await archive(), "SESSION_CONFLICT");
    expect(await git(lease.path, ["rev-parse", "MERGE_HEAD"])).toBe(parent);
    await unlink(join(admin, "index.lock"));
    let guardChecks = 0;
    expect(unwrap(await service.release(sessionId, { retainForRestore: true }, async () => {
      if (++guardChecks === 2) await writeFile(join(lease.path, ".worktree-keep"), "");
      return true;
    }))).toMatchObject({ reason: "keep", pathRemoved: false });
    expect(unwrap(await service.previewRemoval({ sessionId, leaseId: lease.id }))).toEqual({ state: "active", gitOperation: true, dirty: true });
    await unlink(join(lease.path, ".worktree-keep"));
    expect(unwrap(await archive())).toMatchObject({ reason: "restorable", pathRemoved: true });
    const ref = `refs/joko/worktree-operations/${lease.id}`;
    const pin = (await git(fixture.repositoryRoot, ["rev-parse", ref])).trim();
    await git(fixture.repositoryRoot, ["update-ref", "-d", ref, pin]);
    expectFailure(await service.acquire({ sessionId, cwd: fixture.repositoryRoot }), "SESSION_CONFLICT");
    await expect(lstat(lease.path)).rejects.toMatchObject({ code: "ENOENT" });
    await git(fixture.repositoryRoot, ["update-ref", ref, pin, ""]);
    unwrap(await service.acquire({ sessionId, cwd: fixture.repositoryRoot }));
    expect(await git(lease.path, ["rev-parse", "MERGE_HEAD"])).toBe(parent);
    service.dispose();
  });

  test("fails closed when a dirty archive loses its required owner ref", { timeout: 20_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const acquired = unwrap(await service.acquire({ sessionId: "missing-required-ref", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "required staged state\n", "utf8");
    await writeFile(join(acquired.lease.path, "required-new.txt"), "required untracked state\n", "utf8");
    await git(acquired.lease.path, ["add", "tracked.txt"]);
    unwrap(await service.release("missing-required-ref", { retainForRestore: true }));
    const snapshotSha = await snapshotRefSha(fixture.repositoryRoot, "missing-required-ref");
    expect(snapshotSha).toMatch(/^[a-f0-9]{40,64}$/u);
    await git(fixture.repositoryRoot, [
      "update-ref", "-d", `refs/joko/worktree-snapshots/${ownerKey("missing-required-ref")}`, snapshotSha
    ]);

    expectFailure(await service.previewRemoval({
      sessionId: "missing-required-ref",
      leaseId: acquired.lease.id
    }), "STATE_CORRUPT");
    expectFailure(
      await service.acquire({ sessionId: "missing-required-ref", cwd: fixture.repositoryRoot }),
      "STATE_CORRUPT"
    );
    await expect(lstat(acquired.lease.path)).rejects.toMatchObject({ code: "ENOENT" });
    const state = await persistedEntries(fixture.storageRoot);
    expect(state[0]?.["archiveSnapshot"]).toMatchObject({ kind: "dirty", sha: snapshotSha });
  });

  test("records a clean archive explicitly and restores it without an owner ref", { timeout: 15_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const acquired = unwrap(await service.acquire({ sessionId: "clean-owner", cwd: fixture.repositoryRoot }));

    expect(unwrap(await service.release("clean-owner", { retainForRestore: true }))).toMatchObject({
      status: "preserved",
      reason: "restorable",
      pathRemoved: true
    });
    expect(unwrap(await service.previewRemoval({
      sessionId: "clean-owner",
      leaseId: acquired.lease.id
    }))).toEqual({ state: "preserved", gitOperation: false, dirty: false });
    expect((await persistedEntries(fixture.storageRoot))[0]?.["archiveSnapshot"]).toMatchObject({ kind: "clean" });
    expect(await snapshotRefSha(fixture.repositoryRoot, "clean-owner")).toBe("");

    const branchHead = (await git(fixture.repositoryRoot, ["rev-parse", acquired.lease.branch])).trim();
    await git(fixture.repositoryRoot, [
      "update-ref", `refs/joko/worktree-snapshots/${ownerKey("clean-owner")}`, branchHead
    ]);
    expectFailure(await service.previewRemoval({
      sessionId: "clean-owner",
      leaseId: acquired.lease.id
    }), "SESSION_CONFLICT");
    await git(fixture.repositoryRoot, [
      "update-ref", "-d", `refs/joko/worktree-snapshots/${ownerKey("clean-owner")}`, branchHead
    ]);

    const restored = unwrap(await service.acquire({ sessionId: "clean-owner", cwd: fixture.repositoryRoot }));
    expect((await readFile(join(restored.lease.path, "tracked.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("initial\n");
    expect((await persistedEntries(fixture.storageRoot))[0]?.["archiveSnapshot"]).toBeUndefined();
  });

  test.each(["local object", "matching origin", "moved origin", "missing object"] as const)(
    "recovers a clean archive at its original commit with a %s",
    { timeout: 30_000 },
    async (source) => {
      const fixture = await createRepositoryFixture();
      const { storageRoot, repositoryRoot } = fixture;
      const first = new EphemeralWorktreeService({ storageRoot, recycle: true });
      unwrap(await first.initialize());
      const request = { sessionId: "clean-archived-branch", cwd: repositoryRoot };
      const { lease } = unwrap(await first.acquire(request));
      const archiveFile = join(lease.path, "clean-archive.txt");
      await writeFile(archiveFile, "Original committed bytes\n");
      await git(lease.path, ["add", "clean-archive.txt"]);
      await git(lease.path, ["commit", "-m", "original archive commit"]);
      const archivedTip = (await git(lease.path, ["rev-parse", "HEAD"])).trim();
      expect(unwrap(await first.release(request.sessionId, { retainForRestore: true })))
        .toMatchObject({ reason: "restorable", pathRemoved: true });
      const archivedEntry = (await persistedEntries(storageRoot))[0];
      expect(archivedEntry?.["archiveSnapshot"]).toMatchObject({ kind: "clean", branchHeadSha: archivedTip });
      first.dispose();

      const remoteRef = `refs/remotes/origin/${lease.branch}`;
      const localRef = `refs/heads/${lease.branch}`;
      const remoteTip = source === "matching origin" ? archivedTip
        : source === "moved origin" ? (await git(repositoryRoot, ["rev-parse", "main"])).trim()
          : undefined;
      if (remoteTip !== undefined) await git(repositoryRoot, ["update-ref", remoteRef, remoteTip]);
      await git(repositoryRoot, ["branch", "-D", "--", lease.branch]);
      if (source === "missing object") {
        await git(repositoryRoot, ["reflog", "expire", "--expire=now", "--all"]);
        await git(repositoryRoot, ["gc", "--prune=now"]);
        await expect(git(repositoryRoot, ["cat-file", "-t", archivedTip])).rejects.toThrow();
      }

      const restarted = new EphemeralWorktreeService({ storageRoot, recycle: true });
      unwrap(await restarted.initialize({ preserveSessionIds: [request.sessionId] }));
      if (source === "moved origin" || source === "missing object") {
        expectFailure(await restarted.acquire(request), "SESSION_CONFLICT");
        await expect(lstat(lease.path)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(git(repositoryRoot, ["show-ref", "--verify", "--quiet", localRef])).rejects.toThrow();
        expect((await persistedEntries(storageRoot))[0]?.["archiveSnapshot"]).toEqual(archivedEntry?.["archiveSnapshot"]);
      } else {
        expect(unwrap(await restarted.acquire(request)).lease).toEqual(lease);
        expect((await git(lease.path, ["rev-parse", "HEAD"])).trim()).toBe(archivedTip);
        expect((await readFile(archiveFile, "utf8")).trim()).toBe("Original committed bytes");
      }
      if (remoteTip !== undefined) {
        expect((await git(repositoryRoot, ["rev-parse", remoteRef])).trim()).toBe(remoteTip);
      }
      restarted.dispose();
    }
  );

  test("advances only an opted-in clean rebuild when the remote default includes the archived changes", { timeout: 45_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const remote = join(fixture.root, "remote.git");
    await git(fixture.root, ["init", "--bare", "--initial-branch=main", remote]);
    await git(fixture.repositoryRoot, ["remote", "add", "origin", remote]);
    await git(fixture.repositoryRoot, ["push", "origin", "main"]);
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot, recycle: true });
    unwrap(await service.initialize());

    const automatic = { sessionId: "automatic-clean", cwd: fixture.repositoryRoot };
    const { lease } = unwrap(await service.acquire(automatic));
    await writeFile(join(lease.path, "task.txt"), "archived task change\n");
    await git(lease.path, ["add", "task.txt"]);
    await git(lease.path, ["commit", "-m", "task branch change"]);
    await git(lease.path, ["push", "-u", "origin", lease.branch]);
    const archivedHead = (await git(lease.path, ["rev-parse", "HEAD"])).trim();
    expect(unwrap(await service.release(automatic.sessionId, { retainForRestore: true })).pathRemoved).toBe(true);

    const manual = { sessionId: "manual-clean", cwd: fixture.repositoryRoot, sourceRef: archivedHead };
    const dirty = { ...manual, sessionId: "automatic-dirty" };
    const unmerged = { ...manual, sessionId: "automatic-unmerged" };
    const open = { ...manual, sessionId: "automatic-already-open" };
    const manualLease = unwrap(await service.acquire(manual)).lease;
    const dirtyLease = unwrap(await service.acquire(dirty)).lease;
    const unmergedLease = unwrap(await service.acquire(unmerged)).lease;
    const openLease = unwrap(await service.acquire(open)).lease;
    await git(manualLease.path, ["push", "-u", "origin", manualLease.branch]);
    await writeFile(join(dirtyLease.path, "task.txt"), "dirty task change\n");
    await writeFile(join(unmergedLease.path, "unmerged.txt"), "only on the task branch\n");
    await git(unmergedLease.path, ["add", "unmerged.txt"]);
    await git(unmergedLease.path, ["commit", "-m", "unmerged task change"]);
    const unmergedHead = (await git(unmergedLease.path, ["rev-parse", "HEAD"])).trim();
    for (const request of [manual, dirty, unmerged]) {
      expect(unwrap(await service.release(request.sessionId, { retainForRestore: true })).pathRemoved).toBe(true);
    }

    await git(fixture.repositoryRoot, ["cherry-pick", "--no-commit", archivedHead]);
    await writeFile(join(fixture.repositoryRoot, "remote.txt"), "new default branch file\n");
    await git(fixture.repositoryRoot, ["add", "remote.txt"]);
    await git(fixture.repositoryRoot, ["commit", "-m", "squash task change with other work"]);
    const expectedHead = (await git(fixture.repositoryRoot, ["rev-parse", "HEAD"])).trim();
    await git(fixture.repositoryRoot, ["push", "origin", "main"]);

    const automaticOptions = { mayRefreshMergedArchive: () => true };
    const restored = unwrap(await service.acquire(automatic, automaticOptions));
    expect(restored).toEqual({
      lease,
      existing: true,
      mergedRefresh: {
        worktreePath: lease.path,
        branch: lease.branch,
        baseRef: "refs/remotes/origin/main",
        baseLabel: "origin/main",
        head: expectedHead,
        previousHead: archivedHead
      }
    });
    expect((await git(lease.path, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(lease.branch);
    expect((await git(lease.path, ["rev-parse", "HEAD"])).trim()).toBe(expectedHead);
    expect(await readFile(join(lease.path, "remote.txt"), "utf8")).toMatch(/new default branch file/u);
    await expect(git(lease.path, ["config", "--get", `branch.${lease.branch}.remote`])).rejects.toThrow();

    const manualRestored = unwrap(await service.acquire(manual));
    expect(manualRestored.mergedRefresh).toBeUndefined();
    expect((await git(manualLease.path, ["config", "--get", `branch.${manualLease.branch}.remote`])).trim()).toBe("origin");
    expect(unwrap(await service.acquire(dirty, automaticOptions)).mergedRefresh).toBeUndefined();
    expect(unwrap(await service.acquire(unmerged, automaticOptions)).mergedRefresh).toBeUndefined();
    expect(unwrap(await service.acquire(open, automaticOptions)).mergedRefresh).toBeUndefined();
    for (const path of [manualLease.path, dirtyLease.path, openLease.path]) {
      expect((await git(path, ["rev-parse", "HEAD"])).trim()).toBe(archivedHead);
    }
    expect((await git(unmergedLease.path, ["rev-parse", "HEAD"])).trim()).toBe(unmergedHead);
    expect(await readFile(join(dirtyLease.path, "task.txt"), "utf8")).toMatch(/dirty task change/u);
  });

  test("refreshes a merged archive across non-colliding ignored files and skips exact or ancestor collisions", { timeout: 45_000 }, async () => {
    const fixture = await createRepositoryFixture();
    await writeFile(join(fixture.repositoryRoot, ".gitignore"), ".env.local\nbuild/\nremote.txt\n");
    await writeFile(join(fixture.repositoryRoot, ".worktreeinclude"), ".env.local\nbuild/\n");
    await writeFile(join(fixture.repositoryRoot, ".env.local"), "SECRET=keep\n");
    await mkdir(join(fixture.repositoryRoot, "build"), { recursive: true });
    await writeFile(join(fixture.repositoryRoot, "build", "cache.txt"), "cached output\n");
    await git(fixture.repositoryRoot, ["add", ".gitignore", ".worktreeinclude"]);
    await git(fixture.repositoryRoot, ["commit", "-m", "configure ignored include files"]);
    const remote = join(fixture.root, "remote.git");
    await git(fixture.root, ["init", "--bare", "--initial-branch=main", remote]);
    await git(fixture.repositoryRoot, ["remote", "add", "origin", remote]);
    await git(fixture.repositoryRoot, ["push", "origin", "main"]);

    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot, recycle: true });
    unwrap(await service.initialize());

    const safeReq = { sessionId: "ignored-non-colliding", cwd: fixture.repositoryRoot };
    const safeLease = unwrap(await service.acquire(safeReq)).lease;
    await writeFile(join(safeLease.path, "feature.txt"), "feature work\n");
    await git(safeLease.path, ["add", "feature.txt"]);
    await git(safeLease.path, ["commit", "-m", "feature commit"]);
    const archivedHead = (await git(safeLease.path, ["rev-parse", "HEAD"])).trim();
    expect(unwrap(await service.release(safeReq.sessionId, { retainForRestore: true })).pathRemoved).toBe(true);

    const collideReq = { sessionId: "ignored-colliding", cwd: fixture.repositoryRoot, sourceRef: archivedHead };
    const collideLease = unwrap(await service.acquire(collideReq)).lease;
    expect(unwrap(await service.release(collideReq.sessionId, { retainForRestore: true })).pathRemoved).toBe(true);

    await git(fixture.repositoryRoot, ["cherry-pick", "--no-commit", archivedHead]);
    await writeFile(join(fixture.repositoryRoot, "added-on-main.txt"), "from main\n");
    await git(fixture.repositoryRoot, ["add", "added-on-main.txt"]);
    await git(fixture.repositoryRoot, ["commit", "-m", "merge feature cleanly"]);
    const safeMainHead = (await git(fixture.repositoryRoot, ["rev-parse", "HEAD"])).trim();
    await git(fixture.repositoryRoot, ["push", "origin", "main"]);

    const safeRestored = unwrap(await service.acquire(safeReq, { mayRefreshMergedArchive: () => true }));
    expect(safeRestored.mergedRefresh).toMatchObject({
      worktreePath: safeLease.path,
      branch: safeLease.branch,
      baseLabel: "origin/main",
      head: safeMainHead,
      previousHead: archivedHead
    });
    expect((await git(safeLease.path, ["rev-parse", "HEAD"])).trim()).toBe(safeMainHead);
    expect((await readFile(join(safeLease.path, ".env.local"), "utf8")).replaceAll("\r\n", "\n")).toBe("SECRET=keep\n");
    expect((await readFile(join(safeLease.path, "build", "cache.txt"), "utf8")).replaceAll("\r\n", "\n")).toBe("cached output\n");

    // Force-track a file inside the ignored `build/` directory on origin/main so restoring `collideReq`
    // (which copies `build/cache.txt` via `.worktreeinclude`) detects the ancestor collision and preserves HEAD.
    await writeFile(join(fixture.repositoryRoot, "build", "tracked-in-main.txt"), "upstream file\n");
    await git(fixture.repositoryRoot, ["add", "-f", "build/tracked-in-main.txt"]);
    await git(fixture.repositoryRoot, ["commit", "-m", "track file under build"]);
    await git(fixture.repositoryRoot, ["push", "origin", "main"]);

    const collideRestored = unwrap(await service.acquire(collideReq, { mayRefreshMergedArchive: () => true }));
    expect(collideRestored.mergedRefresh).toBeUndefined();
    expect((await git(collideLease.path, ["rev-parse", "HEAD"])).trim()).toBe(archivedHead);
    expect((await readFile(join(collideLease.path, "build", "cache.txt"), "utf8")).replaceAll("\r\n", "\n")).toBe("cached output\n");
  });

  test("treats an orphan REBASE_HEAD without rebase directories as clean in removal preview", { timeout: 30_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot, recycle: true });
    unwrap(await service.initialize());
    const { lease } = unwrap(await service.acquire({ sessionId: "orphan-rebase-head", cwd: fixture.repositoryRoot }));
    const head = (await git(lease.path, ["rev-parse", "HEAD"])).trim();
    const gitDir = (await git(lease.path, ["rev-parse", "--absolute-git-dir"])).trim();
    await writeFile(join(gitDir, "REBASE_HEAD"), `${head}\n`, "utf8");
    expect(unwrap(await service.previewRemoval({ sessionId: "orphan-rebase-head", leaseId: lease.id }))).toEqual({
      state: "active",
      gitOperation: false, dirty: false
    });
  });

  test("recovers exact tracked, index, and untracked state from the post-reset crash boundary", { timeout: 30_000 }, async () => {
    const fixture = await createRepositoryFixture();
    await writeFile(join(fixture.repositoryRoot, ".git", "info", "attributes"), "*.txt text eol=crlf\n");
    const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await first.initialize());
    const acquired = unwrap(await first.acquire({ sessionId: "cleanup-exit-owner", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "unstaged at exit\n", "utf8");
    await writeFile(join(acquired.lease.path, "src", "index.ts"), "export const value = 2;\n", "utf8");
    await writeFile(join(acquired.lease.path, "exit-new.txt"), "untracked at exit\n", "utf8");
    await git(acquired.lease.path, ["add", "src/index.ts"]);
    await writeFile(join(fixture.repositoryRoot, "tracked.txt"), "forged stash content\n", "utf8");
    await git(fixture.repositoryRoot, ["stash", "push", "-m", `joko-worktree-clean:${ownerKey("cleanup-exit-owner")}:forged`]);
    unwrap(await first.release("cleanup-exit-owner", { retainForRestore: true }));
    const archived = (await persistedEntries(fixture.storageRoot))[0]?.["archiveSnapshot"] as Readonly<Record<string, unknown>>;
    expect(archived).toMatchObject({ kind: "dirty" });
    const snapshotSha = String(archived["sha"]);
    expect(await snapshotRefSha(fixture.repositoryRoot, "cleanup-exit-owner")).toBe(snapshotSha);
    await git(fixture.repositoryRoot, ["worktree", "add", acquired.lease.path, acquired.lease.branch]);
    await git(acquired.lease.path, ["stash", "apply", "--index", snapshotSha]);
    await rewriteOnlyEntry(fixture.storageRoot, (entry) => ({
      ...entry,
      checkoutCleanup: { sha: snapshotSha },
      updatedAt: Date.now()
    }));
    await git(acquired.lease.path, ["reset", "--hard", "HEAD"]);
    expect(await readFile(join(acquired.lease.path, "exit-new.txt"), "utf8")).toContain("untracked at exit");
    expect(await git(acquired.lease.path, ["diff", "--cached", "--name-only"])).toBe("");
    const stashAfterExit = await git(fixture.repositoryRoot, ["stash", "list", "--format=%H%x09%gs"]);
    expect(stashAfterExit).toContain(`joko-worktree-clean:${ownerKey("cleanup-exit-owner")}:forged`);
    first.dispose();

    const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await restarted.initialize({ retainSessionIds: ["cleanup-exit-owner"] }));
    expect(await readFile(join(acquired.lease.path, "tracked.txt"))).toEqual(Buffer.from("unstaged at exit\r\n"));
    expect((await readFile(join(acquired.lease.path, "src", "index.ts"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("export const value = 2;\n");
    expect(await readFile(join(acquired.lease.path, "exit-new.txt"))).toEqual(Buffer.from("untracked at exit\r\n"));
    expect(await git(acquired.lease.path, ["diff", "--name-only"])).toBe("tracked.txt\n");
    expect(await git(acquired.lease.path, ["diff", "--cached", "--name-only"])).toBe("src/index.ts\n");
    expect(await git(fixture.repositoryRoot, ["stash", "list", "--format=%H%x09%gs"])).toBe(stashAfterExit);
  });

  test.each([
    { edit: "tracked", file: "tracked.txt", bytes: "written while stopped\n" },
    { edit: "staged", file: "tracked.txt", bytes: "archived tracked edit\n", staged: "staged while stopped\n" },
    { edit: "new", file: "new.txt", bytes: "written while stopped\n" },
    { edit: "rewritten", file: "notes.txt", bytes: "written while stopped\n" },
    { edit: "reset tracked line-ending", file: "tracked.txt", bytes: "initial\r\n" },
    { edit: "captured tracked line-ending", file: "tracked.txt", bytes: "archived tracked edit\r\n" },
    { edit: "untracked line-ending", file: "notes.txt", bytes: "archived notes\r\n" }
  ])(
    "preserves a $edit edit made while checkout cleanup was interrupted",
    { timeout: 30_000 }, async ({ file, bytes, staged }) => {
      const fixture = await createRepositoryFixture();
      await writeFile(join(fixture.repositoryRoot, ".git", "info", "attributes"), "*.txt text eol=lf\n");
      const sessionId = "interrupted-cleanup";
      const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
      unwrap(await first.initialize());
      const { lease } = unwrap(await first.acquire({ sessionId, cwd: fixture.repositoryRoot }));
      await writeFile(join(lease.path, "tracked.txt"), "archived tracked edit\n");
      await writeFile(join(lease.path, "notes.txt"), "archived notes\n");
      unwrap(await first.release(sessionId, { retainForRestore: true }));
      const sha = await snapshotRefSha(fixture.repositoryRoot, sessionId);
      await git(fixture.repositoryRoot, ["worktree", "add", lease.path, lease.branch]);
      await git(lease.path, ["stash", "apply", "--index", sha]);
      await rewriteOnlyEntry(fixture.storageRoot, entry => ({ ...entry, checkoutCleanup: { sha } }));
      first.dispose();

      await git(lease.path, ["reset", "--hard", "HEAD"]);
      if (staged !== undefined) {
        await writeFile(join(lease.path, file), staged);
        await git(lease.path, ["add", file]);
      }
      await writeFile(join(lease.path, file), bytes);
      const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
      try {
        const sweep = unwrap(await restarted.initialize({ retainSessionIds: [sessionId] }));
        expect(await readFile(join(lease.path, file))).toEqual(Buffer.from(bytes));
        if (staged !== undefined) expect(await git(lease.path, ["show", `:${file}`])).toBe(staged);
        expect(sweep.records).toMatchObject([{ status: "preserved", reason: "SESSION_CONFLICT" }]);
        expect(await snapshotRefSha(fixture.repositoryRoot, sessionId)).toBe(sha);
      } finally { restarted.dispose(); }
    }
  );

  test("finishes an exact deletion transfer from the post-owner-ref-retirement crash boundary", { timeout: 30_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await first.initialize());
    const acquired = unwrap(await first.acquire({ sessionId: "delete-exit-owner", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "deleted unstaged\n", "utf8");
    await writeFile(join(acquired.lease.path, "src", "index.ts"), "export const value = 3;\n", "utf8");
    await writeFile(join(acquired.lease.path, "deleted-new.txt"), "deleted untracked\n", "utf8");
    await git(acquired.lease.path, ["add", "src/index.ts"]);
    await writeFile(join(fixture.repositoryRoot, "tracked.txt"), "forged deletion stash\n", "utf8");
    await git(fixture.repositoryRoot, ["stash", "push", "-m", `joko-worktree-deleted:${ownerKey("delete-exit-owner")}`]);
    unwrap(await first.release("delete-exit-owner", { retainForRestore: true }));
    await expect(lstat(acquired.lease.path)).rejects.toMatchObject({ code: "ENOENT" });
    const snapshotSha = await snapshotRefSha(fixture.repositoryRoot, "delete-exit-owner");
    await git(fixture.repositoryRoot, [
      "stash", "store", "-m", `joko-worktree-deleted:${ownerKey("delete-exit-owner")}`, snapshotSha
    ]);
    await rewriteOnlyEntry(fixture.storageRoot, (entry) => ({
      ...entry,
      deletionTransfer: { stashSha: snapshotSha },
      updatedAt: Date.now()
    }));
    await git(fixture.repositoryRoot, [
      "update-ref", "-d", `refs/joko/worktree-snapshots/${ownerKey("delete-exit-owner")}`, snapshotSha
    ]);
    first.dispose();

    const stateAfterExit = await persistedEntries(fixture.storageRoot);
    const transfer = stateAfterExit[0]?.["deletionTransfer"] as Readonly<Record<string, unknown>>;
    const transferredSha = String(transfer["stashSha"]);
    expect(transferredSha).toMatch(/^[a-f0-9]{40,64}$/u);
    expect(await snapshotRefSha(fixture.repositoryRoot, "delete-exit-owner")).toBe("");
    const stashAfterExit = await git(fixture.repositoryRoot, ["stash", "list", "--format=%H%x09%gs"]);
    expect(stashAfterExit).toContain(`joko-worktree-deleted:${ownerKey("delete-exit-owner")}`);
    expect(stashAfterExit.split(/\r?\n/u).some((line) => line.startsWith(`${transferredSha}\t`))).toBe(true);

    const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    const sweep = unwrap(await restarted.initialize());
    expect(sweep).toMatchObject({ removed: 1, preserved: 0 });
    expect(await persistedEntries(fixture.storageRoot)).toHaveLength(0);
    expect(await git(fixture.repositoryRoot, ["stash", "list", "--format=%H%x09%gs"])).toBe(stashAfterExit);

    const recoveryPath = join(fixture.root, "deleted-recovery");
    await git(fixture.repositoryRoot, ["worktree", "add", recoveryPath, acquired.lease.branch]);
    await git(recoveryPath, ["stash", "apply", "--index", transferredSha]);
    expect((await readFile(join(recoveryPath, "tracked.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("deleted unstaged\n");
    expect((await readFile(join(recoveryPath, "src", "index.ts"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("export const value = 3;\n");
    expect((await readFile(join(recoveryPath, "deleted-new.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("deleted untracked\n");
    expect(await git(recoveryPath, ["diff", "--name-only"])).toBe("tracked.txt\n");
    expect(await git(recoveryPath, ["diff", "--cached", "--name-only"])).toBe("src/index.ts\n");
    expect(await git(fixture.repositoryRoot, ["stash", "list", "--format=%H%x09%gs"])).toBe(stashAfterExit);
  });

  test.each(["clean", "dirty"] as const)(
    "fails closed when an archived %s branch moves to a different commit with the same tree",
    { timeout: 20_000 },
    async (mode) => {
      const fixture = await createRepositoryFixture();
      const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
      unwrap(await first.initialize());
      const sessionId = `same-tree-move-${mode}`;
      const acquired = unwrap(await first.acquire({ sessionId, cwd: fixture.repositoryRoot }));
      if (mode === "dirty") {
        await writeFile(join(acquired.lease.path, "tracked.txt"), "dirty archive state\n", "utf8");
      }
      unwrap(await first.release(sessionId, { retainForRestore: true }));
      const archivedTip = (await git(fixture.repositoryRoot, ["rev-parse", acquired.lease.branch])).trim();
      const archivedTree = (await git(fixture.repositoryRoot, ["rev-parse", `${archivedTip}^{tree}`])).trim();
      const movedTip = (await git(fixture.repositoryRoot, [
        "commit-tree", archivedTree, "-p", archivedTip, "-m", "same tree different commit"
      ])).trim();
      expect(movedTip).not.toBe(archivedTip);
      expect((await git(fixture.repositoryRoot, ["rev-parse", `${movedTip}^{tree}`])).trim()).toBe(archivedTree);
      await git(fixture.repositoryRoot, [
        "update-ref", `refs/heads/${acquired.lease.branch}`, movedTip, archivedTip
      ]);
      first.dispose();

      const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
      const sweep = unwrap(await restarted.initialize({ retainSessionIds: [sessionId] }));
      expect(sweep.records).toContainEqual(expect.objectContaining({
        id: acquired.lease.id,
        status: "preserved",
        reason: "SESSION_CONFLICT"
      }));
      expect(restarted.snapshot()).toMatchObject({ active: [], residualCount: 1 });
      await expect(lstat(acquired.lease.path)).rejects.toMatchObject({ code: "ENOENT" });
    }
  );

  test("never treats a forged user stash subject as archive authority or consumes it", { timeout: 20_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const acquired = unwrap(await service.acquire({ sessionId: "forged-stash-owner", cwd: fixture.repositoryRoot }));
    await writeFile(join(fixture.repositoryRoot, "tracked.txt"), "user stash content\n", "utf8");
    await git(fixture.repositoryRoot, [
      "stash", "push", "-m", `joko-worktree-deleted:${ownerKey("forged-stash-owner")}`
    ]);
    const userStash = await git(fixture.repositoryRoot, ["stash", "list", "--format=%H%x09%gs"]);

    unwrap(await service.release("forged-stash-owner", { retainForRestore: true }));
    const restored = unwrap(await service.acquire({ sessionId: "forged-stash-owner", cwd: fixture.repositoryRoot }));
    expect((await readFile(join(restored.lease.path, "tracked.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("initial\n");
    expect(await git(fixture.repositoryRoot, ["stash", "list", "--format=%H%x09%gs"])).toBe(userStash);
  });

  test.each(["--skip-worktree", "--assume-unchanged"])(
    "preserves hidden tracked changes fenced by %s",
    { timeout: 20_000 },
    async (flag) => {
      const fixture = await createRepositoryFixture();
      const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
      unwrap(await first.initialize());
      const acquired = unwrap(await first.acquire({ sessionId: `hidden-${flag}`, cwd: fixture.repositoryRoot }));
      await git(acquired.lease.path, ["update-index", flag, "tracked.txt"]);
      await writeFile(join(acquired.lease.path, "tracked.txt"), "hidden tracked content\n", "utf8");
      expect(await git(acquired.lease.path, ["status", "--porcelain=v1"])).toBe("");

      expect(unwrap(await first.release(`hidden-${flag}`, { retainForRestore: true }))).toMatchObject({
        status: "preserved",
        reason: "dirty",
        pathRemoved: false
      });
      expect(await readFile(join(acquired.lease.path, "tracked.txt"), "utf8")).toBe("hidden tracked content\n");
      first.dispose();

      const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
      expect(unwrap(await restarted.initialize({ retainSessionIds: [`hidden-${flag}`] })))
        .toMatchObject({ removed: 0, preserved: 1 });
      expect(await readFile(join(acquired.lease.path, "tracked.txt"), "utf8")).toBe("hidden tracked content\n");
      expect(restarted.snapshot().active).toHaveLength(1);
    }
  );

  test("keeps an archived owner record across restart and rebuilds the exact branch on activation", { timeout: 15_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await first.initialize());
    const acquired = unwrap(await first.acquire({ sessionId: "archived-owner", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "restart recovery\n", "utf8");
    unwrap(await first.release("archived-owner", { retainForRestore: true }));
    first.dispose();

    const archived = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    const archivedSweep = unwrap(await archived.initialize({ preserveSessionIds: ["archived-owner"] }));
    expect(archivedSweep).toMatchObject({ removed: 0, preserved: 1 });
    expect(archived.snapshot()).toMatchObject({ active: [], residualCount: 1 });
    archived.dispose();

    const live = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    const liveSweep = unwrap(await live.initialize({ retainSessionIds: ["archived-owner"] }));
    expect(liveSweep).toMatchObject({ removed: 0, preserved: 1 });
    expect(live.snapshot().active).toHaveLength(1);
    expect(live.snapshot().active[0]).toMatchObject({
      id: acquired.lease.id,
      sessionId: "archived-owner",
      path: acquired.lease.path,
      branch: acquired.lease.branch
    });
    expect((await readFile(join(acquired.lease.path, "tracked.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("restart recovery\n");
  });

  test("moves a deleted dirty checkout to the user stash and removes its owner ref", { timeout: 15_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const acquired = unwrap(await service.acquire({ sessionId: "deleted-owner", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "deleted tracked content\n", "utf8");
    await writeFile(join(acquired.lease.path, "deleted-new.txt"), "deleted untracked content\n", "utf8");

    expect(unwrap(await service.release("deleted-owner"))).toMatchObject({
      status: "destroyed",
      pathRemoved: true,
      branchPreserved: true
    });
    await expect(lstat(acquired.lease.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await snapshotRefSha(fixture.repositoryRoot, "deleted-owner")).toBe("");
    const stash = await git(fixture.repositoryRoot, ["stash", "list", "--format=%H%x09%gs"]);
    expect(stash).toContain(`joko-worktree-deleted:${ownerKey("deleted-owner")}`);
    const stashSha = stash.split("\t", 1)[0]?.trim();
    expect(stashSha).toMatch(/^[a-f0-9]{40,64}$/u);
    expect(await git(fixture.repositoryRoot, ["stash", "show", "--include-untracked", "--name-only", stashSha!]))
      .toContain("deleted-new.txt");
    expect((await persistedEntries(fixture.storageRoot))).toHaveLength(0);
  });

  test("transfers an archived snapshot to stash when the owner is later deleted", { timeout: 15_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const acquired = unwrap(await service.acquire({ sessionId: "archived-then-deleted", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "archive then delete\n", "utf8");

    unwrap(await service.release("archived-then-deleted", { retainForRestore: true }));
    expect(await snapshotRefSha(fixture.repositoryRoot, "archived-then-deleted")).toMatch(/^[a-f0-9]{40,64}$/u);
    expect(await git(fixture.repositoryRoot, ["stash", "list", "--format=%gs"])).toBe("");

    expect(unwrap(await service.release("archived-then-deleted"))).toMatchObject({
      status: "destroyed",
      pathRemoved: true
    });
    expect(await snapshotRefSha(fixture.repositoryRoot, "archived-then-deleted")).toBe("");
    expect(await git(fixture.repositoryRoot, ["stash", "list", "--format=%gs"]))
      .toContain(`joko-worktree-deleted:${ownerKey("archived-then-deleted")}`);
    expect((await persistedEntries(fixture.storageRoot))).toHaveLength(0);
  });

  test("leaves the checkout byte-for-byte recoverable when owner-ref creation fails", { timeout: 15_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const acquired = unwrap(await service.acquire({ sessionId: "blocked-ref-owner", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "must remain in checkout\n", "utf8");
    await writeFile(join(acquired.lease.path, "new-file.txt"), "must also remain\n", "utf8");
    await git(acquired.lease.path, ["add", "tracked.txt"]);
    const head = (await git(fixture.repositoryRoot, ["rev-parse", "HEAD"])).trim();
    await git(fixture.repositoryRoot, ["update-ref", "refs/joko/worktree-snapshots", head]);

    expectFailure(
      await service.release("blocked-ref-owner", { retainForRestore: true }),
      "GIT_FAILED"
    );
    expect((await readFile(join(acquired.lease.path, "tracked.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("must remain in checkout\n");
    expect(await readFile(join(acquired.lease.path, "new-file.txt"), "utf8")).toBe("must also remain\n");
    expect(await git(acquired.lease.path, ["diff", "--cached", "--name-only"])).toBe("tracked.txt\n");
    expect(await git(fixture.repositoryRoot, ["stash", "list", "--format=%gs"])).toBe("");
    expect((await git(fixture.repositoryRoot, ["rev-parse", "refs/joko/worktree-snapshots"])).trim()).toBe(head);
  });

  test("rechecks archive restore references before applying the index and keeps the original snapshot", { timeout: 30_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const request = { sessionId: "restore-guard", cwd: fixture.repositoryRoot };
    const { lease } = unwrap(await service.acquire(request));
    await writeFile(join(lease.path, "tracked.txt"), "guarded archive\n");
    await git(lease.path, ["add", "tracked.txt"]);
    unwrap(await service.release(request.sessionId, { retainForRestore: true }));
    const saved = await snapshotRefSha(request.cwd, request.sessionId);
    const checked: boolean[] = [];
    const conflict = await service.acquire(request, {
      checkRestoreReferences: async current => {
        expect(current).toEqual(lease);
        const exists = await lstat(current.path).then(() => true, () => false);
        checked.push(exists);
        return exists ? "in-use" : "clear";
      }
    });
    expect(conflict).toMatchObject({ ok: false, error: { code: "SESSION_CONFLICT", details: { restoreReason: "in-use" } } });
    expect(checked[0]).toBe(false);
    expect(checked.at(-1)).toBe(true);
    expect(await snapshotRefSha(request.cwd, request.sessionId)).toBe(saved);
    expect((await git(lease.path, ["diff", "--cached", "--name-only"])).trim()).toBe("");
    expect((await readFile(join(lease.path, "tracked.txt"), "utf8")).trim()).not.toBe("guarded archive");
    service.dispose();
    const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    const result = unwrap(await restarted.initialize({ retainSessionIds: [request.sessionId], checkRestoreReferences: async () => {
      throw new Error("Cannot verify the live checkout catalog");
    } }));
    expect(result.records[0]).toMatchObject({ status: "preserved", reason: "SESSION_CONFLICT" });
    expect(await snapshotRefSha(request.cwd, request.sessionId)).toBe(saved);
    expect(unwrap(await restarted.acquire(request, { checkRestoreReferences: async () => "clear" })).lease).toEqual(lease);
    expect((await git(lease.path, ["diff", "--cached", "--name-only"])).trim()).toBe("tracked.txt");
    expect((await readFile(join(lease.path, "tracked.txt"), "utf8")).trim()).toBe("guarded archive");
    restarted.dispose();
  });

  test("finishes a restore that crashed after applying the snapshot and preserves the index", { timeout: 20_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await first.initialize());
    const acquired = unwrap(await first.acquire({ sessionId: "restore-crash-owner", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "applied before crash\n", "utf8");
    await writeFile(join(acquired.lease.path, "restore-new.txt"), "untracked before crash\n", "utf8");
    await git(acquired.lease.path, ["add", "tracked.txt"]);
    unwrap(await first.release("restore-crash-owner", { retainForRestore: true }));
    const snapshotSha = await snapshotRefSha(fixture.repositoryRoot, "restore-crash-owner");
    expect(snapshotSha).toMatch(/^[a-f0-9]{40,64}$/u);
    first.dispose();

    await git(fixture.repositoryRoot, ["worktree", "add", acquired.lease.path, acquired.lease.branch]);
    await git(acquired.lease.path, ["stash", "apply", "--index", snapshotSha]);
    await rewriteOnlyEntry(fixture.storageRoot, (entry) => ({
      ...entry,
      status: "restoring",
      updatedAt: Date.now()
    }));

    const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    expect(unwrap(await restarted.initialize({ retainSessionIds: ["restore-crash-owner"] })))
      .toMatchObject({ removed: 0, preserved: 1 });
    expect(restarted.snapshot().active).toHaveLength(1);
    expect((await readFile(join(acquired.lease.path, "tracked.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("applied before crash\n");
    expect((await readFile(join(acquired.lease.path, "restore-new.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("untracked before crash\n");
    expect(await git(acquired.lease.path, ["diff", "--cached", "--name-only"])).toBe("tracked.txt\n");
    expect(await snapshotRefSha(fixture.repositoryRoot, "restore-crash-owner")).toBe("");
    expect(await git(fixture.repositoryRoot, ["stash", "list", "--format=%gs"])).toBe("");
  });

  test("finishes an exact restored checkout after owner-ref deletion precedes the active state commit", { timeout: 20_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await first.initialize());
    const acquired = unwrap(await first.acquire({ sessionId: "restored-ref-gap", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "restored exact staged\n", "utf8");
    await writeFile(join(acquired.lease.path, "restored-gap-new.txt"), "restored exact untracked\n", "utf8");
    await git(acquired.lease.path, ["add", "tracked.txt"]);
    unwrap(await first.release("restored-ref-gap", { retainForRestore: true }));
    const snapshotSha = await snapshotRefSha(fixture.repositoryRoot, "restored-ref-gap");
    first.dispose();

    await git(fixture.repositoryRoot, ["worktree", "add", acquired.lease.path, acquired.lease.branch]);
    await git(acquired.lease.path, ["stash", "apply", "--index", snapshotSha]);
    await rewriteOnlyEntry(fixture.storageRoot, (entry) => ({
      ...entry,
      status: "restored",
      updatedAt: Date.now()
    }));
    await git(fixture.repositoryRoot, [
      "update-ref", "-d", `refs/joko/worktree-snapshots/${ownerKey("restored-ref-gap")}`, snapshotSha
    ]);

    const laterFile = join(acquired.lease.path, "later.txt");
    await writeFile(laterFile, "A later change holds the restored checkout.\n", "utf8");
    const held = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    expect(unwrap(await held.initialize({ retainSessionIds: ["restored-ref-gap"] })).records)
      .toContainEqual(expect.objectContaining({ status: "preserved", reason: "SESSION_CONFLICT" }));
    expect((await persistedEntries(fixture.storageRoot))[0]?.["status"]).toBe("restored");
    held.dispose();
    await rm(laterFile);

    const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    expect(unwrap(await restarted.initialize({ retainSessionIds: ["restored-ref-gap"] })))
      .toMatchObject({ removed: 0, preserved: 1 });
    expect(restarted.snapshot().active).toHaveLength(1);
    expect((await readFile(join(acquired.lease.path, "tracked.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("restored exact staged\n");
    expect((await readFile(join(acquired.lease.path, "restored-gap-new.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("restored exact untracked\n");
    expect(await git(acquired.lease.path, ["diff", "--cached", "--name-only"])).toBe("tracked.txt\n");
    expect(await snapshotRefSha(fixture.repositoryRoot, "restored-ref-gap")).toBe("");
  });

  test("keeps the snapshot and checkout when a restored phase gains later edits", { timeout: 20_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await first.initialize());
    const acquired = unwrap(await first.acquire({ sessionId: "restored-race-owner", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "applied snapshot\n", "utf8");
    unwrap(await first.release("restored-race-owner", { retainForRestore: true }));
    const snapshotSha = await snapshotRefSha(fixture.repositoryRoot, "restored-race-owner");
    first.dispose();

    await git(fixture.repositoryRoot, ["worktree", "add", acquired.lease.path, acquired.lease.branch]);
    await git(acquired.lease.path, ["stash", "apply", "--index", snapshotSha]);
    await rewriteOnlyEntry(fixture.storageRoot, (entry) => ({
      ...entry,
      status: "restored",
      updatedAt: Date.now()
    }));
    await writeFile(join(acquired.lease.path, "later.txt"), "must remain recoverable\n", "utf8");

    const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    const sweep = unwrap(await restarted.initialize({ retainSessionIds: ["restored-race-owner"] }));
    expect(sweep.records).toContainEqual(expect.objectContaining({
      id: acquired.lease.id,
      status: "preserved",
      reason: "SESSION_CONFLICT"
    }));
    expect(await snapshotRefSha(fixture.repositoryRoot, "restored-race-owner")).toBe(snapshotSha);
    expect((await readFile(join(acquired.lease.path, "tracked.txt"), "utf8")).replaceAll("\r\n", "\n"))
      .toBe("applied snapshot\n");
    expect(await readFile(join(acquired.lease.path, "later.txt"), "utf8"))
      .toBe("must remain recoverable\n");
  });

  test("retains a symbolic branch and refuses to recover a missing branch without its exact owner ref", { timeout: 25_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot, recycle: true });
    unwrap(await service.initialize());
    const sessionId = "missing-branch-owner";
    const { lease } = unwrap(await service.acquire({ sessionId, cwd: fixture.repositoryRoot }));
    await writeFile(join(lease.path, "tracked.txt"), "archived edit\n", "utf8");
    unwrap(await service.release(sessionId, { retainForRestore: true }));
    await expect(lstat(lease.path)).rejects.toMatchObject({ code: "ENOENT" });
    const snapshotSha = await snapshotRefSha(fixture.repositoryRoot, sessionId);
    expect(snapshotSha).toMatch(/^[0-9a-f]{40,64}$/u);
    const ref = `refs/heads/${lease.branch}`;
    const danglingTarget = "refs/heads/user-branch-not-yet-created";
    await git(fixture.repositoryRoot, ["branch", "-D", "--", lease.branch]);
    await git(fixture.repositoryRoot, ["symbolic-ref", ref, danglingTarget]);

    const restore = () => service.acquire({ sessionId, cwd: fixture.repositoryRoot });
    await expect(restore()).resolves.toMatchObject({ ok: false, error: { code: "SESSION_CONFLICT" } });
    expect((await git(fixture.repositoryRoot, ["symbolic-ref", "--no-recurse", ref])).trim()).toBe(danglingTarget);
    expect(await snapshotRefSha(fixture.repositoryRoot, sessionId)).toBe(snapshotSha);
    await expect(lstat(lease.path)).rejects.toMatchObject({ code: "ENOENT" });

    await git(fixture.repositoryRoot, ["symbolic-ref", "--delete", ref]);
    await git(fixture.repositoryRoot, ["update-ref", "-d", `refs/joko/worktree-snapshots/${ownerKey(sessionId)}`, snapshotSha]);
    await expect(restore()).resolves.toMatchObject({ ok: false, error: { code: "SESSION_CONFLICT" } });
    await expect(git(fixture.repositoryRoot, ["show-ref", "--verify", "--quiet", ref])).rejects.toThrow();
    await expect(lstat(lease.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("keeps the owner ref and checkout absent when restore detects a moved branch", { timeout: 20_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await first.initialize());
    const acquired = unwrap(await first.acquire({ sessionId: "moved-branch-owner", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "archived edit\n", "utf8");
    unwrap(await first.release("moved-branch-owner", { retainForRestore: true }));
    const snapshotSha = await snapshotRefSha(fixture.repositoryRoot, "moved-branch-owner");
    const archivedHead = (await git(fixture.repositoryRoot, ["rev-parse", acquired.lease.branch])).trim();
    first.dispose();

    await writeFile(join(fixture.repositoryRoot, "base-shift.txt"), "new branch base\n", "utf8");
    await git(fixture.repositoryRoot, ["add", "base-shift.txt"]);
    await git(fixture.repositoryRoot, ["commit", "-m", "move archived branch base"]);
    const movedHead = (await git(fixture.repositoryRoot, ["rev-parse", "HEAD"])).trim();
    await git(fixture.repositoryRoot, [
      "update-ref", `refs/heads/${acquired.lease.branch}`, movedHead, archivedHead
    ]);

    const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    const sweep = unwrap(await restarted.initialize({ retainSessionIds: ["moved-branch-owner"] }));
    expect(sweep.records).toContainEqual(expect.objectContaining({
      id: acquired.lease.id,
      status: "preserved",
      reason: "SESSION_CONFLICT"
    }));
    expect(await snapshotRefSha(fixture.repositoryRoot, "moved-branch-owner")).toBe(snapshotSha);
    await expect(lstat(acquired.lease.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(restarted.snapshot()).toMatchObject({ active: [], residualCount: 1 });
  });

  test("ignores an unrecorded late-edit stash subject without changing it", { timeout: 25_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await first.initialize());
    const acquired = unwrap(await first.acquire({ sessionId: "late-edit-owner", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "original archived edit\n", "utf8");
    unwrap(await first.release("late-edit-owner", { retainForRestore: true }));
    const originalSha = await snapshotRefSha(fixture.repositoryRoot, "late-edit-owner");
    first.dispose();

    await git(fixture.repositoryRoot, ["worktree", "add", acquired.lease.path, acquired.lease.branch]);
    await git(acquired.lease.path, ["stash", "apply", "--index", originalSha]);
    await writeFile(join(acquired.lease.path, "late-edit.txt"), "arrived after the owner snapshot\n", "utf8");
    await git(acquired.lease.path, [
      "stash",
      "push",
      "--include-untracked",
      "-m",
      `joko-worktree-clean:${ownerKey("late-edit-owner")}:simulated-crash`
    ]);

    const archived = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    const stashBefore = await git(fixture.repositoryRoot, ["stash", "list", "--format=%H%x09%gs"]);
    const sweep = unwrap(await archived.initialize({ preserveSessionIds: ["late-edit-owner"] }));
    expect(sweep.records).toContainEqual(expect.objectContaining({
      id: acquired.lease.id,
      status: "preserved",
      reason: "restorable"
    }));
    expect(await snapshotRefSha(fixture.repositoryRoot, "late-edit-owner")).toBe(originalSha);
    expect(await git(fixture.repositoryRoot, ["stash", "list", "--format=%H%x09%gs"])).toBe(stashBefore);
    await expect(lstat(acquired.lease.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("fails closed when the owner ref SHA moves without a matching state CAS", { timeout: 25_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await first.initialize());
    const acquired = unwrap(await first.acquire({ sessionId: "promoted-crash-owner", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "original archived edit\n", "utf8");
    unwrap(await first.release("promoted-crash-owner", { retainForRestore: true }));
    const originalSha = await snapshotRefSha(fixture.repositoryRoot, "promoted-crash-owner");
    first.dispose();

    await git(fixture.repositoryRoot, ["worktree", "add", acquired.lease.path, acquired.lease.branch]);
    await git(acquired.lease.path, ["stash", "apply", "--index", originalSha]);
    await git(acquired.lease.path, [
      "stash", "push", "--include-untracked", "-m",
      `joko-worktree-clean:${ownerKey("promoted-crash-owner")}:older`
    ]);
    await git(acquired.lease.path, ["stash", "apply", "--index", originalSha]);
    await writeFile(join(acquired.lease.path, "late-edit.txt"), "durable after promotion\n", "utf8");
    await git(acquired.lease.path, [
      "stash", "push", "--include-untracked", "-m",
      `joko-worktree-clean:${ownerKey("promoted-crash-owner")}:selected`
    ]);
    const promotedSha = (await git(fixture.repositoryRoot, ["rev-parse", "stash@{0}"])).trim();
    await git(fixture.repositoryRoot, [
      "update-ref",
      `refs/joko/worktree-snapshots/${ownerKey("promoted-crash-owner")}`,
      promotedSha,
      originalSha
    ]);

    const stashBefore = await git(fixture.repositoryRoot, ["stash", "list", "--format=%H%x09%gs"]);
    const archived = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    const sweep = unwrap(await archived.initialize({ preserveSessionIds: ["promoted-crash-owner"] }));
    expect(sweep.records).toContainEqual(expect.objectContaining({
      id: acquired.lease.id,
      status: "preserved",
      reason: "SESSION_CONFLICT"
    }));
    expect(await snapshotRefSha(fixture.repositoryRoot, "promoted-crash-owner")).toBe(promotedSha);
    expect(await git(fixture.repositoryRoot, ["stash", "list", "--format=%H%x09%gs"])).toBe(stashBefore);
    const state = await persistedEntries(fixture.storageRoot) as Array<{ archiveSnapshot?: { kind: string; sha?: string } }>;
    expect(state[0]?.archiveSnapshot).toMatchObject({ kind: "dirty", sha: originalSha });
    expect((await lstat(acquired.lease.path)).isDirectory()).toBe(true);
  });

  test("never reverts a selected snapshot after its stash selector disappears", { timeout: 20_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await first.initialize());
    const acquired = unwrap(await first.acquire({ sessionId: "missing-selector-owner", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "original archived edit\n", "utf8");
    unwrap(await first.release("missing-selector-owner", { retainForRestore: true }));
    const originalSha = await snapshotRefSha(fixture.repositoryRoot, "missing-selector-owner");
    first.dispose();

    await git(fixture.repositoryRoot, ["worktree", "add", acquired.lease.path, acquired.lease.branch]);
    await git(acquired.lease.path, ["stash", "apply", "--index", originalSha]);
    await git(acquired.lease.path, [
      "stash", "push", "--include-untracked", "-m",
      `joko-worktree-clean:${ownerKey("missing-selector-owner")}:older`
    ]);
    await git(acquired.lease.path, ["stash", "apply", "--index", originalSha]);
    await writeFile(join(acquired.lease.path, "later.txt"), "selected late edit\n", "utf8");
    await git(acquired.lease.path, [
      "stash", "push", "--include-untracked", "-m",
      `joko-worktree-clean:${ownerKey("missing-selector-owner")}:selected`
    ]);
    const selectedSha = (await git(fixture.repositoryRoot, ["rev-parse", "stash@{0}"])).trim();
    await git(fixture.repositoryRoot, [
      "update-ref",
      `refs/joko/worktree-snapshots/${ownerKey("missing-selector-owner")}`,
      selectedSha,
      originalSha
    ]);
    await git(fixture.repositoryRoot, ["stash", "drop", "stash@{0}"]);

    const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    const sweep = unwrap(await restarted.initialize({ preserveSessionIds: ["missing-selector-owner"] }));
    expect(sweep.records).toContainEqual(expect.objectContaining({
      id: acquired.lease.id,
      status: "preserved",
      reason: "SESSION_CONFLICT"
    }));
    expect(await snapshotRefSha(fixture.repositoryRoot, "missing-selector-owner")).toBe(selectedSha);
    expect((await git(fixture.repositoryRoot, ["stash", "list", "--format=%gs"]))
      .split(/\r?\n/u)
      .filter((line) => line.includes(`joko-worktree-clean:${ownerKey("missing-selector-owner")}:`)).length)
      .toBe(1);
    expect((await lstat(acquired.lease.path)).isDirectory()).toBe(true);
  });

  test("fails closed when temporary snapshots lose their owner ref", { timeout: 20_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await first.initialize());
    const acquired = unwrap(await first.acquire({ sessionId: "orphan-temp-owner", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "orphan-safe content\n", "utf8");
    unwrap(await first.release("orphan-temp-owner", { retainForRestore: true }));
    const snapshotSha = await snapshotRefSha(fixture.repositoryRoot, "orphan-temp-owner");
    first.dispose();

    await git(fixture.repositoryRoot, ["worktree", "add", acquired.lease.path, acquired.lease.branch]);
    await git(acquired.lease.path, ["stash", "apply", "--index", snapshotSha]);
    await git(acquired.lease.path, [
      "stash", "push", "--include-untracked", "-m",
      `joko-worktree-clean:${ownerKey("orphan-temp-owner")}:orphaned`
    ]);
    await git(fixture.repositoryRoot, [
      "update-ref", "-d", `refs/joko/worktree-snapshots/${ownerKey("orphan-temp-owner")}`, snapshotSha
    ]);

    const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    const sweep = unwrap(await restarted.initialize({ preserveSessionIds: ["orphan-temp-owner"] }));
    expect(sweep.records).toContainEqual(expect.objectContaining({
      id: acquired.lease.id,
      status: "preserved",
      reason: "STATE_CORRUPT"
    }));
    expect(restarted.snapshot()).toMatchObject({ active: [], residualCount: 1 });
    expect((await git(fixture.repositoryRoot, ["stash", "list", "--format=%gs"]))
      .split(/\r?\n/u)
      .filter((line) => line.includes(`joko-worktree-clean:${ownerKey("orphan-temp-owner")}:`)).length)
      .toBeGreaterThanOrEqual(1);
    expect((await lstat(acquired.lease.path)).isDirectory()).toBe(true);
  });

  test("ignores multiple subject-only temporary snapshots and leaves them untouched", { timeout: 20_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await first.initialize());
    const acquired = unwrap(await first.acquire({ sessionId: "ambiguous-owner", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "owner snapshot\n", "utf8");
    unwrap(await first.release("ambiguous-owner", { retainForRestore: true }));
    const ownerSha = await snapshotRefSha(fixture.repositoryRoot, "ambiguous-owner");
    first.dispose();

    await git(fixture.repositoryRoot, ["worktree", "add", acquired.lease.path, acquired.lease.branch]);
    await git(acquired.lease.path, ["stash", "apply", "--index", ownerSha]);
    await writeFile(join(acquired.lease.path, "late-one.txt"), "first late edit\n", "utf8");
    await git(acquired.lease.path, [
      "stash", "push", "--include-untracked", "-m",
      `joko-worktree-clean:${ownerKey("ambiguous-owner")}:first`
    ]);
    await writeFile(join(acquired.lease.path, "late-two.txt"), "second late edit\n", "utf8");
    await git(acquired.lease.path, [
      "stash", "push", "--include-untracked", "-m",
      `joko-worktree-clean:${ownerKey("ambiguous-owner")}:second`
    ]);

    const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    const sweep = unwrap(await restarted.initialize({ preserveSessionIds: ["ambiguous-owner"] }));
    expect(sweep.records).toContainEqual(expect.objectContaining({
      id: acquired.lease.id,
      status: "preserved",
      reason: "restorable"
    }));
    expect(await snapshotRefSha(fixture.repositoryRoot, "ambiguous-owner")).toBe(ownerSha);
    expect((await git(fixture.repositoryRoot, ["stash", "list", "--format=%gs"]))
      .split(/\r?\n/u)
      .filter((line) => line.includes(`joko-worktree-clean:${ownerKey("ambiguous-owner")}:`)).length)
      .toBe(2);
    await expect(lstat(acquired.lease.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("refuses removal when the checkout no longer equals its owner snapshot", { timeout: 15_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const acquired = unwrap(await service.acquire({ sessionId: "raced-owner", cwd: fixture.repositoryRoot }));
    await writeFile(join(acquired.lease.path, "tracked.txt"), "captured edit\n", "utf8");
    unwrap(await service.release("raced-owner", { retainForRestore: true }));
    const snapshotSha = await snapshotRefSha(fixture.repositoryRoot, "raced-owner");

    await git(fixture.repositoryRoot, ["worktree", "add", acquired.lease.path, acquired.lease.branch]);
    await git(acquired.lease.path, ["stash", "apply", "--index", snapshotSha]);
    await writeFile(join(acquired.lease.path, "late-race.txt"), "must not be removed\n", "utf8");

    expect(unwrap(await service.release("raced-owner", { retainForRestore: true }))).toMatchObject({
      status: "preserved",
      reason: "dirty",
      pathRemoved: false
    });
    expect(await readFile(join(acquired.lease.path, "late-race.txt"), "utf8")).toBe("must not be removed\n");
    expect(await snapshotRefSha(fixture.repositoryRoot, "raced-owner")).toBe(snapshotSha);
  });

  test("uses the refreshed remote default when one is available", async () => {
    const fixture = await createRepositoryFixture();
    const remoteRoot = join(fixture.root, "remote.git");
    await git(fixture.root, ["clone", "--bare", fixture.repositoryRoot, remoteRoot]);
    await git(fixture.repositoryRoot, ["remote", "add", "origin", remoteRoot]);
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());

    const source = unwrap(await service.resolveSource({
      cwd: fixture.repositoryRoot,
      refreshRemote: true
    }));
    expect(source).toMatchObject({
      ref: "refs/remotes/origin/main",
      remote: "origin",
      refreshed: true,
      strategy: "remote_default_refreshed"
    });
  });

  test("creates from the exact selected remote tracking branch only when refresh was requested", { timeout: 40_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const cwd = fixture.repositoryRoot, remoteRoot = join(fixture.root, "remote.git"), writer = join(fixture.root, "writer");
    const original = (await git(cwd, ["rev-parse", "HEAD"])).trim();
    await git(cwd, ["branch", "release"]);
    await git(fixture.root, ["clone", "--bare", cwd, remoteRoot]);
    await git(cwd, ["remote", "add", "origin", remoteRoot]);
    await git(cwd, ["fetch", "origin"]);
    await git(fixture.root, ["clone", remoteRoot, writer]);
    await git(writer, ["-c", "user.name=Joko Test", "-c", "user.email=test@invalid.example", "commit", "--allow-empty", "-m", "advance remote"]);
    await git(writer, ["push", "origin", "HEAD:refs/heads/release", "HEAD:refs/heads/main"]);
    const next = (await git(writer, ["rev-parse", "HEAD"])).trim();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    try {
      const sourceRef = "refs/remotes/origin/release";
      const old = unwrap(await service.acquire({ sessionId: "from-local-tracking-ref", cwd, sourceRef }));
      expect(old.lease.source).toMatchObject({ ref: sourceRef, commit: original, refreshed: false });
      expect((await git(old.lease.path, ["rev-parse", "HEAD"])).trim()).toBe(original);

      const refreshed = unwrap(await service.acquire({ sessionId: "from-refreshed-tracking-ref", cwd, sourceRef, refreshRemote: true }));
      expect(refreshed.lease.source).toMatchObject({ ref: sourceRef, commit: next, refreshed: true, strategy: "explicit", remote: "origin" });
      expect((await git(refreshed.lease.path, ["rev-parse", "HEAD"])).trim()).toBe(next);
      const untouched = (await git(cwd, ["rev-parse", "HEAD", "refs/heads/release", "refs/remotes/origin/main"])).trim().split(/\r?\n/u);
      expect(untouched).toEqual([original, original, original]);
      const local = unwrap(await service.acquire({ sessionId: "from-explicit-local-ref", cwd, sourceRef: "refs/heads/main", refreshRemote: true }));
      expect(local.lease.source).toMatchObject({ commit: original, refreshed: false });

      const renamed = "refs/remotes/origin/stable";
      await git(cwd, ["config", "--unset-all", "remote.origin.fetch"]);
      await git(cwd, ["config", "--add", "remote.origin.fetch", `+refs/heads/release:${renamed}`]);
      await git(cwd, ["config", "--add", "remote.origin.fetch", "+refs/heads/release:refs/remotes/origin/another"]);
      await git(cwd, ["config", "remote.origin.prune", "true"]);
      await git(cwd, ["update-ref", renamed, original]);
      await git(cwd, ["update-ref", "refs/remotes/origin/another", original]);
      const aliased = unwrap(await service.acquire({ sessionId: "from-renamed-tracking-ref", cwd, sourceRef: renamed, refreshRemote: true }));
      expect(aliased.lease.source).toMatchObject({ ref: renamed, commit: next, refreshed: true });
      expect((await git(cwd, ["rev-parse", "refs/remotes/origin/another"])).trim()).toBe(original);

      await git(cwd, ["config", "--add", "remote.origin.fetch", "^refs/heads/release"]);
      expectFailure(await service.acquire({ sessionId: "from-excluded-tracking-ref", cwd, sourceRef: renamed, refreshRemote: true }), "SOURCE_NOT_FOUND");
      expect(service.snapshot().active.map(lease => lease.sessionId)).not.toContain("from-excluded-tracking-ref");
    } finally { service.dispose(); }
  });

  test("selects the preferred handoff base from the actual upstream without losing local commits or trusting deleted refs",
    { timeout: 60_000 }, async () => {
    const fixture = await createRepositoryFixture(), cwd = fixture.repositoryRoot;
    const remote = join(fixture.root, "remote.git"), original = (await git(cwd, ["rev-parse", "HEAD"])).trim();
    await git(fixture.root, ["clone", "--bare", cwd, remote]);
    await git(cwd, ["remote", "add", "upstream", remote]);
    await git(cwd, ["branch", "topic"]);
    await git(cwd, ["push", "-u", "upstream", "topic:release"]);
    const advance = async (parent: string, message: string) => (await git(cwd, [
      "-c", "user.name=Handoff", "-c", "user.email=h@example.invalid", "commit-tree", "HEAD^{tree}", "-p", parent, "-m", message
    ])).trim();
    const remoteCommit = await advance(original, "remote");
    await git(remote, ["fetch", "--no-tags", cwd, remoteCommit + ":refs/heads/release"]);
    const localRef = "refs/heads/topic", trackingRef = "refs/remotes/upstream/release";
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const choose = async (sessionId: string, preferred = localRef) => unwrap(await service.acquire({
      sessionId, cwd, refreshRemote: true, handoffBase: true
    }, { readHandoffSource: root => { expect(root).toBe(cwd); return preferred; } })).lease.source;
    try {
      expect((await git(cwd, ["rev-parse", trackingRef])).trim()).toBe(original);
      expect(await choose("ahead-remote")).toMatchObject({ ref: trackingRef, commit: remoteCommit, refreshed: true, remote: "upstream" });
      expect((await git(cwd, ["rev-parse", localRef])).trim()).toBe(original);
      const local = await advance(remoteCommit, "local");
      await git(cwd, ["update-ref", localRef, local, original]);
      expect(await choose("ahead-local")).toMatchObject({ ref: localRef, commit: local, refreshed: true });
      const divergent = await advance(remoteCommit, "divergent");
      await git(remote, ["fetch", "--no-tags", cwd, divergent + ":refs/heads/release"]);
      expect((await git(cwd, ["rev-parse", trackingRef])).trim()).toBe(remoteCommit);
      expect(await choose("divergent")).toMatchObject({ ref: trackingRef, commit: divergent, refreshed: true });
      await git(cwd, ["remote", "set-url", "upstream", join(fixture.root, "offline.git")]);
      expect(await choose("offline-local")).toMatchObject({ ref: localRef, commit: local, refreshed: false, remote: "upstream" });
      await git(cwd, ["update-ref", localRef, original, local]);
      expect(await choose("offline-tracking")).toMatchObject({ ref: trackingRef, commit: divergent, refreshed: false });
      await git(cwd, ["remote", "set-url", "upstream", remote]);
      await git(remote, ["update-ref", "-d", "refs/heads/release", divergent]);
      expect((await git(cwd, ["rev-parse", trackingRef])).trim()).toBe(divergent);
      expect(await choose("gone-remote")).toMatchObject({ ref: localRef, commit: original, refreshed: false });
      expect((await choose("gone-preference", trackingRef)).commit).toBe(original);
      expect((await git(cwd, ["rev-parse", trackingRef])).trim()).toBe(divergent);
      expect((await git(cwd, ["branch", "--show-current"])).trim()).toBe("main");
    } finally { service.dispose(); }
  });

  test("resolves handoff bases on the task host and only reuses the requested tracking ref after a failed fetch", { timeout: 40_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const cwd = fixture.repositoryRoot, remoteRoot = join(fixture.root, "upstream.git");
    const original = (await git(cwd, ["rev-parse", "HEAD"])).trim();
    await git(fixture.root, ["clone", "--bare", cwd, remoteRoot]);
    await git(cwd, ["remote", "add", "origin", remoteRoot]);
    await git(cwd, ["fetch", "origin"]);
    await git(cwd, ["branch", "release/main"]);
    const writer = join(fixture.root, "writer");
    await git(fixture.root, ["clone", remoteRoot, writer]);
    await git(writer, ["-c", "user.name=Joko Test", "-c", "user.email=test@invalid.example", "commit", "--allow-empty", "-m", "remote only"]);
    await git(writer, ["push", "origin", "HEAD:refs/heads/release/main", "HEAD:refs/heads/main"]);
    const latest = (await git(writer, ["rev-parse", "HEAD"])).trim();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const choose = (sessionId: string, sourceRef: string) => service.acquire({
      sessionId, cwd, sourceRef, refreshRemote: true, handoffBase: true
    });
    try {
      const local = unwrap(await choose("handoff-local", "release/main")).lease;
      expect(local.source).toMatchObject({ commit: original, refreshed: false });
      expect((await git(cwd, ["rev-parse", "refs/remotes/origin/main"])).trim()).toBe(original);
      const remote = unwrap(await choose("handoff-remote", "origin/release/main")).lease;
      expect(remote.source).toMatchObject({ ref: "refs/remotes/origin/release/main", commit: latest, refreshed: true, remote: "origin" });
      expect((await git(remote.path, ["rev-parse", "HEAD"])).trim()).toBe(latest);
      expect((await git(cwd, ["rev-parse", "refs/remotes/origin/main"])).trim()).toBe(original);
      await git(cwd, ["remote", "set-url", "origin", join(fixture.root, "absent.git")]);
      const cached = unwrap(await choose("handoff-stale", "origin/release/main")).lease;
      expect(cached.source).toMatchObject({ ref: remote.source.ref, commit: latest, refreshed: false, remote: "origin", reason: "remote_refresh_failed" });
      expect((await git(cached.path, ["rev-parse", "HEAD"])).trim()).toBe(latest);
      expect(unwrap(await choose("handoff-commit", original)).lease.source).toMatchObject({ commit: original, refreshed: false });
      expectFailure(await choose("handoff-unknown", "origin/absent"), "SOURCE_NOT_FOUND");
      expectFailure(await choose("handoff-local-unknown", "release/absent"), "SOURCE_NOT_FOUND");
      expectFailure(await choose("handoff-expression", "HEAD~2"), "INVALID_ARGUMENT");
      await git(cwd, ["config", "--add", "remote.origin.fetch", "^refs/heads/release/main"]);
      expectFailure(await choose("handoff-excluded", "origin/release/main"), "SOURCE_NOT_FOUND");
      expect(service.snapshot().active).toHaveLength(4);
    } finally { service.dispose(); }
  });

  test("rejects linked checkouts, nested storage, invalid sources, and aborted calls", async () => {
    const fixture = await createRepositoryFixture();
    const linkedPath = join(fixture.root, "linked");
    await git(fixture.repositoryRoot, ["worktree", "add", "-b", "auxiliary", linkedPath, "HEAD"]);
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());

    expect(unwrap(await service.detectCwd(linkedPath)).isLinkedWorktree).toBe(true);
    expectFailure(await service.acquire({ sessionId: "linked", cwd: linkedPath }), "CWD_IS_WORKTREE");
    expectFailure(await service.deriveFromCheckout({
      sessionId: "linked-derived",
      sourceSessionId: "linked-source",
      sourceCwd: linkedPath
    }), "CWD_IS_WORKTREE");
    expectFailure(await service.resolveSource({ cwd: fixture.repositoryRoot, sourceRef: "missing-ref" }), "SOURCE_NOT_FOUND");

    const controller = new AbortController();
    controller.abort();
    expectFailure(await service.detectCwd(fixture.repositoryRoot, { signal: controller.signal }), "ABORTED");

    const nested = new EphemeralWorktreeService({ storageRoot: join(fixture.repositoryRoot, ".ephemeral") });
    unwrap(await nested.initialize());
    expectFailure(await nested.acquire({ sessionId: "nested", cwd: fixture.repositoryRoot }), "STORAGE_UNSAFE");
  });

  test("keeps exact session ownership and rejects a cross-repository replay", { timeout: 15_000 }, async () => {
    const fixture = await createRepositoryFixture();
    const secondRepository = await createRepository(join(fixture.root, "second"));
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    unwrap(await service.acquire({ sessionId: "owner", cwd: fixture.repositoryRoot }));

    expectFailure(
      await service.acquire({ sessionId: "owner", cwd: secondRepository }),
      "SESSION_CONFLICT"
    );
    expect(service.snapshot().active).toHaveLength(1);
  });

  test("fails closed on durable state corruption without touching unrelated files", async () => {
    const root = await createTemporaryRoot();
    const storageRoot = join(root, "storage");
    const unrelated = join(storageRoot, "unrelated", "keep.txt");
    await mkdir(join(storageRoot, "unrelated"), { recursive: true });
    await writeFile(unrelated, "keep\n", "utf8");
    await writeFile(join(storageRoot, "state.json"), "{not-json\n", "utf8");
    const service = new EphemeralWorktreeService({ storageRoot });

    expectFailure(await service.initialize(), "STATE_CORRUPT");
    expect(await readFile(unrelated, "utf8")).toBe("keep\n");
    expect(service.snapshot().initialized).toBe(false);
  });

  test.each(["preserved", "clean", "dirty"] as const)(
    "rejects archived %s state without an exact branch-tip identity",
    { timeout: 20_000 },
    async (mode) => {
      const fixture = await createRepositoryFixture();
      const first = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
      unwrap(await first.initialize());
      const acquired = unwrap(await first.acquire({ sessionId: `missing-tip-${mode}`, cwd: fixture.repositoryRoot }));
      await writeFile(join(acquired.lease.path, "tracked.txt"), "archive data\n", "utf8");
      unwrap(await first.release(`missing-tip-${mode}`, { retainForRestore: true }));
      first.dispose();

      await rewriteOnlyEntry(fixture.storageRoot, (entry) => {
        const archiveSnapshot = entry["archiveSnapshot"] as Readonly<Record<string, unknown>>;
        if (mode === "preserved") return { ...entry, archiveSnapshot: undefined };
        if (mode === "clean") return { ...entry, archiveSnapshot: { kind: "clean" } };
        return { ...entry, archiveSnapshot: { kind: "dirty", sha: archiveSnapshot["sha"] } };
      });

      const restarted = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
      expectFailure(await restarted.initialize({ retainSessionIds: [`missing-tip-${mode}`] }), "STATE_CORRUPT");
      expect(restarted.snapshot().initialized).toBe(false);
      await expect(lstat(acquired.lease.path)).rejects.toMatchObject({ code: "ENOENT" });
    }
  );

  test("refuses a linked storage root and leaves its target intact", async (context) => {
    const root = await createTemporaryRoot();
    const target = join(root, "actual-storage");
    const alias = join(root, "storage-alias");
    const marker = join(target, "marker.txt");
    await mkdir(target);
    await writeFile(marker, "outside\n", "utf8");
    try {
      await symlink(target, alias, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (isPermissionError(error)) {
        context.skip();
        return;
      }
      throw error;
    }

    const service = new EphemeralWorktreeService({ storageRoot: alias });
    expectFailure(await service.initialize(), "STORAGE_UNSAFE");
    expect(await readFile(marker, "utf8")).toBe("outside\n");
  });

  test("never follows a directory link substituted for a restorable slot", async (context) => {
    const fixture = await createRepositoryFixture();
    const service = new EphemeralWorktreeService({ storageRoot: fixture.storageRoot });
    unwrap(await service.initialize());
    const acquired = unwrap(await service.acquire({ sessionId: "first", cwd: fixture.repositoryRoot }));
    expect(unwrap(await service.release("first", { retainForRestore: true }))).toMatchObject({
      status: "preserved",
      reason: "restorable",
      pathRemoved: true
    });

    const outside = join(fixture.root, "outside");
    const marker = join(outside, "marker.txt");
    await mkdir(outside);
    await writeFile(marker, "protected\n", "utf8");
    try {
      await symlink(outside, acquired.lease.path, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (isPermissionError(error)) {
        context.skip();
        return;
      }
      throw error;
    }

    try {
      expectFailure(
        await service.acquire({ sessionId: "first", cwd: fixture.repositoryRoot }),
        "PATH_UNSAFE"
      );
      expect(await readFile(marker, "utf8")).toBe("protected\n");
      expect((await lstat(acquired.lease.path)).isSymbolicLink()).toBe(true);
    } finally {
      await unlink(acquired.lease.path).catch(() => undefined);
    }
  });
});

interface RepositoryFixture {
  readonly root: string;
  readonly repositoryRoot: string;
  readonly storageRoot: string;
}

async function addSparseProfile(root: string, service: EphemeralWorktreeService) {
  await mkdir(join(root, ".joko"));
  await mkdir(join(root, "other"));
  await writeFile(join(root, "other", "private.txt"), "not requested\n");
  await writeFile(join(root, ".joko", "worktree-profiles.json"), JSON.stringify({
    profiles: { code: { sparse_paths: ["src"], lfs_exclude: ["*"] } }
  }));
  await git(root, ["add", "."]); await git(root, ["commit", "-m", "two scopes"]);
  const { id, revision } = unwrap(await service.listSparseProfiles(root)).profiles[0]!;
  return { id, revision };
}

async function createRepositoryFixture(): Promise<RepositoryFixture> {
  const root = await createTemporaryRoot();
  const repositoryRoot = await createRepository(join(root, "source"));
  return { root, repositoryRoot, storageRoot: join(root, "storage") };
}

async function createLfsFixture() {
  const fixture = await createRepositoryFixture();
  const root = fixture.repositoryRoot;
  await git(root, ["lfs", "install", "--local", "--skip-repo"]);
  await git(root, ["config", "lfs.url", "file:///" + join(fixture.root, "unavailable").replaceAll("\\", "/")]);
  await writeFile(join(root, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
  const payload = Buffer.from([0, 255, 13, 10, 0, 100, 1, 16, 200]);
  await writeFile(join(root, "tracked.bin"), payload);
  await git(root, ["add", ".gitattributes", "tracked.bin"]);
  await git(root, ["commit", "-m", "store asset"]);
  return { ...fixture, payload, media: join(root, ".git", "lfs", "objects") };
}

async function createTemporaryRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-worktree-test-")));
  temporaryRoots.push(root);
  return root;
}

async function createRepository(repositoryRoot: string): Promise<string> {
  await mkdir(repositoryRoot, { recursive: true });
  await git(repositoryRoot, ["init", "--initial-branch=main"]);
  await git(repositoryRoot, ["config", "user.name", "Joko Test"]);
  await git(repositoryRoot, ["config", "user.email", "test@invalid.example"]);
  await mkdir(join(repositoryRoot, "src"));
  await writeFile(join(repositoryRoot, ".gitignore"), "*.ignored\n", "utf8");
  await writeFile(join(repositoryRoot, "tracked.txt"), "initial\n", "utf8");
  await writeFile(join(repositoryRoot, "src", "index.ts"), "export const value = 1;\n", "utf8");
  await git(repositoryRoot, ["add", "."]);
  await git(repositoryRoot, ["commit", "-m", "initial"]);
  return resolve(repositoryRoot);
}

async function git(cwd: string, args: readonly string[], standardInput?: string): Promise<string> {
  const environment: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  for (const key of ["GIT_COMMON_DIR", "GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"]) {
    delete environment[key];
  }
  return new Promise<string>((resolveResult, reject) => {
    const child = execFile("git", [...args], {
      cwd,
      encoding: "utf8",
      env: environment,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true
    }, (error, stdout, stderr) => {
      if (error !== null) {
        reject(new Error(`Git fixture command failed: ${stderr.trim()}`, { cause: error }));
        return;
      }
      resolveResult(stdout);
    });
    if (standardInput !== undefined) child.stdin?.end(standardInput);
  });
}

async function gitBranchExists(repositoryRoot: string, branch: string): Promise<boolean> {
  try {
    await git(repositoryRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

function ownerKey(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex");
}

async function snapshotRefSha(repositoryRoot: string, sessionId: string): Promise<string> {
  return (await git(repositoryRoot, [
    "for-each-ref",
    "--format=%(objectname)",
    `refs/joko/worktree-snapshots/${ownerKey(sessionId)}`
  ])).trim().toLowerCase();
}

async function persistedEntries(storageRoot: string): Promise<readonly Readonly<Record<string, unknown>>[]> {
  const parsed = JSON.parse(await readFile(join(storageRoot, "state.json"), "utf8")) as {
    readonly entries?: unknown;
  };
  if (!Array.isArray(parsed.entries)) throw new Error("Worktree fixture state has no entries array.");
  return parsed.entries as readonly Readonly<Record<string, unknown>>[];
}

async function rewriteOnlyEntry(
  storageRoot: string,
  transform: (entry: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>
): Promise<void> {
  const entries = await persistedEntries(storageRoot);
  if (entries.length !== 1 || entries[0] === undefined) {
    throw new Error("Worktree fixture state must contain exactly one entry.");
  }
  await writeFile(
    join(storageRoot, "state.json"),
    `${JSON.stringify({ format: 1, entries: [transform(entries[0])] }, undefined, 2)}\n`,
    "utf8"
  );
}

function unwrap<T>(result: WorktreeResult<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  expect(result.ok).toBe(true);
  return result.value;
}

function expectFailure(result: WorktreeResult<unknown>, code: WorktreeErrorCode): void {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error(`Expected ${code}, but the operation succeeded.`);
  expect(result.error.code).toBe(code);
}

function isPermissionError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = (error as { readonly code?: unknown }).code;
  return code === "EPERM" || code === "EACCES" || code === "ENOTSUP";
}
