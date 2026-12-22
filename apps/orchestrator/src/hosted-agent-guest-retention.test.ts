import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostedAgentStore, OperationalStore, type HostedNativeSessionOwner } from "@joko/store";
import { afterEach, expect, it, vi } from "vitest";
import { HostedGuestRetention, pruneHostedGuestHomes } from "./hosted-agent-guest-retention.js";
import { purgeHostedAgentStorage } from "./hosted-agent-run.js";
import { HostedAgentSettings } from "./hosted-agent-settings.js";

const DAY = 86_400_000;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.useRealTimers(); for (const close of cleanups.splice(0)) await close(); });
async function fixture() {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "joko-guest-retention-")));
  const root = join(temp, "hosted-agents"), source = join(temp, "workspace");
  const database = new OperationalStore(":memory:"), sessions = new HostedAgentStore(database), settings = new HostedAgentSettings(database);
  cleanups.push(async () => { database.close(); await rm(temp, { recursive: true, force: true }); });
  await mkdir(root); await mkdir(source); await writeFile(join(source, "original"), "source only");
  const now = Math.floor(Date.now() / 1000) * 1000 + 10 * DAY;
  const owner = (id: string, trust: "guest" | "owner" = "guest"): HostedNativeSessionOwner => ({ authorityId: "original", deviceId: "device",
    backendId: "pi", sessionId: id, targetId: "project", nativeSessionId: "guest-" + id, trust });
  const create = async (id: string, state: "active" | "closed" | "unknown" = "closed", trust: "guest" | "owner" = "guest") => {
    const record = sessions.claim(owner(id, trust), "lease-" + id, "create");
    const dir = join(root, record.key);
    await mkdir(join(dir, "native", "sessions"), { recursive: true });
    const data = join(dir, "native", "sessions", "sdk-" + id + ".jsonl");
    await writeFile(data, "session " + id);
    if (state !== "unknown") sessions.bind(record.key, record.leaseId, { opaqueRef: "opaque-" + id, nativeSessionId: "sdk-" + id, generation: 1 });
    if (state === "closed") sessions.close(record.key, record.leaseId);
    return { ...record, dir, data };
  };
  const set = (days: number) => settings.update({ kind: "guest_home_retention", enabled: days !== -1, days }, settings.snapshot().revision);
  const options = { root, sessions, settings, safeToRetire: () => true, now: () => now };
  return { root, source, sessions, database, settings, set, create, options, now, owner };
}

it("expires only confirmed guest homes older than the cutoff and keeps the original workspace, owners and uncertain starts", async () => {
  const f = await fixture();
  const expired = await f.create("expired"), active = await f.create("active", "active"), uncertain = await f.create("uncertain", "unknown");
  const owner = await f.create("owner", "closed", "owner"), recent = await f.create("recent"), physical = await f.create("physical");
  const pending = await f.create("pending", "active");
  f.sessions.claimCall(pending.key, pending.leaseId, "unknown-outcome", "a".repeat(64));
  f.sessions.close(pending.key, pending.leaseId);
  const orphan = join(f.root, "a".repeat(64));
  await mkdir(orphan);
  await writeFile(join(orphan, "untouched"), "orphan");
  const boundary = new Date(f.now - 3 * DAY);
  await utimes(recent.data, boundary, boundary);
  f.sessions.claimCall(expired.key, expired.leaseId, "finished", "b".repeat(64));
  f.sessions.finishCall(expired.key, expired.leaseId, "finished", "b".repeat(64), { ok: true, value: null });
  expect(await pruneHostedGuestHomes(f.options)).toEqual({ removed: 0, files: 0, errors: 0 });
  f.set(3);
  const options = { ...f.options, settings: new HostedAgentSettings(f.database), safeToRetire: (row: { key: string }) => row.key !== physical.key };
  expect(await pruneHostedGuestHomes(options)).toEqual({ removed: 1, files: 0, errors: 0 });
  expect(f.sessions.find(expired.key)).toBeUndefined();
  expect(f.sessions.call(expired.key, "finished")).toBeUndefined();
  await expect(lstat(expired.dir)).rejects.toMatchObject({ code: "ENOENT" });
  expect(() => f.sessions.claim(expired.owner, "stale-resume", "resume")).toThrow();
  for (const row of [active, uncertain, owner, recent, physical, pending]) {
    expect(f.sessions.find(row.key)).toBeDefined();
    expect(await readFile(row.data, "utf8")).toContain("session");
  }
  expect(await readFile(join(orphan, "untouched"), "utf8")).toBe("orphan");
  expect(await readFile(join(f.source, "original"), "utf8")).toBe("source only");
  expect(await pruneHostedGuestHomes(options)).toEqual({ removed: 0, files: 0, errors: 0 });
});

