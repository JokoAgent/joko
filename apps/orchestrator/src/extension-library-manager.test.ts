import { createHash } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ExtensionLibraryManager,
  type ExtensionLibraryAuthority,
  type ExtensionLibraryManagerOptions
} from "./extension-library-manager.js";
import { copyExtensionLibrary } from "./extension-library-transfer.js";
import { ExtensionLibraryVault } from "./extension-library-vault.js";

const EXTENSION_ID = `extension_${"c".repeat(32)}`;
const authority: ExtensionLibraryAuthority = {
  extensionId: EXTENSION_ID,
  extensionRevision: 1n,
  resourceId: "resource-library",
  resourceRevision: 1n,
  discoveredRevision: "sha256:library",
  backendId: "pi",
  backendRevision: 1n,
  backendGeneration: 1,
  name: "Canvas",
  library: { schemaVersion: 1, extensionEntry: "extensions/canvas.ts" }
};
const cleanups: Array<() => Promise<void>> = [];
const filesystem = vi.hoisted(() => ({
  orphanMarkerTempPrefix: undefined as string | undefined,
  staging: undefined as ((path: string) => Promise<void>) | undefined,
  bindingControlTempPrefix: undefined as string | undefined
}));

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: unknown[]) => {
      const [path, flags] = args;
      if (filesystem.orphanMarkerTempPrefix && typeof path === "string"
        && path.startsWith(filesystem.orphanMarkerTempPrefix) && path.endsWith(".tmp") && flags === "wx") {
        filesystem.orphanMarkerTempPrefix = undefined;
        throw Object.assign(new Error("Injected Library orphan marker staging error"), { code: "EIO" });
      }
      if (filesystem.bindingControlTempPrefix && typeof path === "string"
        && path.startsWith(filesystem.bindingControlTempPrefix) && path.endsWith(".tmp") && flags === "wx") {
        filesystem.bindingControlTempPrefix = undefined;
        throw Object.assign(new Error("Injected Library binding control staging error"), { code: "EIO" });
      }
      const handle = await Reflect.apply(actual.open, undefined, args);
      if (filesystem.staging && typeof path === "string" && path.endsWith(".tmp") && flags === "wx") {
        try { await filesystem.staging(path); }
        catch (error) { await handle.close(); throw error; }
      }
      return handle;
    }
  };
});

