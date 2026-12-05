import { renameSync } from "node:fs";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fork } from "node:child_process";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ExtensionLibrarySqlCore,
  ExtensionLibrarySqlService,
  type ExtensionLibrarySqlLimits,
  validateExtensionLibrarySql
} from "./extension-library-sql.js";
import { ExtensionLibraryVault } from "./extension-library-vault.js";

const EXTENSION_ID = `extension_${"b".repeat(32)}`;
const cleanups: Array<() => Promise<void>> = [];
const filesystem = vi.hoisted(() => ({
  beforeIdentity: undefined as ((path: unknown) => Promise<void>) | undefined,
  beforeFork: undefined as ((script: unknown) => void) | undefined
}));

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, lstat: async (...args: unknown[]) => {
    await filesystem.beforeIdentity?.(args[0]);
    return Reflect.apply(actual.lstat, undefined, args);
  } };
});
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, fork: (...args: unknown[]) => {
    filesystem.beforeFork?.(args[0]);
    return Reflect.apply(actual.fork, undefined, args);
  } };
});

afterEach(async () => {
  filesystem.beforeIdentity = undefined;
  filesystem.beforeFork = undefined;
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function fixture(
  limits?: Partial<ExtensionLibrarySqlLimits>,
  requestTimeoutMilliseconds?: number,
  rootSegments: readonly string[] = []
) {
  const temporaryPath = await mkdtemp(join(tmpdir(), "joko-extension-library-sql-"));
  cleanups.push(() => rm(temporaryPath, { recursive: true, force: true }));
  const vault = new ExtensionLibraryVault({ root: join(temporaryPath, ...rootSegments, "library"), extensionId: EXTENSION_ID });
  await vault.open();
  const service = new ExtensionLibrarySqlService(vault, { limits, requestTimeoutMilliseconds });
  cleanups.push(() => service.closeAll().catch(() => undefined));
  return { root: vault.root, vault, service };
}

describe("ExtensionLibrarySqlService", () => {
  it("releases a migration handle when the protected restore cannot reopen the database", async () => {
    const { vault } = await fixture();
    const core = new ExtensionLibrarySqlCore(vault);
    cleanups.push(() => core.closeAll());
    const opened = await core.open({ path: "state.sqlite", create: true });
    let restoring = false;
    const path = vault.resolveDatabasePath.bind(vault);
    const resolve = vi.spyOn(vault, "resolveDatabasePath").mockImplementation(async (...args) => {
      if (restoring) throw new Error("Protect the original database during restore");
      return path(...args);
    });
    const authority = vi.spyOn(vault, "assertMutationAuthority").mockImplementationOnce(async () => {
      restoring = true;
      throw new Error("Migration authorization retired");
    });
    try {
      await expect(core.migrate(opened.handleId, [{ version: 1, statements: ["CREATE TABLE values_table(value TEXT)"] }]))
        .rejects.toMatchObject({ code: "INTERNAL" });
      expect(core.hasHandle(opened.handleId)).toBe(false);
    } finally { resolve.mockRestore(); authority.mockRestore(); }
    const reopened = await core.open({ path: "state.sqlite" });
    expect(await core.userVersion(reopened.handleId)).toBe(0);
    await expect(core.migrate(reopened.handleId, [{ version: 1, statements: ["CREATE TABLE values_table(value TEXT)"] }])).resolves.toBe(1);
  });

  it("executes the bounded SQLite subset while rejecting additional statements and dangerous authority", async () => {
    const { service } = await fixture();
    const opened = await service.open({ path: "projects/state.sqlite", create: true });
    await service.execute(opened.handleId, "CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
    await service.execute(opened.handleId, "INSERT INTO notes(body) VALUES (?)", ["PRAGMA ATTACH is inert in a value"]);
    await service.execute(opened.handleId, "INSERT INTO notes(body) VALUES (?)", [Buffer.from("blob")]);
    await expect(service.execute(opened.handleId, "SELECT id, body FROM notes ORDER BY id")).resolves.toMatchObject({
      rows: [{ id: 1n, body: "PRAGMA ATTACH is inert in a value" }, { id: 2n, body: Uint8Array.from(Buffer.from("blob")) }]
    });
    await expect(service.execute(opened.handleId, "SELECT CASE WHEN 1 = 1 THEN 'yes' ELSE 'no' END AS result", [])).resolves.toMatchObject({
      rows: [{ result: "yes" }]
    });

    for (const sql of [
      "SELECT 1; DROP TABLE notes",
      "SELECT CASE WHEN 1 THEN 1 END; END TRANSACTION",
      "PRAGMA user_version",
      "ATTACH DATABASE 'outside.sqlite' AS outside",
      "BEGIN",
      "COMMIT",
      "END TRANSACTION",
      "CREATE TRIGGER forbidden AFTER INSERT ON notes BEGIN SELECT 1; END",
      "CREATE VIRTUAL TABLE forbidden USING fts5(body)",
      "SELECT load_extension('anything')"
    ]) {
      await expect(service.execute(opened.handleId, sql)).rejects.toMatchObject({ code: "SQL_REJECTED" });
    }
    expect(validateExtensionLibrarySql("SELECT 'DROP ATTACH PRAGMA'")).toEqual({ keyword: "SELECT", mutates: false });
    await service.closeAll();
  });

  it("rolls back mutations and batches when row, byte, or statement execution limits fail", async () => {
    const { service } = await fixture({ maximumRows: 2, maximumResultBytes: 32 });
    const opened = await service.open({ path: "bounded.sqlite", create: true });
    await service.execute(opened.handleId, "CREATE TABLE values_table(value TEXT UNIQUE)");
    await service.batch(opened.handleId, [
      { sql: "INSERT INTO values_table VALUES (?)", parameters: ["a"] },
      { sql: "INSERT INTO values_table VALUES (?)", parameters: ["b"] },
      { sql: "INSERT INTO values_table VALUES (?)", parameters: ["c"] }
    ]);
    await expect(service.execute(opened.handleId, "SELECT value FROM values_table ORDER BY value"))
      .rejects.toMatchObject({ code: "RESULT_LIMIT" });
    await expect(service.execute(opened.handleId, "INSERT INTO values_table VALUES ('d'), ('e'), ('f') RETURNING value"))
      .rejects.toMatchObject({ code: "RESULT_LIMIT" });
    await expect(service.execute(opened.handleId, "SELECT count(*) AS count FROM values_table"))
      .resolves.toMatchObject({ rows: [{ count: 3n }] });
    await expect(service.execute(opened.handleId, "SELECT ? AS payload", ["x".repeat(40)]))
      .rejects.toMatchObject({ code: "TOO_LARGE" });
    await expect(service.execute(opened.handleId, "SELECT ? AS payload", [9_223_372_036_854_775_808n]))
      .rejects.toMatchObject({ code: "SQL_REJECTED" });
    await expect(service.batch(opened.handleId, [
      { sql: "INSERT INTO values_table VALUES ('d')" },
      { sql: "INSERT INTO values_table VALUES ('a')" }
    ])).rejects.toMatchObject({ code: "SQL_FAILED" });
    await expect(service.execute(opened.handleId, "SELECT count(*) AS count FROM values_table"))
      .resolves.toMatchObject({ rows: [{ count: 3n }] });
    await service.closeAll();
  });

  it("migrates with exclusive online backup rollback, verifies backups, and honors read-only handles", async () => {
    const { service } = await fixture();
    const opened = await service.open({ path: "state.sqlite", create: true });
    await expect(service.migrate(opened.handleId, [
      { version: 1, statements: ["CREATE TABLE projects(id INTEGER PRIMARY KEY, name TEXT NOT NULL)"] },
      { version: 2, statements: ["ALTER TABLE projects ADD COLUMN archived INTEGER NOT NULL DEFAULT 0"] }
    ])).resolves.toBe(2);
    await expect(service.userVersion(opened.handleId)).resolves.toBe(2);
    await expect(service.check(opened.handleId)).resolves.toEqual({ ok: true });

    const competing = await service.open({ path: "state.sqlite" });
    await expect(service.migrate(opened.handleId, [
      { version: 3, statements: ["CREATE TABLE blocked(id INTEGER)"] }
    ])).rejects.toMatchObject({ code: "CONFLICT" });
    await service.close(competing.handleId);
    await expect(service.migrate(opened.handleId, [
      { version: 3, statements: ["CREATE TABLE rolled_back(id INTEGER)", "INSERT INTO missing_table VALUES (1)"] }
    ])).rejects.toMatchObject({ code: "SQL_FAILED" });
    await expect(service.userVersion(opened.handleId)).resolves.toBe(2);
    await expect(service.execute(opened.handleId, "SELECT * FROM rolled_back"))
      .rejects.toMatchObject({ code: "SQL_FAILED" });

    await expect(service.backup(opened.handleId, "backups/state.sqlite")).resolves.toEqual({
      path: "backups/state.sqlite",
      userVersion: 2
    });
    await service.close(opened.handleId);
    const readonly = await service.open({ path: "backups/state.sqlite", readonly: true });
    await expect(service.execute(readonly.handleId, "SELECT name FROM sqlite_master WHERE type = 'table'"))
      .resolves.toMatchObject({ rows: [{ name: "projects" }] });
    await expect(service.execute(readonly.handleId, "INSERT INTO projects(name) VALUES ('no')"))
      .rejects.toMatchObject({ code: "READ_ONLY" });
    await service.closeAll();
  });

  it("returns the worker's committed migration without a second parent usage write", async () => {
    const { service, root, vault } = await fixture();
    const opened = await service.open({ path: "notes.sqlite", create: true });
    await expect(service.migrate(opened.handleId, [
      { version: 1, statements: ["CREATE TABLE notes(id INTEGER PRIMARY KEY, title TEXT NOT NULL)"] }
    ])).resolves.toBe(1);
    await vault.reconcileUsage();
    const usagePath = join(root, ".joko-library", "usage.json");
    const before = JSON.parse(await readFile(usagePath, "utf8")) as { readonly revision: string };
    const parentUsage = vi.spyOn(vault, "reconcileUsage").mockRejectedValueOnce(Object.assign(new Error("Parent usage write unavailable."), { code: "EIO" }));
    try {
      await expect(service.migrate(opened.handleId, [
        { version: 2, statements: ["CREATE TABLE tags(id INTEGER PRIMARY KEY, name TEXT NOT NULL)"] }
      ])).resolves.toBe(2);
      expect(parentUsage).not.toHaveBeenCalled();
      const after = JSON.parse(await readFile(usagePath, "utf8")) as { readonly revision: string };
      expect(BigInt(after.revision)).toBeGreaterThan(BigInt(before.revision));
      await expect(service.userVersion(opened.handleId)).resolves.toBe(2);
      await expect(service.execute(opened.handleId, "SELECT name FROM tags")).resolves.toMatchObject({ rows: [] });
    } finally { parentUsage.mockRestore(); }
  });

  it("rejects an older migration target while retaining the current version and existing data", async () => {
    const { service } = await fixture();
    const opened = await service.open({ path: "notes.sqlite", create: true });
    const versionOne = { version: 1, statements: ["CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL)"] };
    const versionTwo = { version: 2, statements: ["ALTER TABLE notes ADD COLUMN archived INTEGER NOT NULL DEFAULT 0"] };
    const migrations = [versionOne, versionTwo];
    await expect(service.migrate(opened.handleId, migrations)).resolves.toBe(2);
    await service.execute(opened.handleId, "INSERT INTO notes(id, body, archived) VALUES (?, ?, ?)", [7, "kept", 1]);
    await service.close(opened.handleId);

    const reopened = await service.open({ path: "notes.sqlite" });
    await expect(service.migrate(reopened.handleId, [versionOne])).rejects.toMatchObject({
      code: "CONFLICT", message: "Library database is newer than the requested migration target."
    });
    await expect(service.migrate(reopened.handleId, migrations)).resolves.toBe(2);
    await expect(service.userVersion(reopened.handleId)).resolves.toBe(2);
    await expect(service.execute(reopened.handleId, "SELECT id, body, archived FROM notes")).resolves.toMatchObject({
      rows: [{ id: 7n, body: "kept", archived: 1n }]
    });
  });

  it.runIf(process.platform === "win32")("keeps database and backup operations working beyond the legacy Windows path boundary", async () => {
    const { root, service } = await fixture(undefined, undefined, ["a".repeat(90), "b".repeat(90)]);
    expect(join(root, ".joko-library", "tmp", `${"c".repeat(36)}.sqlite-backup`).length).toBeGreaterThan(260);
    const opened = await service.open({ path: "state.sqlite", create: true });
    await expect(service.migrate(opened.handleId, [
      { version: 1, statements: ["CREATE TABLE values_table(value TEXT NOT NULL)"] }
    ])).resolves.toBe(1);
    await service.execute(opened.handleId, "INSERT INTO values_table(value) VALUES (?)", ["long-path"]);
    await expect(service.backup(opened.handleId, "backups/state.sqlite")).resolves.toMatchObject({
      path: "backups/state.sqlite",
      userVersion: 1
    });
    await service.close(opened.handleId);
    const backup = await service.open({ path: "backups/state.sqlite", readonly: true });
    await expect(service.execute(backup.handleId, "SELECT value FROM values_table"))
      .resolves.toMatchObject({ rows: [{ value: "long-path" }] });
  });

  it("retires operations when an open database path is replaced", async ({ skip }) => {
    const { root, service } = await fixture();
    const opened = await service.open({ path: "identity.sqlite", create: true });
    await service.execute(opened.handleId, "CREATE TABLE values_table(value TEXT)");
    try {
      await rename(join(root, "identity.sqlite"), join(root, "identity.displaced.sqlite"));
    } catch (error) {
      if (["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) skip();
      throw error;
    }
    await writeFile(join(root, "identity.sqlite"), "replacement");
    await expect(service.execute(opened.handleId, "SELECT * FROM values_table"))
      .rejects.toMatchObject({ code: "CONFLICT" });
    await expect(service.close(opened.handleId)).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("keeps a replacement file when the SQLite reservation loses its path", async () => {
    const { root, vault } = await fixture();
    const core = new ExtensionLibrarySqlCore(vault);
    const database = join(root, "reserved.sqlite");
    const displaced = join(root, "displaced.sqlite");
    filesystem.beforeIdentity = async (path) => {
      if (path !== database) return;
      try { await rename(database, displaced); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      filesystem.beforeIdentity = undefined;
      await writeFile(database, "replacement data");
    };
    try {
      await expect(core.open({ path: "reserved.sqlite", create: true })).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(readFile(database, "utf8")).resolves.toBe("replacement data");
      await expect(readFile(displaced)).resolves.toEqual(Buffer.alloc(0));
    } finally { await core.closeAll(); }
  });

  it("does not initialize the first SQL worker on a replacement Library", async () => {
    const { root, service } = await fixture();
    const replacementRoot = join(dirname(root), "replacement");
    const originalRoot = join(dirname(root), "displaced");
    const replacement = new ExtensionLibraryVault({ root: replacementRoot, extensionId: EXTENSION_ID });
    expect((await replacement.open()).state).toBe("ready");
    await writeFile(join(root, "marker.txt"), "original");
    await writeFile(join(replacementRoot, "marker.txt"), "replacement");
    filesystem.beforeFork = (script) => {
      if (!String(script).includes("extension-library-sql-worker")) return;
      filesystem.beforeFork = undefined;
      renameSync(root, originalRoot);
      renameSync(replacementRoot, root);
    };

    await expect(service.open({ path: "new.sqlite", create: true })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(readFile(join(root, "new.sqlite"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(originalRoot, "new.sqlite"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(root, "marker.txt"), "utf8")).resolves.toBe("replacement");
    await expect(readFile(join(originalRoot, "marker.txt"), "utf8")).resolves.toBe("original");
  });

  it("keeps the host event loop responsive and retires a connection owner when its worker exceeds the deadline", { timeout: 20_000 }, async () => {
    // The same fixture budget also covers the cold fork and the open RPC on a shared runner.
    const { service } = await fixture(undefined, 5_000);
    const opened = await service.open({ path: "bounded-worker.sqlite", create: true });
    const heartbeat = new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 25));
    const runaway = service.execute(opened.handleId, `
      WITH RECURSIVE counter(value) AS (
        -- Keep this query running on every CPU until the real owner deadline.
        VALUES(0) UNION ALL SELECT value + 1 FROM counter
      ) SELECT count(*) AS total FROM counter
    `);

    const first = Promise.race([heartbeat, runaway.then(() => false, () => false)]);
    await Promise.all([
      expect(first).resolves.toBe(true),
      expect(runaway).rejects.toMatchObject({ code: "UNAVAILABLE" })
    ]);
    await expect(service.execute(opened.handleId, "SELECT 1 AS value"))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(service.open({ path: "bounded-worker.sqlite", readonly: true }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
    await service.closeAll();
  });

  it("retires a native query process when its owning host dies without running IPC disconnect", async () => {
    const { root, service, vault } = await fixture();
    const { dev, ino, birthtimeNs } = vault.rootStat;
    const directory = await mkdtemp(join(tmpdir(), "joko-library-parent-exit-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const script = join(directory, "owner.mjs");
    await writeFile(script, `
      import { fork } from 'node:child_process';
      const parser = fork(new URL(${JSON.stringify(new URL("./extension-library-sql-worker.ts", import.meta.url).href)}), [], {
        execArgv: ['--max-old-space-size=256', '--import', ${JSON.stringify(import.meta.resolve("tsx"))}], serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
          TEMP: process.env.TEMP, TMP: process.env.TMP, JOKO_PARENT_PROCESS_ID: String(process.pid),
          ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }
      });
      let settled = false;
      parser.on('message', value => {
        if (value.kind === 'mutation_fence') { parser.send({ kind: 'mutation_fence', id: value.id, allowed: true }); return; }
        if (value.id === 1 && value.ok) {
          parser.send({ id: 2, operation: 'execute', handleId: value.value.handleId,
            sql: 'WITH RECURSIVE counter(value) AS (VALUES(0) UNION ALL SELECT value + 1 FROM counter) SELECT count(*) AS total FROM counter', parameters: [] });
          setTimeout(() => process.send?.({ kind: 'native-query-pending', parserPid: parser.pid, settled }), 250);
        } else if (value.id === 2) settled = true;
        else process.send?.({ kind: 'startup-error', code: value.error?.code });
      });
      parser.once('error', error => process.send?.({ kind: 'startup-error', code: error.code }));
      parser.once('exit', () => process.send?.({ kind: 'startup-error', code: 'child-exited' }));
      parser.send({ kind: 'startup', root: ${JSON.stringify(root)}, rootStat: { dev: ${dev}n, ino: ${ino}n, birthtimeNs: ${birthtimeNs}n },
        extensionId: ${JSON.stringify(EXTENSION_ID)}, limits: ${JSON.stringify(service.limits)} });
      parser.send({ id: 1, operation: 'open', input: { path: 'running.sqlite', create: true } });
    `);
    const host = fork(script, [], { execArgv: [], serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { PATH: process.env["PATH"], SystemRoot: process.env["SystemRoot"], WINDIR: process.env["WINDIR"],
        TEMP: process.env["TEMP"], TMP: process.env["TMP"], ...(process.versions["electron"] ? { ELECTRON_RUN_AS_NODE: "1" } : {}) } });
    let parserPid: number | undefined;
    const exists = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; } };
    try {
      const ready = await new Promise<{ parserPid: number; settled: boolean }>((accept, reject) => {
        const timer = setTimeout(() => reject(new Error("The isolated native-query host did not start.")), 15_000);
        host.once("error", error => { clearTimeout(timer); reject(error); });
        host.once("exit", () => { clearTimeout(timer); reject(new Error("The native-query host exited before readiness.")); });
        host.once("message", value => {
          clearTimeout(timer);
          if (typeof value === "object" && value !== null && "kind" in value && value.kind === "startup-error") {
            reject(new Error(`Isolated fixture startup failed: ${JSON.stringify(value)}`)); return;
          }
          accept(value as { parserPid: number; settled: boolean });
        });
      });
      const candidatePid = ready.parserPid;
      expect(Number.isSafeInteger(candidatePid) && candidatePid > 1 && candidatePid !== process.pid && candidatePid !== host.pid).toBe(true);
      parserPid = candidatePid;
      expect(ready.settled).toBe(false);
      expect(exists(parserPid)).toBe(true);
      const hostClosed = new Promise<void>((accept) => host.once("close", () => accept()));
      expect(host.kill("SIGKILL")).toBe(true);
      await hostClosed;
      await vi.waitFor(() => expect(exists(parserPid!)).toBe(false), { timeout: 5_000, interval: 25 });
    } finally {
      if (host.exitCode === null && host.signalCode === null) host.kill("SIGKILL");
      if (parserPid !== undefined && exists(parserPid)) {
        // This PID came from the exact fork receipt above, never a process scan.
        process.kill(parserPid, "SIGKILL");
        await vi.waitFor(() => expect(exists(parserPid!)).toBe(false), { timeout: 2_000, interval: 25 });
      }
    }
  }, 25_000);
});