it("protects a shared lineage while a clone is running and retires all of its leases together once closed", async () => {
  const f = await fixture();
  const source = await f.create("parent", "active");
  const child = f.sessions.prepareDerivation(source.key, source.leaseId, f.owner("child"),
    { operationId: "clone", kind: "clone", providerId: "provider", modelId: "model" });
  f.sessions.close(source.key, source.leaseId);
  f.set(1);
  expect((await pruneHostedGuestHomes(f.options)).removed).toBe(0);
  f.sessions.updateDerivation(child.key, child.leaseId, { state: "settled", nativeAdopted: true, adopted: true },
    { opaqueRef: "child", nativeSessionId: "sdk-child", generation: 1 });
  expect((await pruneHostedGuestHomes(f.options)).removed).toBe(0);
  f.sessions.close(child.key, child.leaseId);
  expect((await pruneHostedGuestHomes(f.options)).removed).toBe(1);
  expect(f.sessions.list()).toEqual([]);
  await expect(lstat(source.dir)).rejects.toMatchObject({ code: "ENOENT" });
});

it("never uses a cancelled clone as authority over an orphan, even when the path is missing or the grant is revoked", async () => {
  const f = await fixture(), parent = await f.create("original"), child = f.owner("never-started");
  f.sessions.cancelUnstartedDerivation(child, f.sessions.find(parent.key)!, "cancel", "clone");
  const key = f.sessions.key(child), receipt = f.sessions.find(key)!;
  f.sessions.beginPurge(parent.key, parent.leaseId);
  f.sessions.finishPurge(parent.key, parent.leaseId);
  f.set(1);
  expect(await pruneHostedGuestHomes(f.options)).toEqual({ removed: 0, files: 0, errors: 0 });
  expect(await readFile(parent.data, "utf8")).toBe("session original");
  await rm(parent.dir, { recursive: true });
  await pruneHostedGuestHomes(f.options);
  expect(f.sessions.find(key)).toEqual(receipt);
  expect(() => f.sessions.claim(child, "late", "create")).toThrow("cannot");
  await mkdir(parent.dir);
  await writeFile(join(parent.dir, "unowned"), "keep");
  await purgeHostedAgentStorage({ root: f.root, store: f.sessions, key, leaseId: receipt.leaseId });
  expect(f.sessions.find(key)).toBeUndefined();
  expect(await readFile(join(parent.dir, "unowned"), "utf8")).toBe("keep");
});

it("recovers a fenced parent alongside a cancelled clone without expiring a recent unfenced parent", async () => {
  const f = await fixture(), parent = await f.create("parent"), child = f.owner("cancelled");
  f.sessions.cancelUnstartedDerivation(child, f.sessions.find(parent.key)!, "cancel", "clone");
  const changed = new Date(f.now);
  await utimes(parent.dir, changed, changed);
  f.set(1);
  expect(await pruneHostedGuestHomes(f.options)).toEqual({ removed: 0, files: 0, errors: 0 });
  expect(await readFile(parent.data, "utf8")).toBe("session parent");
  f.sessions.beginPurge(parent.key, parent.leaseId);
  expect(await pruneHostedGuestHomes(f.options)).toEqual({ removed: 1, files: 0, errors: 0 });
  await expect(lstat(parent.dir)).rejects.toMatchObject({ code: "ENOENT" });
  expect(f.sessions.list()).toEqual([]);
});

it("retires the real shared home only with its last adopted owner and leaves an unrelated child path alone", async () => {
  const f = await fixture(), parent = await f.create("original", "active");
  const child = f.sessions.prepareDerivation(parent.key, parent.leaseId, f.owner("adopted"),
    { operationId: "adopt", kind: "fork", providerId: "provider", modelId: "model" });
  f.sessions.updateDerivation(child.key, child.leaseId, { state: "settled", nativeAdopted: true, adopted: true },
    { opaqueRef: "child", nativeSessionId: "sdk-child", generation: 1 });
  const other = join(f.root, child.key);
  await mkdir(other);
  await writeFile(join(other, "unowned"), "keep");
  f.sessions.close(parent.key, parent.leaseId);
  await purgeHostedAgentStorage({ root: f.root, store: f.sessions, key: parent.key, leaseId: parent.leaseId });
  expect(await readFile(parent.data, "utf8")).toBe("session original");
  expect(f.sessions.find(child.key)?.state).toBe("ready");
  f.sessions.close(child.key, child.leaseId);
  await purgeHostedAgentStorage({ root: f.root, store: f.sessions, key: child.key, leaseId: child.leaseId });
  await expect(lstat(parent.dir)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(other, "unowned"), "utf8")).toBe("keep");
  expect(f.sessions.list()).toEqual([]);
});