afterEach(async () => {
  filesystem.orphanMarkerTempPrefix = undefined;
  filesystem.bindingControlTempPrefix = undefined;
  filesystem.staging = undefined;
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function fixture(options: Partial<Omit<ExtensionLibraryManagerOptions, "rootDirectory">> = {}) {
  const temporaryPath = await mkdtemp(join(tmpdir(), "joko-extension-library-manager-"));
  cleanups.push(() => rm(temporaryPath, { recursive: true, force: true }));
  const manager = new ExtensionLibraryManager({
    rootDirectory: join(temporaryPath, "owner"),
    freeBytes: async () => 64 * 1024 * 1024 * 1024,
    ...options
  });
  await manager.initialize();
  cleanups.push(() => manager.close().catch(() => undefined));
  return { temporaryPath, manager };
}

function currentAuthority(expected = authority) {
  return async () => {
    if (expected.extensionRevision !== authority.extensionRevision) throw new Error("stale authority");
  };
}

describe("ExtensionLibraryManager", () => {
  it.each([false, true])("recovers after a trash container was created before its manifest (has contents=%s)", async hasContents => {
    const { manager, temporaryPath } = await fixture();
    const secondAuthority = { ...authority, extensionId: `extension_${"d".repeat(32)}`, name: "Independent Library", resourceId: "second-library" };
    const scope = (owner: ExtensionLibraryAuthority, digit: string) => ({ authority: owner, connectionId: "original-owner",
      surfaceId: `extension_surface_${digit.repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, assertAuthorityCurrent: currentAuthority(owner) });
    const first = scope(authority, "1"), second = scope(secondAuthority, "2");
    const original = await manager.openSession(first), independent = await manager.openSession(second);
    await manager.write(original.sessionId, first.connectionId, { path: "source.txt", bytes: Buffer.from("Original source") });
    await manager.write(independent.sessionId, second.connectionId, { path: "other.txt", bytes: Buffer.from("Independent bytes") });
    await manager.close();
    const rootDirectory = join(temporaryPath, "owner");
    const unfinished = join(rootDirectory, "trash", `library_trash_${"9".repeat(32)}`);
    await mkdir(unfinished);
    if (hasContents) await writeFile(join(unfinished, "owned-evidence"), "Keep these bytes");

    const reopened = new ExtensionLibraryManager({ rootDirectory, freeBytes: async () => 64 * 1024 * 1024 * 1024 });
    cleanups.push(() => reopened.close().catch(() => undefined));
    await reopened.initialize();
    if (hasContents) {
      await expect(reopened.overview(second)).resolves.toMatchObject({ state: "unavailable", reason: "state_corrupt" });
      await expect(readFile(join(unfinished, "owned-evidence"), "utf8")).resolves.toBe("Keep these bytes");
      return;
    }
    expect(reopened.listTrash()).toEqual([]);
    await expect(reopened.overview(second)).resolves.toMatchObject({ state: "ready" });
    const firstOpen = await reopened.openSession(first), secondOpen = await reopened.openSession(second);
    await expect(reopened.read(firstOpen.sessionId, first.connectionId, { path: "source.txt" })).resolves.toMatchObject({ bytes: Buffer.from("Original source") });
    await expect(reopened.read(secondOpen.sessionId, second.connectionId, { path: "other.txt" })).resolves.toMatchObject({ bytes: Buffer.from("Independent bytes") });
    await expect(readdir(unfinished)).resolves.toEqual([]);
  });

  it("rejects a cursor after another authorized session removes its preceding entry", async () => {
    const { manager } = await fixture();
    const open = (connectionId: string, digit: string) => manager.openSession({ authority, connectionId,
      surfaceId: `extension_surface_${digit.repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, assertAuthorityCurrent: currentAuthority() });
    const a = await open("web-a", "1"), b = await open("web-b", "2");
    expect(a.bindingGeneration).toBe(b.bindingGeneration);
    for (const name of ["a.txt", "b.txt", "c.txt"]) await manager.write(a.sessionId, "web-a", { path: name, bytes: Buffer.from(name) });
    const first = await manager.list(a.sessionId, "web-a", { limit: 1 });
    expect(first.entries.map(entry => entry.path)).toEqual(["a.txt"]);
    expect(first.nextCursor).toBeDefined();
    await manager.delete(b.sessionId, "web-b", "a.txt");

    await expect(manager.list(a.sessionId, "web-a", { limit: 1, cursor: first.nextCursor! })).rejects.toMatchObject({ code: "CONFLICT" });
    const restarted = await manager.list(a.sessionId, "web-a", { limit: 1 });
    expect(restarted.entries.map(entry => entry.path)).toEqual(["b.txt"]);
    const remaining = await manager.list(a.sessionId, "web-a", { limit: 1, cursor: restarted.nextCursor! });
    expect(remaining.entries.map(entry => entry.path)).toEqual(["c.txt"]);
    expect(remaining.nextCursor).toBeUndefined();
  });

  it("protects a SQLite file and its containing directory across authorized sessions", async () => {
    const { manager } = await fixture();
    const owner = { authority, assertAuthorityCurrent: currentAuthority() };
    const open = (connectionId: string, digit: string) => manager.openSession({ ...owner, connectionId,
      surfaceId: `extension_surface_${digit.repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000 });
    const sql = await open("sql", "1"), files = await open("files", "2");
    const path = "mail/state.sqlite";
    const database = await manager.databaseOpen(sql.sessionId, "sql", { path, create: true });
    await manager.databaseExecute(sql.sessionId, "sql", database.handleId, "CREATE TABLE notes (body TEXT)");
    await manager.databaseExecute(sql.sessionId, "sql", database.handleId, "INSERT INTO notes VALUES (?)", ["kept"]);
    const location = (await manager.overview(owner)).location!;
    await expect(lstat(join(location.path, `${path}-wal`))).resolves.toBeDefined();
    const readonly = await manager.databaseOpen(files.sessionId, "files", { path, readonly: true });
    await manager.databaseClose(files.sessionId, "files", readonly.handleId);

    const conflict = { code: "CONFLICT", message: "Close the Library database before changing its files." };
    await expect(manager.delete(files.sessionId, "files", path)).rejects.toMatchObject(conflict);
    await expect(manager.delete(files.sessionId, "files", "mail", true)).rejects.toMatchObject(conflict);
    await expect(manager.rename(files.sessionId, "files", { from: "mail", to: "other" })).rejects.toMatchObject(conflict);
    await expect(manager.rename(files.sessionId, "files", { from: path, to: "mail/other.sqlite" })).rejects.toMatchObject(conflict);
    await manager.write(files.sessionId, "files", { path: "replacement.bin", bytes: Buffer.from("new!") });
    await expect(manager.rename(files.sessionId, "files", { from: "replacement.bin", to: path, overwrite: true }))
      .rejects.toMatchObject(conflict);
    await expect(manager.write(files.sessionId, "files", { path, bytes: Buffer.from("new!") })).rejects.toMatchObject(conflict);
    const stream = await manager.writeBegin(files.sessionId, "files", { path, totalBytes: 4 });
    await manager.writeChunk(files.sessionId, "files", { streamId: stream.streamId, sequence: 0, bytes: Buffer.from("new!") });
    await expect(manager.writeCommit(files.sessionId, "files", stream.streamId)).rejects.toMatchObject(conflict);

    await expect(manager.databaseExecute(sql.sessionId, "sql", database.handleId, "SELECT body FROM notes"))
      .resolves.toMatchObject({ rows: [{ body: "kept" }] });
    await manager.databaseClose(sql.sessionId, "sql", database.handleId);
    const moved = "mail/moved.sqlite";
    await expect(manager.rename(files.sessionId, "files", { from: path, to: moved })).resolves.toEqual({ from: path, to: moved });
    const reopened = await manager.databaseOpen(files.sessionId, "files", { path: moved, readonly: true });
    await expect(manager.databaseExecute(files.sessionId, "files", reopened.handleId, "SELECT body FROM notes"))
      .resolves.toMatchObject({ rows: [{ body: "kept" }] });
  });

  it("preserves closed database files with existing SQLite sidecars", async () => {
    const { manager } = await fixture();
    const owner = { authority, assertAuthorityCurrent: currentAuthority() };
    const files = await manager.openSession({ ...owner, connectionId: "files", surfaceId: `extension_surface_${"1".repeat(32)}`,
      surfaceExpiresAt: 8_640_000_000_000_000 });
    const path = "state.sqlite";
    const bytes = Buffer.from("original");
    await manager.write(files.sessionId, "files", { path, bytes });
    const location = (await manager.overview(owner)).location!;
    const sidecar = join(location.path, `${path}-JOURNAL`);
    await writeFile(sidecar, "retained sidecar");
    const conflict = { code: "CONFLICT", message: "The Library database still has SQLite sidecars." };

    await expect(manager.delete(files.sessionId, "files", path)).rejects.toMatchObject(conflict);
    await expect(manager.rename(files.sessionId, "files", { from: path, to: "other.sqlite" })).rejects.toMatchObject(conflict);
    await expect(manager.write(files.sessionId, "files", { path, bytes: Buffer.from("changed") })).rejects.toMatchObject(conflict);
    await expect(readFile(sidecar, "utf8")).resolves.toBe("retained sidecar");
    const reopened = new ExtensionLibraryVault({ root: location.path, extensionId: authority.extensionId });
    await expect(reopened.open({ create: false })).resolves.toMatchObject({ state: "ready" });
    await expect(reopened.read({ path })).resolves.toMatchObject({ bytes });
  });

  it("bounds session expiry to its surface and retires only that surface's streams and database handles", async () => {
    const { manager } = await fixture();
    const firstSurface = `extension_surface_${"1".repeat(32)}`, secondSurface = `extension_surface_${"2".repeat(32)}`;
    const first = await manager.openSession({ authority, connectionId: "web-surface", surfaceId: firstSurface,
      surfaceExpiresAt: Date.now() + 15_000, assertAuthorityCurrent: currentAuthority() });
    expect(first.expiresAt).toBeLessThanOrEqual(Date.now() + 15_000);
    const second = await manager.openSession({ authority, connectionId: "web-surface", surfaceId: secondSurface,
      surfaceExpiresAt: 8_640_000_000_000_000, assertAuthorityCurrent: currentAuthority() });
    await manager.write(second.sessionId, "web-surface", { path: "mail", bytes: Buffer.from("mail") });
    const stream = await manager.writeBegin(first.sessionId, "web-surface", { path: "pending", totalBytes: 4 });
    const database = await manager.databaseOpen(first.sessionId, "web-surface", { path: "mail.sqlite", create: true });
    await manager.closeSurface(firstSurface, "foreign-connection");
    await expect(manager.read(first.sessionId, "web-surface", { path: "mail" })).resolves.toMatchObject({ bytes: Buffer.from("mail") });
    const closing = manager.closeSurface(firstSurface, "web-surface");
    await closing;
    await expect(manager.writeChunk(first.sessionId, "web-surface", { streamId: stream.streamId, sequence: 0, bytes: Buffer.from("late") }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(manager.databaseExecute(first.sessionId, "web-surface", database.handleId, "SELECT 1"))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(manager.read(second.sessionId, "web-surface", { path: "mail" })).resolves.toMatchObject({ bytes: Buffer.from("mail") });
  });

  it.runIf(process.platform !== "win32").each(["unchanged", "replaced file", "redirected parent"])(
    "aborts a staged Library stream with a %s without deleting another file", async (change) => {
      const { manager, temporaryPath } = await fixture();
      const owner = { authority, assertAuthorityCurrent: currentAuthority() };
      const session = await manager.openSession({ ...owner, connectionId: "stream-owner",
        surfaceId: `extension_surface_${"1".repeat(32)}`, surfaceExpiresAt: Date.now() + 60_000 });
      const overview = await manager.overview(owner);
      const stream = await manager.writeBegin(session.sessionId, "stream-owner", { path: "file.txt", totalBytes: 8 });
      await manager.writeChunk(session.sessionId, "stream-owner", { streamId: stream.streamId, sequence: 0, bytes: Buffer.from("part") });
      const staging = join(overview.location!.path, ".joko-library", "tmp");
      const [name] = await readdir(staging);
      expect(name).toMatch(/\.stream$/u);
      const staged = join(staging, name!);
      const displaced = join(temporaryPath, "original-stream");
      const outside = join(temporaryPath, "outside");
      if (change === "replaced file") {
        await rename(staged, displaced);
        await writeFile(staged, "replacement");
      } else if (change === "redirected parent") {
        await rename(staging, displaced);
        await mkdir(outside);
        await writeFile(join(outside, name!), "outside file");
        await symlink(outside, staging, "dir");
      }

      await expect(manager.writeAbort(session.sessionId, "stream-owner", stream.streamId)).resolves.toBe(true);
      await expect(manager.writeAbort(session.sessionId, "stream-owner", stream.streamId)).resolves.toBe(false);
      if (change === "unchanged") {
        await expect(readFile(staged)).rejects.toMatchObject({ code: "ENOENT" });
      } else if (change === "replaced file") {
        await expect(readFile(displaced, "utf8")).resolves.toBe("part");
        await expect(readFile(staged, "utf8")).resolves.toBe("replacement");
      } else {
        await expect(readFile(join(displaced, name!), "utf8")).resolves.toBe("part");
        await expect(readFile(join(outside, name!), "utf8")).resolves.toBe("outside file");
      }
    });

  it("fences file, stream, and SQLite handles to the exact connection, authority, and binding generation", async () => {
    const { manager } = await fixture();
    await expect(manager.overview({ authority, assertAuthorityCurrent: currentAuthority() })).resolves.toMatchObject({
      state: "ready",
      usage: { files: 0, bytes: 0 }
    });
    let currentRevision = 1n;
    const opened = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000,
      authority,
      connectionId: "web-1",
      assertAuthorityCurrent: () => {
        if (currentRevision !== 1n) throw new Error("stale authority");
      }
    });
    expect(opened.bindingGeneration).toBe(1n);
    await manager.write(opened.sessionId, "web-1", { path: "documents/one.txt", bytes: Buffer.from("one") });
    const expectedHash = createHash("sha256").update("streamed").digest("hex");
    const stream = await manager.writeBegin(opened.sessionId, "web-1", {
      path: "documents/two.txt",
      totalBytes: 8,
      sha256: expectedHash
    });
    await manager.writeChunk(opened.sessionId, "web-1", { streamId: stream.streamId, sequence: 0, bytes: Buffer.from("stre") });
    await expect(manager.writeChunk(opened.sessionId, "web-1", {
      streamId: stream.streamId,
      sequence: 0,
      bytes: Buffer.from("bad")
    })).rejects.toMatchObject({ code: "CONFLICT" });
    await manager.writeChunk(opened.sessionId, "web-1", { streamId: stream.streamId, sequence: 1, bytes: Buffer.from("amed") });
    await expect(manager.writeCommit(opened.sessionId, "web-1", stream.streamId)).resolves.toMatchObject({
      path: "documents/two.txt",
      bytes: 8,
      sha256: expectedHash
    });
    await expect(manager.read(opened.sessionId, "web-1", { path: "documents/two.txt" }))
      .resolves.toMatchObject({ bytes: Buffer.from("streamed") });

    const database = await manager.databaseOpen(opened.sessionId, "web-1", { path: "state.sqlite", create: true });
    await manager.databaseMigrate(opened.sessionId, "web-1", database.handleId, [
      { version: 1, statements: ["CREATE TABLE cards(id INTEGER PRIMARY KEY, title TEXT NOT NULL)"] }
    ]);
    await manager.databaseExecute(opened.sessionId, "web-1", database.handleId, "INSERT INTO cards(title) VALUES (?)", ["first"]);
    await expect(manager.databaseExecute(opened.sessionId, "web-1", database.handleId, "SELECT title FROM cards"))
      .resolves.toMatchObject({ rows: [{ title: "first" }] });

    await expect(manager.read(opened.sessionId, "other-connection", { path: "documents/one.txt" }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    currentRevision = 2n;
    await expect(manager.read(opened.sessionId, "web-1", { path: "documents/one.txt" }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(manager.closeSession(opened.sessionId, "web-1")).resolves.toBe(false);
  });

  it("holds catalog authority changes across commit, retires sessions, and marks uninstall data orphaned", async () => {
    const { manager } = await fixture();
    const opened = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000,
      authority,
      connectionId: "web-authority-change",
      assertAuthorityCurrent: currentAuthority()
    });
    await manager.write(opened.sessionId, "web-authority-change", {
      path: "kept.txt",
      bytes: Buffer.from("kept")
    });

    const lease = await manager.acquireAuthorityChange(EXTENSION_ID);
    let queuedStarted = false;
    const queued = manager.overview({
      authority,
      assertAuthorityCurrent: () => { queuedStarted = true; }
    });
    await Promise.resolve();
    expect(queuedStarted).toBe(false);
    await lease.release({ orphaned: [{ extensionId: EXTENSION_ID, name: "Canvas" }] });

    await expect(queued).resolves.toMatchObject({ orphaned: true, usage: { files: 1, bytes: 4 } });
    await expect(manager.closeSession(opened.sessionId, "web-authority-change")).resolves.toBe(false);
  });

  it("releases uninstall authority and reopens the original Library after isolated orphan marker staging failures", async () => {
    const report = vi.fn();
    const { manager } = await fixture({ onOrphanMarkerWriteFailure: report });
    const sibling = { ...authority, extensionId: `extension_${"d".repeat(32)}` };
    const originalOwner = { authority, assertAuthorityCurrent: currentAuthority() };
    const siblingOwner = { authority: sibling, assertAuthorityCurrent: currentAuthority(sibling) };
    const connectionId = "local-library-owner";
    const open = (owner: typeof originalOwner, suffix: string) => manager.openSession({
      ...owner, connectionId, surfaceId: `extension_surface_${suffix.repeat(32)}`, surfaceExpiresAt: Date.now() + 60_000
    });
    const original = await open(originalOwner, "0");
    const other = await open(siblingOwner, "1");
    const cover = Buffer.from("original cover");
    await manager.write(original.sessionId, connectionId, { path: "cover.png", bytes: cover });
    await manager.write(other.sessionId, connectionId, { path: "kept.txt", bytes: Buffer.from("sibling") });
    const overview = await manager.overview(originalOwner);
    const markerTempPrefix = join(overview.location!.path, ".joko-library", "metadata.json.");
    const lease = await manager.acquireAuthorityChanges([authority.extensionId, sibling.extensionId]);
    filesystem.orphanMarkerTempPrefix = markerTempPrefix;
    await expect(lease.release({ orphaned: [
      { extensionId: authority.extensionId, name: authority.name },
      { extensionId: sibling.extensionId, name: sibling.name }
    ] })).resolves.toBeUndefined();
    expect(report.mock.calls).toEqual([["mark"]]);
    await expect(manager.read(original.sessionId, connectionId, { path: "cover.png" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(manager.overview(originalOwner)).resolves.toMatchObject({ orphaned: false, usage: { files: 1, bytes: cover.length } });
    await expect(manager.overview(siblingOwner)).resolves.toMatchObject({ orphaned: true, usage: { files: 1 } });

    await manager.revokeExtension(authority.extensionId, authority.name);
    const reinstalled = { authority: { ...authority, extensionRevision: 2n, resourceRevision: 2n },
      assertAuthorityCurrent: async () => undefined };
    await expect(manager.overview(reinstalled)).resolves.toMatchObject({ orphaned: true });
    filesystem.orphanMarkerTempPrefix = markerTempPrefix;
    const next = await open(reinstalled, "2");
    expect(report.mock.calls).toEqual([["mark"], ["clear"]]);
    expect(next.bindingGeneration).toBe(original.bindingGeneration);
    await expect(manager.read(next.sessionId, connectionId, { path: "cover.png" })).resolves.toMatchObject({ bytes: cover });
    await expect(manager.overview(reinstalled)).resolves.toMatchObject({ orphaned: true });
    await manager.closeSession(next.sessionId, connectionId);
    await open(reinstalled, "3");
    await expect(manager.overview(reinstalled)).resolves.toMatchObject({ orphaned: false });
  });

  it("rolls back an in-flight SQLite mutation when its connection is revoked", async () => {
    const { manager } = await fixture();
    const connectionId = "web-sql-revocation";
    const opened = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId, assertAuthorityCurrent: currentAuthority() });
    const database = await manager.databaseOpen(opened.sessionId, connectionId, { path: "revoked.sqlite", create: true });
    await manager.databaseExecute(opened.sessionId, connectionId, database.handleId, "CREATE TABLE values_table(value INTEGER)");
    const mutation = manager.databaseExecute(opened.sessionId, connectionId, database.handleId, `
      WITH RECURSIVE counter(value) AS (
        VALUES(1) UNION ALL SELECT value + 1 FROM counter WHERE value < 1000000
      ) INSERT INTO values_table SELECT value FROM counter
    `);
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    const closing = manager.closeConnection(connectionId);

    await expect(mutation).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await closing;
    const replacement = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId: "web-after-revocation", assertAuthorityCurrent: currentAuthority() });
    const readonly = await manager.databaseOpen(replacement.sessionId, "web-after-revocation", {
      path: "revoked.sqlite",
      readonly: true
    });
    await expect(manager.databaseExecute(replacement.sessionId, "web-after-revocation", readonly.handleId, "SELECT count(*) AS count FROM values_table"))
      .resolves.toMatchObject({ rows: [{ count: 0n }] });
  });

  it("validates future destinations without creating directories or entering another Library root", async () => {
    const { temporaryPath, manager } = await fixture();
    const rootDirectory = join(temporaryPath, "owner");
    const candidate = join(temporaryPath, "prospective", "library");
    await expect(manager.validateLocation({ authority, candidate, assertAuthorityCurrent: currentAuthority() }))
      .resolves.toMatchObject({ libraryRoot: join(candidate, EXTENSION_ID) });
    await expect(lstat(join(temporaryPath, "prospective"))).rejects.toMatchObject({ code: "ENOENT" });
    for (const root of [join(rootDirectory, "data"), join(rootDirectory, "trash")]) {
      const before = await readdir(root);
      await expect(manager.validateLocation({ authority, candidate: join(root, "prospective"), assertAuthorityCurrent: currentAuthority() }))
        .rejects.toMatchObject({ code: "PATH_INVALID" });
      expect(await readdir(root)).toEqual(before);
    }
    const custom = await manager.relocate({ authority, destination: { kind: "custom", candidate: join(temporaryPath, "custom") },
      assertAuthorityCurrent: currentAuthority() });
    const other = { ...authority, extensionId: `extension_${"d".repeat(32)}`, name: "Other Library" };
    const nested = join(custom.location.path, "nested-location");
    await expect(manager.validateLocation({ authority: other, candidate: nested, assertAuthorityCurrent: currentAuthority(other) }))
      .rejects.toMatchObject({ code: "PATH_INVALID" });
    await expect(lstat(nested)).rejects.toMatchObject({ code: "ENOENT" });

    await manager.close();
    const reopened = new ExtensionLibraryManager({ rootDirectory, freeBytes: async () => 64 * 1024 * 1024 * 1024 });
    cleanups.push(() => reopened.close().catch(() => undefined));
    await reopened.initialize();
    await expect(reopened.validateLocation({ authority, candidate, assertAuthorityCurrent: currentAuthority() }))
      .resolves.toMatchObject({ libraryRoot: join(candidate, EXTENSION_ID) });

    const inoLessRoot = join(temporaryPath, "ino-less-owner");
    const inoLessCandidate = join(temporaryPath, "ino-less-drive", "library");
    const beforeRootEntries = await readdir(temporaryPath);
    const inoLessManager = new ExtensionLibraryManager({
      rootDirectory: inoLessRoot,
      freeBytes: async () => 64 * 1024 * 1024 * 1024,
      probeFileStat: async () => ({ ino: 0n })
    });
    cleanups.push(() => inoLessManager.close().catch(() => undefined));
    await inoLessManager.initialize();
    await expect(inoLessManager.validateLocation({
      authority,
      candidate: inoLessCandidate,
      assertAuthorityCurrent: currentAuthority()
    })).rejects.toMatchObject({ code: "PATH_INVALID" });
    expect((await readdir(temporaryPath)).filter((name) => name.startsWith(".joko-library-probe-"))).toEqual([]);
    expect(beforeRootEntries.some((name) => name.startsWith(".joko-library-probe-"))).toBe(false);
  });

  it("relocates with verified copies and 14-day grace, rolls back, detects drift, and explicitly rebinds or unbinds", async () => {
    const { temporaryPath, manager } = await fixture();
    const opened = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId: "web-2", assertAuthorityCurrent: currentAuthority() });
    await manager.write(opened.sessionId, "web-2", { path: "projects/alpha.txt", bytes: Buffer.from("alpha") });
    const database = await manager.databaseOpen(opened.sessionId, "web-2", { path: "projects/state.sqlite", create: true });
    await manager.databaseExecute(opened.sessionId, "web-2", database.handleId, "CREATE TABLE state(value TEXT)");
    await manager.databaseExecute(opened.sessionId, "web-2", database.handleId, "INSERT INTO state VALUES ('kept')");

    const customParent = join(temporaryPath, "custom");
    const moved = await manager.relocate({
      authority,
      destination: { kind: "custom", candidate: customParent },
      assertAuthorityCurrent: currentAuthority()
    });
    expect(moved).toMatchObject({ changed: true, files: 2, location: { kind: "custom", generation: 2n } });
    expect(manager.listGrace(EXTENSION_ID)).toHaveLength(1);
    await expect(manager.read(opened.sessionId, "web-2", { path: "projects/alpha.txt" }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    const customSession = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId: "web-2", assertAuthorityCurrent: currentAuthority() });
    await expect(manager.read(customSession.sessionId, "web-2", { path: "projects/alpha.txt" }))
      .resolves.toMatchObject({ bytes: Buffer.from("alpha") });

    const rolledBack = await manager.rollbackRelocation({
      authority,
      graceId: moved.graceId!,
      assertAuthorityCurrent: currentAuthority()
    });
    expect(rolledBack.location).toMatchObject({ kind: "default", generation: 3n });
    const secondMove = await manager.relocate({
      authority,
      destination: { kind: "custom", candidate: customParent },
      assertAuthorityCurrent: currentAuthority()
    });
    const recoveredParent = join(temporaryPath, "recovered");
    await mkdir(recoveredParent);
    await rename(secondMove.location.path, join(recoveredParent, EXTENSION_ID));
    await expect(manager.overview({ authority, assertAuthorityCurrent: currentAuthority() }))
      .resolves.toMatchObject({ state: "unavailable", reason: "disk_missing" });
    await expect(manager.rebind({ authority, candidate: recoveredParent, assertAuthorityCurrent: currentAuthority() }))
      .resolves.toMatchObject({ location: { kind: "custom", generation: 5n } });
    const unbound = await manager.unbind({ authority, assertAuthorityCurrent: currentAuthority() });
    expect(unbound.detachedPath).toBe(join(recoveredParent, EXTENSION_ID));
    await expect(manager.overview({ authority, assertAuthorityCurrent: currentAuthority() }))
      .resolves.toMatchObject({ state: "ready", usage: { files: 0, bytes: 0 } });
    const reset = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId: "web-2", assertAuthorityCurrent: currentAuthority() });
    expect(reset.bindingGeneration).toBe(7n);
  });

  it("keeps the previous binding live and durable if recording a selected recovery location fails", async () => {
    const { temporaryPath, manager } = await fixture();
    const owner = { authority, connectionId: "original-owner", surfaceId: `extension_surface_${"9".repeat(32)}`,
      surfaceExpiresAt: 8_640_000_000_000_000, assertAuthorityCurrent: currentAuthority() };
    const opened = await manager.openSession(owner);
    await manager.write(opened.sessionId, owner.connectionId, { path: "note.txt", bytes: Buffer.from("Original note") });
    const original = await manager.relocate({ authority, destination: { kind: "custom", candidate: join(temporaryPath, "original") },
      assertAuthorityCurrent: owner.assertAuthorityCurrent });
    const candidate = join(temporaryPath, "recovery");
    await mkdir(candidate);
    await rename(original.location.path, join(candidate, EXTENSION_ID));
    const control = join(temporaryPath, "owner", "library-state.json");
    const previousControl = await readFile(control);
    filesystem.bindingControlTempPrefix = `${control}.`;
    const request = { authority, candidate, assertAuthorityCurrent: owner.assertAuthorityCurrent };

    await expect(manager.rebind(request)).rejects.toThrow("Injected Library binding control staging error");
    expect(await readFile(control)).toEqual(previousControl);
    await expect(manager.overview(owner)).resolves.toMatchObject({ state: "unavailable", reason: "disk_missing" });
    await expect(manager.openSession(owner)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await manager.close();

    const recovered = new ExtensionLibraryManager({ rootDirectory: join(temporaryPath, "owner"), freeBytes: async () => 64 * 1024 * 1024 * 1024 });
    cleanups.push(() => recovered.close());
    await recovered.initialize();
    await expect(recovered.overview(owner)).resolves.toMatchObject({ state: "unavailable", reason: "disk_missing" });
    await expect(recovered.rebind(request)).resolves.toMatchObject({ location: {
      kind: "custom", path: join(candidate, EXTENSION_ID), generation: original.location.generation + 1n
    } });
    const rebound = await recovered.openSession(owner);
    const source = await recovered.read(rebound.sessionId, owner.connectionId, { path: "note.txt" });
    expect(Buffer.from(source.bytes).toString()).toBe("Original note");
  });

  it.each(["same bytes", "different contents", "removed", "linked", "other temporary", "other lock"] as const)(
    "refuses to publish over a changed binding control record during staging (%s)", async mode => {
      const { temporaryPath, manager } = await fixture();
      const owner = { authority, connectionId: "owner", surfaceId: `extension_surface_${"6".repeat(32)}`,
        surfaceExpiresAt: 8_640_000_000_000_000, assertAuthorityCurrent: currentAuthority() };
      await manager.openSession(owner);
      const control = join(temporaryPath, "owner", "library-state.json");
      const original = await readFile(control);
      const replacement = mode === "different contents" ? Buffer.from(original.toString().replace("Canvas", "Studio")) : original;
      let otherTemporary: string | undefined;
      let expectedIno: bigint | undefined;
      filesystem.staging = async path => {
        if (!path.startsWith(control + ".")) return;
        filesystem.staging = undefined;
        if (mode === "other temporary") {
          otherTemporary = path;
          await rename(path, path + ".staged");
          await writeFile(path, "other file");
        } else if (mode === "other lock") {
          await rename(control + ".lock", control + ".retained-lock");
          await writeFile(control + ".lock", "other owner");
        } else if (mode === "removed") {
          await rename(control, control + ".retained");
          return;
        } else if (mode === "linked") {
          await link(control, control + ".linked");
        } else if (mode === "different contents") {
          expect(replacement).not.toEqual(original);
          await writeFile(control, replacement);
        } else {
          await rename(control, control + ".retained");
          await writeFile(control, replacement);
        }
        expectedIno = (await lstat(control, { bigint: true })).ino;
      };
      await expect(manager.unbind(owner)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(filesystem.staging).toBeUndefined();
      if (mode === "removed") {
        await expect(readFile(control)).rejects.toMatchObject({ code: "ENOENT" });
        return;
      }
      expect(await readFile(control)).toEqual(replacement);
      expect((await lstat(control, { bigint: true })).ino).toBe(expectedIno);
      if (mode === "other lock") {
        expect(await readFile(control + ".lock", "utf8")).toBe("other owner");
        await rename(control + ".lock", control + ".other-owner");
      }
      if (otherTemporary) expect(await readFile(otherTemporary, "utf8")).toBe("other file");
    }
  );

  it("retires open handles when the control file goes missing and never repairs over another owner's recovery", async () => {
    const { temporaryPath, manager } = await fixture();
    const owner = { authority, connectionId: "owner", surfaceId: `extension_surface_${"6".repeat(32)}`,
      surfaceExpiresAt: 8_640_000_000_000_000, assertAuthorityCurrent: currentAuthority() };
    const session = await manager.openSession(owner);
    const control = join(temporaryPath, "owner", "library-state.json");
    await rename(control, control + ".held");
    await expect(manager.write(session.sessionId, owner.connectionId, { path: "stale.txt", bytes: Buffer.from("stale") }))
      .rejects.toMatchObject({ code: "CORRUPT" });
    await expect(manager.read(session.sessionId, owner.connectionId, { path: "stale.txt" })).rejects.toMatchObject({ code: "CORRUPT" });
    await expect(manager.overview(owner)).resolves.toMatchObject({ state: "unavailable", reason: "state_corrupt" });
    await rename(control + ".held", control);
    const restored = await readFile(control);
    await expect(manager.repairState()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await readFile(control)).toEqual(restored);
  });

  it("rechecks the binding after a suspended authority callback before writing through a live session", async () => {
    const { temporaryPath, manager } = await fixture();
    const control = join(temporaryPath, "owner", "library-state.json");
    let replace = false;
    const owner = { authority, connectionId: "owner", surfaceId: `extension_surface_${"6".repeat(32)}`,
      surfaceExpiresAt: 8_640_000_000_000_000, assertAuthorityCurrent: async () => {
        if (!replace) return;
        replace = false;
        await rename(control, control + ".held");
        await writeFile(control, await readFile(control + ".held"));
      } };
    const session = await manager.openSession(owner);
    replace = true;
    await expect(manager.write(session.sessionId, owner.connectionId, { path: "late.txt", bytes: Buffer.from("late") }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
    const reopened = await manager.openSession(owner);
    await expect(manager.read(reopened.sessionId, owner.connectionId, { path: "late.txt" }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("rejects a replaced owner directory even when it contains a copy of the binding file", async () => {
    const { temporaryPath, manager } = await fixture();
    const owner = { authority, connectionId: "owner", surfaceId: `extension_surface_${"6".repeat(32)}`,
      surfaceExpiresAt: 8_640_000_000_000_000, assertAuthorityCurrent: currentAuthority() };
    const session = await manager.openSession(owner);
    const root = join(temporaryPath, "owner");
    const control = join(root, "library-state.json");
    const bytes = await readFile(control);
    await rename(root, root + "-held");
    try {
      await mkdir(root);
      await writeFile(control, bytes);
      await expect(manager.unbind(owner)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await readFile(control)).toEqual(bytes);
    } finally {
      await rename(root, root + "-other");
      await rename(root + "-held", root);
    }
    await expect(manager.openSession(owner)).resolves.toMatchObject({ bindingGeneration: session.bindingGeneration });
  });

  it("keeps the original binding usable after an unbind receipt fails to publish", async () => {
    const { temporaryPath, manager } = await fixture();
    const owner = { authority, connectionId: "original-owner", surfaceId: `extension_surface_${"9".repeat(32)}`,
      surfaceExpiresAt: 8_640_000_000_000_000, assertAuthorityCurrent: currentAuthority() };
    const opened = await manager.openSession(owner);
    await manager.write(opened.sessionId, owner.connectionId, { path: "note.txt", bytes: Buffer.from("Original note") });
    const control = join(temporaryPath, "owner", "library-state.json");
    const previousControl = await readFile(control);
    filesystem.bindingControlTempPrefix = `${control}.`;
    await expect(manager.unbind(owner)).rejects.toThrow("Injected Library binding control staging error");
    expect(await readFile(control)).toEqual(previousControl);
    const reopened = await manager.openSession(owner);
    expect(reopened.bindingGeneration).toBe(opened.bindingGeneration);
    await expect(manager.read(reopened.sessionId, owner.connectionId, { path: "note.txt" }))
      .resolves.toMatchObject({ bytes: Buffer.from("Original note") });
  });

  it.each([false, true])("recovers a rollback interrupted after the active root moved (occupied destination=%s)", async occupied => {
    const { temporaryPath, manager } = await fixture();
    const ownerRoot = join(temporaryPath, "owner");
    const control = join(ownerRoot, "library-state.json");
    const first = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId: "web-rollback-crash", assertAuthorityCurrent: currentAuthority() });
    await manager.write(first.sessionId, "web-rollback-crash", { path: "before.txt", bytes: Buffer.from("before") });
    const moved = await manager.relocate({
      authority,
      destination: { kind: "custom", candidate: join(temporaryPath, "rollback-custom") },
      assertAuthorityCurrent: currentAuthority()
    });
    const currentSession = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000,
      authority,
      connectionId: "web-rollback-crash",
      assertAuthorityCurrent: currentAuthority()
    });
    await manager.write(currentSession.sessionId, "web-rollback-crash", { path: "after.txt", bytes: Buffer.from("after") });
    const currentOverview = await manager.overview({ authority, assertAuthorityCurrent: currentAuthority() });
    const destination = join(ownerRoot, "data", EXTENSION_ID);
    if (occupied) {
      await mkdir(destination);
      await writeFile(join(destination, "unrelated.txt"), "occupied");
      const before = await readFile(control);
      await expect(manager.rollbackRelocation({ authority, graceId: moved.graceId!, assertAuthorityCurrent: currentAuthority() }))
        .rejects.toMatchObject({ code: "ALREADY_EXISTS" });
      await expect(readFile(control)).resolves.toEqual(before);
      await expect(manager.read(currentSession.sessionId, "web-rollback-crash", { path: "after.txt" }))
        .resolves.toMatchObject({ bytes: Buffer.from("after") });
    }
    await manager.close();

    const state = JSON.parse(await readFile(control, "utf8")) as {
      revision: string;
      bindings: Array<Record<string, unknown>>;
      grace: Array<Record<string, unknown>>;
      rollbacks: Array<Record<string, unknown>>;
    };
    const current = state.bindings.find((entry) => entry["extensionId"] === EXTENSION_ID)!;
    const selectedGrace = state.grace.find((entry) => entry["graceId"] === moved.graceId)!;
    const startedAt = Date.now();
    const rollbackId = `library_rollback_${"a".repeat(32)}`;
    const nextGraceId = `library_grace_${"b".repeat(32)}`;
    const currentRoot = current["root"] as string;
    const nextGraceRoot = `${currentRoot}.joko-grace-${startedAt}-${nextGraceId.slice(-32)}`;
    state.revision = (BigInt(state.revision) + 1n).toString(10);
    state.rollbacks = [{
      rollbackId,
      extensionId: EXTENSION_ID,
      name: authority.name,
      current,
      selectedGrace,
      nextGraceId,
      nextGraceRoot,
      bindingGeneration: (BigInt(current["generation"] as string) + 1n).toString(10),
      startedAt,
      files: currentOverview.usage.files,
      bytes: currentOverview.usage.bytes
    }];
    await writeFile(control, JSON.stringify(state));
    await rename(currentRoot, nextGraceRoot);

    const recovered = new ExtensionLibraryManager({
      rootDirectory: ownerRoot,
      freeBytes: async () => 64 * 1024 * 1024 * 1024
    });
    await recovered.initialize();
    cleanups.push(() => recovered.close().catch(() => undefined));
    await expect(recovered.overview({ authority, assertAuthorityCurrent: currentAuthority() })).resolves.toMatchObject({
      state: "ready",
      location: { kind: occupied ? "custom" : "default", generation: BigInt(current["generation"] as string) + (occupied ? 0n : 1n) }
    });
    const restored = await recovered.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000,
      authority,
      connectionId: "web-rollback-crash",
      assertAuthorityCurrent: currentAuthority()
    });
    await expect(recovered.read(restored.sessionId, "web-rollback-crash", { path: "before.txt" }))
      .resolves.toMatchObject({ bytes: Buffer.from("before") });
    const recoveredState = JSON.parse(await readFile(control, "utf8")) as {
      rollbacks: unknown[];
      grace: Array<{ graceId: string; root: string }>;
    };
    expect(recoveredState.rollbacks).toEqual([]);
    if (occupied) {
      await expect(recovered.read(restored.sessionId, "web-rollback-crash", { path: "after.txt" }))
        .resolves.toMatchObject({ bytes: Buffer.from("after") });
      await expect(readFile(join(destination, "unrelated.txt"), "utf8")).resolves.toBe("occupied");
      await expect(lstat(nextGraceRoot)).rejects.toMatchObject({ code: "ENOENT" });
      expect(recoveredState.grace).toContainEqual(selectedGrace);
      return;
    }
    await expect(recovered.read(restored.sessionId, "web-rollback-crash", { path: "after.txt" }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    const retainedCurrent = recoveredState.grace.find((entry) => entry.graceId === nextGraceId)!;
    await expect(readFile(join(retainedCurrent.root, "after.txt"), "utf8")).resolves.toBe("after");
  });

  it("releases an empty default migration stage created before ownership was recorded", async () => {
    const recorded: { crash?: { readonly stage: string; readonly control: string; readonly bytes: Buffer } } = {};
    const { temporaryPath, manager } = await fixture({
      copyLibrary: async (input) => {
        const parent = dirname(input.targetRoot);
        if (parent !== join(dirname(parent), "data")) return copyExtensionLibrary(input);
        await mkdir(input.targetRoot);
        const control = join(dirname(parent), "library-state.json");
        recorded.crash = { stage: input.targetRoot, control, bytes: await readFile(control) };
        throw new Error("Interrupted after creating migration stage");
      }
    });
    const owner = { authority, assertAuthorityCurrent: currentAuthority(), connectionId: "migration-crash",
      surfaceId: `extension_surface_${"1".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000 };
    const session = await manager.openSession(owner);
    await manager.write(session.sessionId, owner.connectionId, { path: "note.txt", bytes: Buffer.from("kept") });
    const moved = await manager.relocate({ ...owner, destination: { kind: "custom", candidate: join(temporaryPath, "custom") } });
    await expect(manager.relocate({ ...owner, destination: { kind: "default" } })).rejects.toThrow("Interrupted after creating migration stage");
    await manager.close();
    const crash = recorded.crash!;
    await mkdir(crash.stage, { recursive: true });
    await writeFile(crash.control, crash.bytes);

    const recovered = new ExtensionLibraryManager({ rootDirectory: join(temporaryPath, "owner"), freeBytes: async () => undefined });
    cleanups.push(() => recovered.close());
    await recovered.initialize();
    await expect(lstat(crash.stage)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(recovered.overview(owner)).resolves.toMatchObject({ state: "ready", location: { path: moved.location.path } });
    const reopened = await recovered.openSession(owner);
    await expect(recovered.read(reopened.sessionId, owner.connectionId, { path: "note.txt" }))
      .resolves.toMatchObject({ bytes: Buffer.from("kept") });
  });

  it("keeps the old generation readable and rejects every write while a relocation copy is in progress", async () => {
    const copying = deferred();
    const release = deferred();
    const { temporaryPath, manager } = await fixture({
      copyLibrary: async (input) => {
        copying.resolve();
        await release.promise;
        return copyExtensionLibrary(input);
      }
    });
    const session = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId: "web-relocating", assertAuthorityCurrent: currentAuthority() });
    await manager.write(session.sessionId, "web-relocating", { path: "stable.txt", bytes: Buffer.from("stable") });
    const otherOwner = { authority, connectionId: "other-owner", surfaceId: `extension_surface_${"5".repeat(32)}`,
      surfaceExpiresAt: 8_640_000_000_000_000, assertAuthorityCurrent: currentAuthority() };
    const loadAnother = async () => {
      const other = new ExtensionLibraryManager({ rootDirectory: join(temporaryPath, "owner") });
      cleanups.push(() => other.close().catch(() => undefined));
      await other.initialize();
      return other;
    };
    const concurrent = await loadAnother();
    const peer = await concurrent.openSession(otherOwner);
    const relocation = manager.relocate({
      authority,
      destination: { kind: "custom", candidate: join(temporaryPath, "custom") },
      assertAuthorityCurrent: currentAuthority()
    });
    await copying.promise;
    try {
      await expect(manager.overview({ authority, assertAuthorityCurrent: currentAuthority() })).resolves.toMatchObject({
        state: "read_only",
        reason: "operation_in_progress",
        location: { generation: 1n },
        operation: { phase: "copying" }
      });
      await expect(manager.read(session.sessionId, "web-relocating", { path: "stable.txt" }))
        .resolves.toMatchObject({ bytes: Buffer.from("stable") });
      await expect(manager.write(session.sessionId, "web-relocating", { path: "blocked.txt", bytes: Buffer.from("blocked") }))
        .rejects.toMatchObject({ code: "READ_ONLY" });
      await expect(concurrent.read(peer.sessionId, otherOwner.connectionId, { path: "stable.txt" }))
        .resolves.toMatchObject({ bytes: Buffer.from("stable") });
      await expect(concurrent.write(peer.sessionId, otherOwner.connectionId, { path: "peer.txt", bytes: Buffer.from("blocked") }))
        .rejects.toMatchObject({ code: "READ_ONLY" });
      const late = await loadAnother();
      await expect(late.overview(otherOwner)).resolves.toMatchObject({ state: "read_only", operation: { phase: "copying" } });
    } finally {
      release.resolve();
    }
    await expect(relocation).resolves.toMatchObject({ changed: true, location: { kind: "custom", generation: 2n } });
    await expect(concurrent.read(peer.sessionId, otherOwner.connectionId, { path: "stable.txt" }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(manager.read(session.sessionId, "web-relocating", { path: "stable.txt" }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("removes an uncommitted relocation copy and restores writes after verification fails", async () => {
    const { temporaryPath, manager } = await fixture({
      copyLibrary: async (input) => {
        await copyExtensionLibrary(input);
        throw new Error("verification interrupted");
      }
    });
    const session = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId: "web-relocation-failure", assertAuthorityCurrent: currentAuthority() });
    await manager.write(session.sessionId, "web-relocation-failure", { path: "kept.txt", bytes: Buffer.from("kept") });
    await expect(manager.relocate({
      authority,
      destination: { kind: "custom", candidate: join(temporaryPath, "failed-target") },
      assertAuthorityCurrent: currentAuthority()
    })).rejects.toThrow("verification interrupted");
    const overview = await manager.overview({ authority, assertAuthorityCurrent: currentAuthority() });
    expect(overview).toMatchObject({
      state: "ready",
      location: { kind: "default", generation: 1n }
    });
    expect(overview.operation).toBeUndefined();
    await expect(manager.write(session.sessionId, "web-relocation-failure", { path: "after.txt", bytes: Buffer.from("after") }))
      .resolves.toMatchObject({ path: "after.txt" });
  });

  it("does not remove the occupant of a staging name that the copy failed to create", async () => {
    let occupied!: string;
    const { temporaryPath, manager } = await fixture({ copyLibrary: async input => {
      occupied = input.targetRoot;
      await mkdir(occupied);
      await writeFile(join(occupied, "other.txt"), "another directory's file");
      return copyExtensionLibrary(input);
    } });
    const owner = { authority, assertAuthorityCurrent: currentAuthority() };
    const session = await manager.openSession({ ...owner, connectionId: "relocation-owner",
      surfaceId: `extension_surface_${"1".repeat(32)}`, surfaceExpiresAt: Date.now() + 60_000 });
    await manager.write(session.sessionId, "relocation-owner", { path: "original.txt", bytes: Buffer.from("original") });
    await expect(manager.relocate({ ...owner, destination: { kind: "custom", candidate: join(temporaryPath, "destination") } }))
      .rejects.toMatchObject({ code: "EEXIST" });
    await expect(readFile(join(occupied, "other.txt"), "utf8")).resolves.toBe("another directory's file");
    await expect(manager.overview(owner)).resolves.toMatchObject({ state: "ready", location: { generation: 1n } });
    await expect(manager.write(session.sessionId, "relocation-owner", { path: "retry.txt", bytes: Buffer.from("retry") }))
      .resolves.toMatchObject({ path: "retry.txt" });
  });

  it.each(["unchanged", "source", "staging", "published"])(
    "recovers a switching migration only with the original %s directory", async (replaced) => {
      let staging!: string;
      const { temporaryPath, manager } = await fixture({ renameDirectory: async (from, to) => {
        if (!from.includes(".joko-library-migrate-")) return rename(from, to);
        staging = from;
        if (replaced === "published") await rename(from, to);
        throw new Error("switching interrupted");
      } });
      const owner = { authority, assertAuthorityCurrent: currentAuthority() };
      const session = await manager.openSession({ ...owner, connectionId: "relocation-owner",
        surfaceId: `extension_surface_${"1".repeat(32)}`, surfaceExpiresAt: Date.now() + 60_000 });
      await manager.write(session.sessionId, "relocation-owner", { path: "note.txt", bytes: Buffer.from("original") });
      const source = (await manager.overview(owner)).location!.path;
      const candidate = join(temporaryPath, "destination");
      const target = join(candidate, EXTENSION_ID);
      await expect(manager.relocate({ ...owner, destination: { kind: "custom", candidate } })).rejects.toThrow("switching interrupted");
      await manager.close();

      const displaced = join(temporaryPath, "displaced");
      const replacedPath = replaced === "source" ? source : replaced === "staging" ? staging : target;
      if (replaced !== "unchanged") {
        await rename(replacedPath, displaced);
        const replacement = new ExtensionLibraryVault({ root: replacedPath, extensionId: EXTENSION_ID, freeBytes: async () => undefined });
        expect((await replacement.open()).state).toBe("ready");
        await replacement.write({ path: "note.txt", bytes: Buffer.from("different") });
      }
      const recovered = new ExtensionLibraryManager({ rootDirectory: join(temporaryPath, "owner"), freeBytes: async () => undefined });
      cleanups.push(() => recovered.close().catch(() => undefined));
      await recovered.initialize();
      if (replaced === "unchanged") {
        await expect(recovered.overview(owner)).resolves.toMatchObject({ state: "ready", location: { path: target, generation: 2n } });
        await expect(readFile(join(target, "note.txt"), "utf8")).resolves.toBe("original");
        const [grace] = recovered.listGrace(EXTENSION_ID);
        expect(grace).toBeDefined();
        const savedGrace = (await readdir(join(temporaryPath, "owner", "data"))).find(name => name.endsWith(grace!.graceId.slice(-32)));
        expect(savedGrace).toBeDefined();
        await expect(readFile(join(temporaryPath, "owner", "data", savedGrace!, "note.txt"), "utf8")).resolves.toBe("original");
        return;
      }
      await expect(recovered.overview(owner)).resolves.toMatchObject({ state: "unavailable", reason: "state_corrupt" });
      await expect(readFile(join(replacedPath, "note.txt"), "utf8")).resolves.toBe("different");
      await expect(readFile(join(displaced, "note.txt"), "utf8")).resolves.toBe("original");
      if (replaced !== "published") await expect(readFile(join(target, "note.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    });

  it("waits for an out-of-lock relocation before completing a graceful shutdown", async () => {
    const copying = deferred();
    const release = deferred();
    const { temporaryPath, manager } = await fixture({
      copyLibrary: async (input) => {
        copying.resolve();
        await release.promise;
        return copyExtensionLibrary(input);
      }
    });
    const session = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId: "web-close", assertAuthorityCurrent: currentAuthority() });
    await manager.write(session.sessionId, "web-close", { path: "stable.txt", bytes: Buffer.from("stable") });
    const relocation = manager.relocate({
      authority,
      destination: { kind: "custom", candidate: join(temporaryPath, "close-target") },
      assertAuthorityCurrent: currentAuthority()
    });
    await copying.promise;
    let closed = false;
    const closing = manager.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    release.resolve();
    await expect(relocation).resolves.toMatchObject({ changed: true, location: { kind: "custom" } });
    await closing;
    expect(closed).toBe(true);
    await expect(manager.overview({ authority, assertAuthorityCurrent: currentAuthority() }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("returns an uncommitted restore to the original trash entry when its caller disconnects during the move", async () => {
    const connection = new AbortController();
    const { manager } = await fixture({ renameDirectory: async (from, to) => {
      await rename(from, to);
      if (to.includes(".joko-library-restore-")) connection.abort(new Error("Original caller disconnected"));
    } });
    const owner = { authority, connectionId: "original-owner", surfaceId: `extension_surface_${"9".repeat(32)}`,
      surfaceExpiresAt: 8_640_000_000_000_000, assertAuthorityCurrent: currentAuthority() };
    const opened = await manager.openSession(owner);
    await manager.write(opened.sessionId, owner.connectionId, { path: "note.txt", bytes: Buffer.from("Original note") });
    const trashed = await manager.trashLibrary({ ...owner, confirmation: authority.name });
    const request = { trashId: trashed.trashId, confirmation: authority.name };
    await expect(manager.restoreTrash({ ...request, assertCurrent: () => connection.signal.throwIfAborted() }))
      .rejects.toThrow("Original caller disconnected");
    expect(manager.listTrash()).toEqual([trashed]);
    await manager.restoreTrash({ ...request, assertCurrent: () => {} });
    const restored = await manager.openSession(owner);
    await expect(manager.read(restored.sessionId, owner.connectionId, { path: "note.txt" }))
      .resolves.toMatchObject({ bytes: Buffer.from("Original note") });
  });

  it("keeps uninstall separate from 30-day recoverable deletion and verifies cross-volume copies before source removal", async () => {
    let now = 1_800_000_000_000;
    const crossVolumeRename = async () => {
      throw Object.assign(new Error("cross volume"), { code: "EXDEV" });
    };
    const { manager } = await fixture({ now: () => now, renameDirectory: crossVolumeRename });
    const opened = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId: "web-3", assertAuthorityCurrent: currentAuthority() });
    await manager.write(opened.sessionId, "web-3", { path: "work/product.txt", bytes: Buffer.from("persistent") });
    await manager.revokeExtension(EXTENSION_ID, authority.name);
    await expect(manager.overview({ authority, assertAuthorityCurrent: currentAuthority() }))
      .resolves.toMatchObject({ orphaned: true, usage: { files: 1, bytes: 10 } });
    await expect(manager.trashLibrary({ authority, confirmation: "wrong", assertAuthorityCurrent: currentAuthority() }))
      .rejects.toMatchObject({ code: "CONFLICT" });
    const trashed = await manager.trashLibrary({ authority, confirmation: authority.name, assertAuthorityCurrent: currentAuthority() });
    expect(trashed).toMatchObject({ extensionId: EXTENSION_ID, files: 1, bytes: 10, deletedAt: now });
    expect(manager.listTrash(EXTENSION_ID)).toEqual([trashed]);
    await manager.restoreTrash({ trashId: trashed.trashId, confirmation: authority.name, assertCurrent: () => {} });
    const restored = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId: "web-3", assertAuthorityCurrent: currentAuthority() });
    expect(restored.bindingGeneration).toBe(2n);
    await expect(manager.read(restored.sessionId, "web-3", { path: "work/product.txt" }))
      .resolves.toMatchObject({ bytes: Buffer.from("persistent") });

    const trashedAgain = await manager.trashLibrary({ authority, confirmation: authority.name, assertAuthorityCurrent: currentAuthority() });
    now += 31 * 24 * 60 * 60_000;
    await expect(manager.purgeExpired()).resolves.toMatchObject({ trash: 1 });
    expect(manager.listTrash()).not.toContainEqual(trashedAgain);
    const recreated = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId: "web-3", assertAuthorityCurrent: currentAuthority() });
    expect(recreated.bindingGeneration).toBe(3n);
  });

  it.each(["copying across volumes", "moved on the same volume"])(
    "preserves a replacement at the recorded staging name when recovery was %s", async (interruption) => {
      const { temporaryPath, manager } = await fixture();
      const owner = { authority, assertAuthorityCurrent: currentAuthority() };
      const session = await manager.openSession({ ...owner, connectionId: "trash-owner",
        surfaceId: `extension_surface_${"1".repeat(32)}`, surfaceExpiresAt: Date.now() + 60_000 });
      await manager.write(session.sessionId, "trash-owner", { path: "note.txt", bytes: Buffer.from("original") });
      const trashed = await manager.trashLibrary({ ...owner, confirmation: authority.name });
      await manager.close();

      const ownerRoot = join(temporaryPath, "owner");
      const state = JSON.parse(await readFile(join(ownerRoot, "library-state.json"), "utf8")) as {
        trash: Array<{ root: string; source: { generation: string } }>;
      };
      const record = state.trash[0]!;
      const destination = join(temporaryPath, "destination");
      await mkdir(destination);
      const targetRoot = join(destination, EXTENSION_ID);
      const stagingRoot = join(destination, `.joko-library-restore-${EXTENSION_ID}-${trashed.trashId.slice(-32)}`);
      const isCopy = interruption === "copying across volumes";
      let copy: { identity: Awaited<ReturnType<typeof copyExtensionLibrary>>["identity"]; verified: boolean } | undefined;
      if (isCopy) {
        const source = new ExtensionLibraryVault({ root: record.root, extensionId: EXTENSION_ID, freeBytes: async () => undefined });
        await source.open({ create: false });
        const staged = await copyExtensionLibrary({ source, targetRoot: stagingRoot, extensionId: EXTENSION_ID, freeBytes: async () => undefined });
        copy = { identity: staged.identity, verified: false };
      } else {
        await rename(record.root, stagingRoot);
      }
      const displaced = join(temporaryPath, "displaced");
      await rename(stagingRoot, displaced);
      const replacement = new ExtensionLibraryVault({ root: stagingRoot, extensionId: EXTENSION_ID, freeBytes: async () => undefined });
      await replacement.open();
      await replacement.write({ path: "note.txt", bytes: Buffer.from("different") });
      await writeFile(join(ownerRoot, "trash", trashed.trashId, "trash.json"), JSON.stringify({
        format: 1, phase: "restoring", record, destinationKind: "custom", targetRoot, stagingRoot,
        bindingGeneration: (BigInt(record.source.generation) + 1n).toString(10), updatedAt: Date.now(), copy
      }));

      const recovered = new ExtensionLibraryManager({ rootDirectory: ownerRoot, freeBytes: async () => undefined });
      cleanups.push(() => recovered.close().catch(() => undefined));
      await recovered.initialize();
      if (isCopy) {
        expect(recovered.listTrash(EXTENSION_ID)).toEqual([trashed]);
        await expect(readFile(join(record.root, "note.txt"), "utf8")).resolves.toBe("original");
      } else {
        await expect(recovered.overview(owner)).resolves.toMatchObject({ state: "unavailable", reason: "state_corrupt" });
      }
      await expect(readFile(join(targetRoot, "note.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(join(stagingRoot, "note.txt"), "utf8")).resolves.toBe("different");
      await expect(readFile(join(displaced, "note.txt"), "utf8")).resolves.toBe("original");
    });

  it("recovers restore and purge crashes without losing the only verified Library copy", async () => {
    const { temporaryPath, manager } = await fixture();
    const ownerRoot = join(temporaryPath, "owner");
    const control = join(ownerRoot, "library-state.json");
    const opened = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId: "web-crash", assertAuthorityCurrent: currentAuthority() });
    await manager.write(opened.sessionId, "web-crash", { path: "kept.txt", bytes: Buffer.from("kept") });
    const trashed = await manager.trashLibrary({ authority, confirmation: authority.name, assertAuthorityCurrent: currentAuthority() });
    await manager.close();

    const restoreState = JSON.parse(await readFile(control, "utf8")) as {
      trash: Array<{
        trashId: string;
        root: string;
        source: { generation: string };
        [key: string]: unknown;
      }>;
    };
    const restoreRecord = restoreState.trash[0]!;
    const restoreParent = join(temporaryPath, "restored-after-crash");
    await mkdir(restoreParent);
    const targetRoot = join(restoreParent, EXTENSION_ID);
    const stagingRoot = join(restoreParent, `.joko-library-restore-${EXTENSION_ID}-${trashed.trashId.slice(-32)}`);
    await rename(restoreRecord.root, stagingRoot);
    await writeFile(join(ownerRoot, "trash", trashed.trashId, "trash.json"), JSON.stringify({
      format: 1,
      phase: "restoring",
      record: restoreRecord,
      destinationKind: "custom",
      targetRoot,
      stagingRoot,
      bindingGeneration: (BigInt(restoreRecord.source.generation) + 1n).toString(10),
      updatedAt: 1_800_000_000_000
    }));

    const restored = new ExtensionLibraryManager({
      rootDirectory: ownerRoot,
      freeBytes: async () => 64 * 1024 * 1024 * 1024
    });
    await restored.initialize();
    cleanups.push(() => restored.close().catch(() => undefined));
    expect(restored.listTrash()).toEqual([]);
    await expect(restored.overview({ authority, assertAuthorityCurrent: currentAuthority() }))
      .resolves.toMatchObject({ state: "ready", location: { kind: "custom", path: targetRoot } });
    const restoredSession = await restored.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000,
      authority,
      connectionId: "web-crash",
      assertAuthorityCurrent: currentAuthority()
    });
    await expect(restored.read(restoredSession.sessionId, "web-crash", { path: "kept.txt" }))
      .resolves.toMatchObject({ bytes: Buffer.from("kept") });

    const purged = await restored.trashLibrary({ authority, confirmation: authority.name, assertAuthorityCurrent: currentAuthority() });
    await restored.close();
    const purgeState = JSON.parse(await readFile(control, "utf8")) as {
      trash: Array<{ trashId: string; root: string; [key: string]: unknown }>;
    };
    const purgeRecord = purgeState.trash.find((record) => record.trashId === purged.trashId)!;
    await rm(purgeRecord.root, { recursive: true, force: false });
    await writeFile(join(ownerRoot, "trash", purged.trashId, "trash.json"), JSON.stringify({
      format: 1,
      phase: "purging",
      record: purgeRecord
    }));

    const afterPurgeCrash = new ExtensionLibraryManager({
      rootDirectory: ownerRoot,
      freeBytes: async () => 64 * 1024 * 1024 * 1024
    });
    await afterPurgeCrash.initialize();
    cleanups.push(() => afterPurgeCrash.close().catch(() => undefined));
    expect(afterPurgeCrash.listTrash()).toEqual([]);
  });

  it("recovers a default trash restore interrupted before recording the stage identity", async () => {
    const { temporaryPath, manager } = await fixture();
    const owner = { authority, assertAuthorityCurrent: currentAuthority(), connectionId: "restore-crash",
      surfaceId: `extension_surface_${"1".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000 };
    const opened = await manager.openSession(owner);
    await manager.write(opened.sessionId, owner.connectionId, { path: "kept.txt", bytes: Buffer.from("kept") });
    const trashed = await manager.trashLibrary({ ...owner, confirmation: authority.name });
    await manager.close();
    const rootDirectory = join(temporaryPath, "owner");
    const manifest = join(rootDirectory, "trash", trashed.trashId, "trash.json");
    const { record } = JSON.parse(await readFile(manifest, "utf8")) as { record: { source: { generation: string } } };
    const targetRoot = join(rootDirectory, "data", EXTENSION_ID);
    const stagingRoot = join(dirname(targetRoot), `.joko-library-restore-${EXTENSION_ID}-${trashed.trashId.slice(-32)}`);
    await mkdir(stagingRoot);
    await writeFile(manifest, JSON.stringify({
      format: 1, phase: "restoring", record, destinationKind: "default", targetRoot, stagingRoot,
      bindingGeneration: (BigInt(record.source.generation) + 1n).toString(10), updatedAt: 1_800_000_000_000
    }));

    const recovered = new ExtensionLibraryManager({ rootDirectory, freeBytes: async () => undefined });
    cleanups.push(() => recovered.close());
    await recovered.initialize();
    await expect(lstat(stagingRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(recovered.listTrash()).toEqual([trashed]);
    await expect(recovered.restoreTrash({ trashId: trashed.trashId, confirmation: authority.name, assertCurrent: () => {} }))
      .resolves.toMatchObject({ location: { kind: "default", path: targetRoot } });
    const reopened = await recovered.openSession(owner);
    await expect(recovered.read(reopened.sessionId, owner.connectionId, { path: "kept.txt" }))
      .resolves.toMatchObject({ bytes: Buffer.from("kept") });
  });

  it("finishes an interrupted grace-expiry purge without touching the active Library", async () => {
    const { temporaryPath, manager } = await fixture();
    const ownerRoot = join(temporaryPath, "owner");
    const control = join(ownerRoot, "library-state.json");
    const opened = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId: "web-grace-crash", assertAuthorityCurrent: currentAuthority() });
    await manager.write(opened.sessionId, "web-grace-crash", { path: "active.txt", bytes: Buffer.from("active") });
    const moved = await manager.relocate({
      authority,
      destination: { kind: "custom", candidate: join(temporaryPath, "custom") },
      assertAuthorityCurrent: currentAuthority()
    });
    await manager.close();

    const state = JSON.parse(await readFile(control, "utf8")) as {
      grace: Array<{ graceId: string; root: string; phase: "ready" | "purging"; [key: string]: unknown }>;
    };
    const grace = state.grace.find((entry) => entry.graceId === moved.graceId)!;
    grace.phase = "purging";
    await writeFile(control, JSON.stringify(state));
    await rm(grace.root, { recursive: true, force: false });

    const recovered = new ExtensionLibraryManager({
      rootDirectory: ownerRoot,
      freeBytes: async () => 64 * 1024 * 1024 * 1024
    });
    await recovered.initialize();
    cleanups.push(() => recovered.close().catch(() => undefined));
    expect(recovered.listGrace()).toEqual([]);
    await expect(recovered.overview({ authority, assertAuthorityCurrent: currentAuthority() }))
      .resolves.toMatchObject({ state: "ready", location: { kind: "custom", path: moved.location.path } });
    const session = await recovered.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId: "web-grace-crash", assertAuthorityCurrent: currentAuthority() });
    await expect(recovered.read(session.sessionId, "web-grace-crash", { path: "active.txt" }))
      .resolves.toMatchObject({ bytes: Buffer.from("active") });
  });

  it("fails closed on control corruption and explicitly recovers prior state plus untracked default data", async () => {
    const { temporaryPath, manager } = await fixture();
    const opened = await manager.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId: "web-4", assertAuthorityCurrent: currentAuthority() });
    await manager.write(opened.sessionId, "web-4", { path: "safe.txt", bytes: Buffer.from("safe") });
    await manager.close();
    const control = join(temporaryPath, "owner", "library-state.json");
    await writeFile(control, "corrupt");

    const recovered = new ExtensionLibraryManager({
      rootDirectory: join(temporaryPath, "owner"),
      freeBytes: async () => 64 * 1024 * 1024 * 1024
    });
    await recovered.initialize();
    cleanups.push(() => recovered.close().catch(() => undefined));
    await expect(recovered.overview({ authority, assertAuthorityCurrent: currentAuthority() }))
      .resolves.toMatchObject({ state: "unavailable", reason: "state_corrupt" });
    await expect(recovered.repairState()).resolves.toMatchObject({ recoveredFromPrevious: true, bindings: 1 });
    const session = await recovered.openSession({ surfaceId: `extension_surface_${"0".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000, authority, connectionId: "web-4", assertAuthorityCurrent: currentAuthority() });
    await expect(recovered.read(session.sessionId, "web-4", { path: "safe.txt" }))
      .resolves.toMatchObject({ bytes: Buffer.from("safe") });
    expect(JSON.parse(await readFile(control, "utf8"))).toMatchObject({ format: 1, bindings: [{ extensionId: EXTENSION_ID }] });
    const preserved = (await readdir(join(temporaryPath, "owner")))
      .find((name) => name.startsWith("library-state.corrupt."));
    expect(preserved).toEqual(expect.any(String));
    await expect(readFile(join(temporaryPath, "owner", preserved!), "utf8")).resolves.toBe("corrupt");
  });

  it("recovers a verified default grace copy after both control records are lost", async () => {
    const { temporaryPath, manager } = await fixture();
    const owner = { authority, assertAuthorityCurrent: currentAuthority(), connectionId: "repair-grace",
      surfaceId: `extension_surface_${"1".repeat(32)}`, surfaceExpiresAt: 8_640_000_000_000_000 };
    const original = await manager.openSession(owner);
    await manager.write(original.sessionId, owner.connectionId, { path: "kept.txt", bytes: Buffer.from("kept") });
    const candidate = join(temporaryPath, "custom");
    const moved = await manager.relocate({ ...owner, destination: { kind: "custom", candidate } });
    const current = await manager.openSession(owner);
    await manager.write(current.sessionId, owner.connectionId, { path: "later.txt", bytes: Buffer.from("later") });
    await manager.close();
    const rootDirectory = join(temporaryPath, "owner");
    await writeFile(join(rootDirectory, "library-state.json"), "corrupt");
    await writeFile(join(rootDirectory, "library-state.previous.json"), "corrupt");

    const recovered = new ExtensionLibraryManager({ rootDirectory, freeBytes: async () => undefined });
    cleanups.push(() => recovered.close());
    await recovered.initialize();
    await expect(recovered.repairState()).resolves.toMatchObject({ recoveredFromPrevious: false });
    expect(recovered.listGrace(EXTENSION_ID)).toMatchObject([{ graceId: moved.graceId, files: 1 }]);
    await expect(recovered.rebind({ ...owner, candidate })).resolves.toMatchObject({ location: { path: moved.location.path } });
    await expect(recovered.rollbackRelocation({ ...owner, graceId: moved.graceId! }))
      .resolves.toMatchObject({ location: { kind: "default" } });
    const reopened = await recovered.openSession(owner);
    await expect(recovered.read(reopened.sessionId, owner.connectionId, { path: "kept.txt" }))
      .resolves.toMatchObject({ bytes: Buffer.from("kept") });
  });

  it("serializes two independent managers sharing one root via cross-process lock and reloads disk state before mutating", async () => {
    const { temporaryPath, manager: managerA } = await fixture();
    const ownerRoot = join(temporaryPath, "owner");
    const managerB = new ExtensionLibraryManager({
      rootDirectory: ownerRoot,
      freeBytes: async () => 64 * 1024 * 1024 * 1024
    });
    await managerB.initialize();
    cleanups.push(() => managerB.close().catch(() => undefined));

    const authorityB = {
      ...authority,
      extensionId: `extension_${"b".repeat(32)}`,
      name: "Second Plugin"
    };

    const [sessionA, sessionB] = await Promise.all([
      managerA.openSession({
        surfaceId: `extension_surface_${"a".repeat(32)}`,
        surfaceExpiresAt: 8_640_000_000_000_000,
        authority,
        connectionId: "proc-a",
        assertAuthorityCurrent: currentAuthority()
      }),
      managerB.openSession({
        surfaceId: `extension_surface_${"b".repeat(32)}`,
        surfaceExpiresAt: 8_640_000_000_000_000,
        authority: authorityB,
        connectionId: "proc-b",
        assertAuthorityCurrent: currentAuthority()
      })
    ]);
    await managerA.write(sessionA.sessionId, "proc-a", { path: "a.txt", bytes: Buffer.from("from-a") });
    await managerB.write(sessionB.sessionId, "proc-b", { path: "b.txt", bytes: Buffer.from("from-b") });

    const persisted = JSON.parse(await readFile(join(ownerRoot, "library-state.json"), "utf8")) as {
      bindings: Array<{ extensionId: string }>;
    };
    expect(persisted.bindings.map((entry) => entry.extensionId).sort()).toEqual([
      authority.extensionId,
      authorityB.extensionId
    ].sort());
  });
});

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((next) => { resolve = next; });
  return { promise, resolve };
}
