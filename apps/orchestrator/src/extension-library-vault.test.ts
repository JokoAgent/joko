import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import { withCrossProcessFileLock } from "./cross-process-file-lock.js";
import {
  EXTENSION_LIBRARY_LIMITS,
  ExtensionLibraryError,
  type ExtensionLibraryLimits,
  ExtensionLibraryVault,
  validateExtensionLibraryPath,
  withWin32TransientRetry
} from "./extension-library-vault.js";

const EXTENSION_ID = `extension_${"a".repeat(32)}`;
const cleanups: Array<() => Promise<void>> = [];
const filesystem = vi.hoisted(() => ({ beforeMove: undefined as ((source: unknown, target: unknown) => Promise<void>) | undefined }));

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    link: async (...args: unknown[]) => {
      await filesystem.beforeMove?.(args[0], args[1]);
      return Reflect.apply(actual.link, undefined, args);
    },
    rename: async (...args: unknown[]) => {
      await filesystem.beforeMove?.(args[0], args[1]);
      return Reflect.apply(actual.rename, undefined, args);
    }
  };
});

afterEach(async () => {
  filesystem.beforeMove = undefined;
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function fixture(options: { readonly freeBytes?: number; readonly limits?: Partial<ExtensionLibraryLimits> } = {}) {
  const temporaryPath = await mkdtemp(join(tmpdir(), "joko-extension-library-"));
  const temporary = { path: temporaryPath, cleanup: () => rm(temporaryPath, { recursive: true, force: true }) };
  cleanups.push(temporary.cleanup);
  const root = join(temporaryPath, "library");
  const vault = new ExtensionLibraryVault({
    root,
    extensionId: EXTENSION_ID,
    freeBytes: async () => options.freeBytes,
    limits: options.limits
  });
  return { temporary, root, vault };
}

describe("ExtensionLibraryVault", () => {
  it("requires the verified file identity for SQLite backup publication and cleanup", async () => {
    const { vault } = await fixture();
    await vault.open();
    const verifiedPath = await vault.allocateTemporaryPath(".sqlite-backup");
    const unrelatedPath = await vault.allocateTemporaryPath(".sqlite-backup");
    await writeFile(verifiedPath, "verified");
    await writeFile(unrelatedPath, "separate");
    const verification = await lstat(verifiedPath, { bigint: true });

    await expect(vault.commitSqliteBackup(unrelatedPath, "backup.sqlite", verification)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(vault.discardTemporaryPath(unrelatedPath, ".sqlite-backup", verification)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(vault.stat("backup.sqlite")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await readFile(verifiedPath, "utf8")).toBe("verified");
    expect(await readFile(unrelatedPath, "utf8")).toBe("separate");
  });

  it("preserves a concurrent destination at the native no-overwrite move boundary", async () => {
    const { root, vault } = await fixture();
    await vault.open();
    await vault.write({ path: "source.txt", bytes: Buffer.from("original") });
    const source = join(root, "source.txt");
    const destination = join(root, "target.txt");
    filesystem.beforeMove = async (from, to) => {
      if (from !== source || to !== destination) return;
      filesystem.beforeMove = undefined;
      await writeFile(destination, "concurrent file", { flag: "wx" });
    };

    await expect(vault.rename({ from: "source.txt", to: "target.txt" })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(readFile(source, "utf8")).resolves.toBe("original");
    await expect(readFile(destination, "utf8")).resolves.toBe("concurrent file");
    await expect(vault.rename({ from: "source.txt", to: "target.txt", overwrite: true })).resolves.toBeDefined();
    await expect(readFile(destination, "utf8")).resolves.toBe("original");
  });

  it.each(["success", "ledger failure"])("enforces a peer's file count before publishing after %s", async outcome => {
    const limits = { maximumFiles: 2 }, { root, vault } = await fixture({ limits });
    await vault.open();
    await vault.write({ path: "a.txt", bytes: Buffer.from("a"), ifNotExists: true });
    const peer = new ExtensionLibraryVault({ root, extensionId: EXTENSION_ID, limits, usageSource: vault, freeBytes: async () => undefined });
    await peer.open();
    const usagePath = join(root, ".joko-library", "usage.json");
    if (outcome === "ledger failure") {
      await rename(usagePath, `${usagePath}.previous-fixture`);
      await mkdir(usagePath);
    }
    const writing = peer.write({ path: "b.txt", bytes: Buffer.from("b"), ifNotExists: true });
    if (outcome === "ledger failure") {
      await expect(writing).rejects.toThrow();
      await rmdir(usagePath);
    } else await writing;
    await expect(readFile(join(root, "b.txt"), "utf8")).resolves.toBe("b");

    await expect(vault.write({ path: "c.txt", bytes: Buffer.from("c"), ifNotExists: true })).rejects.toMatchObject({ code: "FILE_LIMIT" });
    await expect(lstat(join(root, "c.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await peer.delete("b.txt");
    await expect(vault.write({ path: "c.txt", bytes: Buffer.from("c"), ifNotExists: true })).resolves.toMatchObject({ path: "c.txt", bytes: 1 });
  });

  it("rejects the old staged digest when the same inode changes at the publication boundary", async () => {
    const { root, vault } = await fixture();
    await vault.open();
    const path = "published.txt", target = join(root, path), temporary = await vault.allocateTemporaryPath(".stream");
    const verified = Buffer.from("verified"), changed = Buffer.from("Verified");
    await writeFile(temporary, verified);
    const identity = await lstat(temporary, { bigint: true });
    filesystem.beforeMove = async (from, to) => {
      if (from !== temporary || to !== target) return;
      filesystem.beforeMove = undefined;
      await writeFile(temporary, changed);
      await utimes(temporary, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    };

    await expect(vault.commitStagedWrite({ temporaryPath: temporary, temporaryIdentity: identity, path,
      bytes: verified.byteLength, sha256: createHash("sha256").update(verified).digest("hex"), ifNotExists: true }))
      .rejects.toMatchObject({ code: "CONFLICT", message: "Library staged content changed during publication." });
    await expect(vault.read({ path })).resolves.toEqual({ path, bytes: changed, sha256: createHash("sha256").update(changed).digest("hex") });
    await expect(vault.status()).resolves.toMatchObject({ usage: { files: 1, bytes: changed.byteLength } });
  });

  it.each([{ bytes: 6 }, { bytes: 1024 * 1024 + 1 }])("repairs $bytes damaged metadata bytes without discarding them", async ({ bytes }) => {
    const { root, vault } = await fixture();
    const damaged = "x".repeat(bytes);
    await expect(vault.open()).resolves.toMatchObject({ state: "ready", usage: { files: 0, bytes: 0 } });
    await vault.write({ path: "projects/alpha.txt", bytes: Buffer.from("alpha") });
    await writeFile(join(root, ".joko-library", "usage.json"), "broken");

    const reopened = new ExtensionLibraryVault({ root, extensionId: EXTENSION_ID });
    await expect(reopened.open()).resolves.toMatchObject({ state: "ready", usage: { files: 1, bytes: 5 } });
    await writeFile(join(root, ".joko-library", "metadata.json"), damaged);
    const corrupt = new ExtensionLibraryVault({ root, extensionId: EXTENSION_ID });
    await expect(corrupt.open()).resolves.toMatchObject({ state: "unavailable", reason: "metadata_corrupt" });
    await expect(corrupt.read({ path: "projects/alpha.txt" })).rejects.toMatchObject({ code: "CORRUPT" });
    await expect(corrupt.repairMetadata()).resolves.toMatchObject({ state: "ready", usage: { files: 1, bytes: 5 } });
    const preserved = (await readdir(join(root, ".joko-library")))
      .find((name) => name.startsWith("metadata.corrupt."));
    expect(preserved).toEqual(expect.any(String));
    const preservedBytes = await readFile(join(root, ".joko-library", preserved!), "utf8");
    expect(createHash("sha256").update(preservedBytes).digest("hex")).toBe(createHash("sha256").update(damaged).digest("hex"));
  });

  it("reconciles a valid but stale usage ledger at startup and never creates a missing bound root", async () => {
    const { temporary, root, vault } = await fixture();
    await vault.open();
    await vault.write({ path: "actual.txt", bytes: Buffer.from("actual") });
    await writeFile(join(root, ".joko-library", "usage.json"), JSON.stringify({
      format: 1,
      files: 0,
      bytes: 0,
      revision: "41",
      updatedAt: 1
    }));
    const reopened = new ExtensionLibraryVault({ root, extensionId: EXTENSION_ID });
    await expect(reopened.open({ create: false })).resolves.toMatchObject({
      state: "ready",
      usage: { files: 1, bytes: 6, revision: 42n }
    });

    const missingRoot = join(temporary.path, "missing-bound-library");
    const missing = new ExtensionLibraryVault({ root: missingRoot, extensionId: EXTENSION_ID });
    await expect(missing.open({ create: false })).resolves.toMatchObject({ state: "unavailable", reason: "io" });
    await expect(lstat(missingRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("atomically reads, writes, pages, renames, and deletes portable keys with owner-computed hashes", async () => {
    const { root, vault } = await fixture();
    await vault.open();
    const written = await vault.write({ path: "canvases/one/data.json", bytes: Buffer.from("first") });
    expect(written).toEqual({
      path: "canvases/one/data.json",
      bytes: 5,
      sha256: "a7937b64b8caa58f03721bb6bacf5c78cb235febe0e70b1b84cd99541461a08e"
    });
    await expect(vault.write({ path: "canvases/one/data.json", bytes: Buffer.from("other"), ifNotExists: true }))
      .rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    await vault.write({ path: "canvases/two/data.json", bytes: Buffer.from("second") });
    await vault.mkdir("empty/folder");

    const page = await vault.list({ recursive: true, limit: 2 });
    expect(page.entries).toHaveLength(2);
    expect(page.nextCursor).toEqual(expect.any(String));
    const secondPage = await vault.list({ recursive: true, limit: 20, cursor: page.nextCursor });
    expect([...page.entries, ...secondPage.entries].map((entry) => entry.path)).toEqual([
      "canvases",
      "canvases/one",
      "canvases/one/data.json",
      "canvases/two",
      "canvases/two/data.json",
      "empty",
      "empty/folder"
    ]);
    await vault.rename({ from: "canvases/one/data.json", to: "canvases/one/renamed.json" });
    await expect(vault.read({ path: "canvases/one/renamed.json" })).resolves.toMatchObject({ bytes: Buffer.from("first") });
    await vault.delete("canvases", true);
    await expect(readFile(join(root, "canvases", "one", "renamed.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("enforces read-only, disk reserve, soft limit, file fuse, and stale pagination", async () => {
    const { vault } = await fixture({
      freeBytes: 20,
      limits: { diskReserveBytes: 10, softLimitBytes: 3, maximumFiles: 2 }
    });
    await vault.open();
    await vault.write({ path: "one.txt", bytes: Buffer.from("1234") });
    await expect(vault.status()).resolves.toMatchObject({ softLimitExceeded: true });
    await vault.write({ path: "two.txt", bytes: Buffer.from("2") });
    const page = await vault.list({ recursive: true, limit: 1 });
    vault.setReadonly(true);
    await expect(vault.read({ path: "one.txt" })).resolves.toMatchObject({ bytes: Buffer.from("1234") });
    await expect(vault.write({ path: "three.txt", bytes: Buffer.from("3") })).rejects.toMatchObject({ code: "READ_ONLY" });
    vault.setReadonly(false);
    await vault.rename({ from: "two.txt", to: "renamed.txt" });
    await expect(vault.list({ recursive: true, cursor: page.nextCursor })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(vault.write({ path: "three.txt", bytes: Buffer.from("3") })).rejects.toMatchObject({ code: "FILE_LIMIT" });
    await expect(vault.write({ path: "three.txt", bytes: Buffer.from("12345678901") })).rejects.toMatchObject({ code: "DISK_FULL" });
  });

  it("rejects traversal, hidden/Windows aliases, symlink ancestry, and special objects", async ({ skip }) => {
    for (const value of ["../escape", "/absolute", "C:/drive", ".joko-library/meta.json", "a\\b", "con/file", "a./file", "a//b"]) {
      expect(() => validateExtensionLibraryPath(value)).toThrow(ExtensionLibraryError);
    }
    const { temporary, root, vault } = await fixture();
    await vault.open();
    await writeFile(join(root, ".extension-hidden"), "hidden");
    await expect(vault.snapshot()).rejects.toMatchObject({ code: "CORRUPT" });
    await rm(join(root, ".extension-hidden"));
    const outside = join(temporary.path, "outside");
    await mkdir(outside);
    try {
      await symlink(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") skip();
      throw error;
    }
    await expect(vault.write({ path: "linked/escape.txt", bytes: Buffer.from("no") })).rejects.toMatchObject({ code: "PATH_INVALID" });
    const info = await lstat(join(root, "linked"));
    expect(info.isSymbolicLink() || process.platform === "win32").toBe(true);
    expect(constants.O_RDONLY).toBeTypeOf("number");
  });

  it("identity-fences the root and every destructive filesystem mutation", async () => {
    let mutation: ((operation: "write" | "staged_write" | "mkdir" | "delete" | "rename" | "sqlite") => Promise<void>) | undefined;
    const temporaryPath = await mkdtemp(join(tmpdir(), "joko-extension-library-race-"));
    cleanups.push(() => rm(temporaryPath, { recursive: true, force: true }));
    const root = join(temporaryPath, "library");
    const vault = new ExtensionLibraryVault({
      root,
      extensionId: EXTENSION_ID,
      beforeFilesystemMutation: (operation) => mutation?.(operation)
    });
    await vault.open();

    mutation = async (operation) => {
      if (operation === "write") throw new ExtensionLibraryError("UNAVAILABLE", "revoked");
    };
    await expect(vault.write({ path: "blocked/write.txt", bytes: Buffer.from("blocked") }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(lstat(join(root, "blocked"))).rejects.toMatchObject({ code: "ENOENT" });

    mutation = async (operation) => {
      if (operation === "mkdir") throw new ExtensionLibraryError("UNAVAILABLE", "revoked");
    };
    await expect(vault.mkdir("blocked-directory")).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(lstat(join(root, "blocked-directory"))).rejects.toMatchObject({ code: "ENOENT" });
    mutation = undefined;

    await vault.write({ path: "write.txt", bytes: Buffer.from("old") });
    mutation = async (operation) => {
      if (operation !== "write") return;
      mutation = undefined;
      await rename(join(root, "write.txt"), join(root, "write.old"));
      await writeFile(join(root, "write.txt"), "concurrent");
    };
    await expect(vault.write({ path: "write.txt", bytes: Buffer.from("new") })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(readFile(join(root, "write.txt"), "utf8")).resolves.toBe("concurrent");

    const staged = await vault.allocateTemporaryPath(".stream");
    const streamBytes = Buffer.from("stream");
    await writeFile(staged, streamBytes);
    mutation = async (operation) => {
      if (operation !== "staged_write") return;
      mutation = undefined;
      await writeFile(join(root, "appeared.txt"), "concurrent");
    };
    await expect(vault.commitStagedWrite({
      temporaryPath: staged,
      path: "appeared.txt",
      bytes: streamBytes.byteLength,
      sha256: createHash("sha256").update(streamBytes).digest("hex")
    })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(readFile(join(root, "appeared.txt"), "utf8")).resolves.toBe("concurrent");

    await vault.write({ path: "delete.txt", bytes: Buffer.from("old") });
    mutation = async (operation) => {
      if (operation !== "delete") return;
      mutation = undefined;
      await rename(join(root, "delete.txt"), join(root, "delete.old"));
      await writeFile(join(root, "delete.txt"), "concurrent");
    };
    await expect(vault.delete("delete.txt")).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(readFile(join(root, "delete.txt"), "utf8")).resolves.toBe("concurrent");

    await vault.write({ path: "rename.txt", bytes: Buffer.from("old") });
    mutation = async (operation) => {
      if (operation !== "rename") return;
      mutation = undefined;
      await rename(join(root, "rename.txt"), join(root, "rename.old"));
      await writeFile(join(root, "rename.txt"), "concurrent");
    };
    await expect(vault.rename({ from: "rename.txt", to: "renamed.txt" })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(readFile(join(root, "rename.txt"), "utf8")).resolves.toBe("concurrent");
    await expect(lstat(join(root, "renamed.txt"))).rejects.toMatchObject({ code: "ENOENT" });

    await rename(root, join(temporaryPath, "original-library"));
    await mkdir(root);
    await expect(vault.write({ path: "replacement.txt", bytes: Buffer.from("no") })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(lstat(join(root, "replacement.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retries bounded Win32 transient EPERM/EBUSY/EACCES locks and aborts if the source file changes during backoff", async () => {
    const temporaryPath = await mkdtemp(join(tmpdir(), "joko-library-win32-retry-"));
    cleanups.push(() => rm(temporaryPath, { recursive: true, force: true }));
    const sourceFile = join(temporaryPath, "source.txt");
    await writeFile(sourceFile, "stable");

    let attempts = 0;
    const codes = ["EPERM", "EBUSY", "EACCES"] as const;
    const recovered = await withWin32TransientRetry(async () => {
      attempts += 1;
      if (attempts <= codes.length) {
        throw Object.assign(new Error("transient lock"), { code: codes[attempts - 1] });
      }
      return "ok";
    }, {
      platform: "win32",
      sourcePath: sourceFile,
      anchorPaths: [temporaryPath],
      delaysMs: [1, 1, 1, 1]
    });
    expect(recovered).toBe("ok");
    expect(attempts).toBe(4);

    let nonTransientAttempts = 0;
    await expect(withWin32TransientRetry(async () => {
      nonTransientAttempts += 1;
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    }, {
      platform: "win32",
      anchorPaths: [temporaryPath],
      delaysMs: [1, 1]
    })).rejects.toMatchObject({ code: "ENOENT" });
    expect(nonTransientAttempts).toBe(1);

    let replacedAttempts = 0;
    await expect(withWin32TransientRetry(async () => {
      replacedAttempts += 1;
      const err = Object.assign(new Error("locked"), { code: "EBUSY" });
      await writeFile(sourceFile, "tampered-during-backoff");
      throw err;
    }, {
      platform: "win32",
      sourcePath: sourceFile,
      anchorPaths: [temporaryPath],
      delaysMs: [1, 1]
    })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(replacedAttempts).toBe(1);
  });

  it("excludes a second process and reloads its committed metadata after the writer exits holding the lock", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-library-vault-process-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const vault = new ExtensionLibraryVault({ root, extensionId: EXTENSION_ID });
    await vault.open({ create: true });
    const file = join(root, ".joko-library", "metadata.json"), lock = file + ".lock";
    const child = (body: string) => promisify(execFile)(process.execPath, [
      "--import", import.meta.resolve("tsx"), "--input-type=module", "--eval",
      `const [, root, extensionId, lock, lockModule, vaultModule] = process.argv;
       const { withCrossProcessFileLock } = await import(lockModule);
       ${body}`,
      root, EXTENSION_ID, lock, new URL("./cross-process-file-lock.ts", import.meta.url).href,
      new URL("./extension-library-vault.ts", import.meta.url).href
    ], { timeout: 15_000, windowsHide: true });
    await withCrossProcessFileLock(lock, { label: "parent" }, async status => {
      expect(status.held).toBe(true);
      const { stdout } = await child(`
        const status = await withCrossProcessFileLock(lock, { label: "probe", waitMs: 0 }, async value => value);
        console.log(JSON.stringify(status));
      `);
      expect(JSON.parse(stdout)).toEqual({ held: false, reason: "busy" });
      expect(JSON.parse(await readFile(lock, "utf8"))).toMatchObject({ pid: process.pid, label: "parent" });
    });
    await child(`
      const { ExtensionLibraryVault } = await import(vaultModule);
      const writer = new ExtensionLibraryVault({ root, extensionId });
      await writer.open({ create: false });
      await writer.markOrphaned("Writer");
      await withCrossProcessFileLock(lock, { label: "retired-writer" }, async status => process.exit(status.held ? 0 : 1));
    `);
    const retired = JSON.parse(await readFile(lock, "utf8"));
    expect(retired.label).toBe("retired-writer");
    expect(retired.pid).not.toBe(process.pid);
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ revision: "2", orphaned: { name: "Writer" } });
    await vault.clearOrphaned();
    const stored = JSON.parse(await readFile(file, "utf8"));
    expect(stored.revision).toBe("3");
    expect(stored.orphaned).toBeUndefined();
    await expect(lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });
  }, 40_000);

  it("reloads latest metadata revision under cross-process lock when two vault instances update orphaned state", async () => {
    const temporaryPath = await mkdtemp(join(tmpdir(), "joko-library-vault-xproc-"));
    cleanups.push(() => rm(temporaryPath, { recursive: true, force: true }));
    const root = join(temporaryPath, "lib");
    const vaultA = new ExtensionLibraryVault({ root, extensionId: EXTENSION_ID });
    const vaultB = new ExtensionLibraryVault({ root, extensionId: EXTENSION_ID });
    await vaultA.open({ create: true });
    await vaultB.open({ create: false });

    await vaultB.markOrphaned("Plugin B");
    // vaultA still had cached revision 1 with orphaned === undefined; clearOrphaned must reload revision 2 and increment to 3.
    await vaultA.clearOrphaned();

    const stored = JSON.parse(await readFile(join(root, ".joko-library", "metadata.json"), "utf8")) as {
      revision: string;
      orphaned?: unknown;
    };
    expect(stored.revision).toBe("3");
    expect(stored.orphaned).toBeUndefined();
  });
});