it("does not follow a linked home or a nested link into the original workspace", async () => {
  const f = await fixture(), nested = await f.create("nested"), replacement = await f.create("replacement");
  await symlink(f.source, join(nested.dir, "native", "sessions", "linked"), "junction");
  await rm(replacement.dir, { recursive: true });
  await symlink(f.source, replacement.dir, "junction");
  f.set(1);
  expect((await pruneHostedGuestHomes(f.options)).removed).toBe(0);
  expect(await readFile(join(f.source, "original"), "utf8")).toBe("source only");
  expect(f.sessions.list().map(row => row.state)).toEqual(["closed", "closed"]);
});

it("prunes only stale session files and an expired log database family in a retained private home", async () => {
  const f = await fixture(), recent = await f.create("recent");
  const stale = join(recent.dir, "native", "sessions", "other.jsonl"), untouched = join(recent.dir, "settings.json");
  const db = join(recent.dir, "logs_2.sqlite"), wal = db + "-wal", shm = db + "-shm", marker = join(recent.dir, "activity");
  const codex = join(recent.dir, "sessions"), nested = join(codex, "2024", "11");
  await mkdir(nested, { recursive: true });
  for (const path of [stale, untouched, db, wal, shm, marker, join(nested, "old.jsonl")]) await writeFile(path, "original");
  const current = new Date(f.now);
  await utimes(marker, current, current); await utimes(wal, current, current);
  f.set(3);
  expect(await pruneHostedGuestHomes(f.options)).toEqual({ removed: 0, files: 2, errors: 0 });
  await expect(lstat(join(codex, "2024"))).rejects.toMatchObject({ code: "ENOENT" });
  expect((await lstat(codex)).isDirectory()).toBe(true);
  await expect(lstat(stale)).rejects.toMatchObject({ code: "ENOENT" });
  for (const path of [untouched, db, wal, shm, recent.data]) expect((await lstat(path)).isFile()).toBe(true);
  await utimes(wal, new Date(), new Date());
  await utimes(shm, current, current);
  expect((await pruneHostedGuestHomes(f.options)).files).toBe(0);
  await utimes(shm, new Date(), new Date());
  expect(await pruneHostedGuestHomes(f.options)).toEqual({ removed: 0, files: 3, errors: 0 });
  for (const path of [db, wal, shm]) await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["resume", "disable", "stop"])("drops a stale inspection on %s and keeps the original binding", async action => {
  const f = await fixture(), record = await f.create("original");
  f.set(1);
  let stop = false;
  const task = pruneHostedGuestHomes(f.options, () => stop);
  if (action === "resume") f.sessions.claim(record.owner, "resumed", "resume");
  else if (action === "disable") f.set(-1);
  else stop = true;
  expect((await task).removed).toBe(0);
  expect(f.sessions.find(record.key)?.state).toBe(action === "resume" ? "ready" : "closed");
  expect(await readFile(record.data, "utf8")).toBe("session original");
});

it("finishes an interrupted deletion without dropping an unfenced lease and stops periodic work on shutdown", async () => {
  const f = await fixture(), pending = await f.create("pending"), missing = await f.create("missing");
  f.set(1);
  f.sessions.beginPurge(pending.key, pending.leaseId);
  for (const record of [pending, missing]) await rm(record.dir, { recursive: true });
  const worker = new HostedGuestRetention(f.options);
  try {
    const first = worker.trigger();
    expect(worker.trigger()).toBe(first);
    await first;
    expect(f.sessions.find(pending.key)).toBeUndefined();
    expect(f.sessions.find(missing.key)?.state).toBe("closed");
  } finally { await worker.close(); }
  const retained = await f.create("after-close");
  await worker.trigger();
  expect(await readFile(retained.data, "utf8")).toBe("session after-close");
});

it("loads persisted limits after one minute, repeats every six hours and cancels both timers on shutdown", async () => {
  const f = await fixture();
  f.set(30);
  const settings = new HostedAgentSettings(f.database);
  const read = vi.spyOn(settings, "snapshot");
  vi.useFakeTimers();
  const worker = new HostedGuestRetention({ ...f.options, settings });
  try {
    await vi.advanceTimersByTimeAsync(59_999);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(6 * 3_600_000);
    expect(read).toHaveBeenCalledTimes(2);
  } finally { await worker.close(); }
  await vi.advanceTimersByTimeAsync(6 * 3_600_000);
  expect(read).toHaveBeenCalledTimes(2);
});
