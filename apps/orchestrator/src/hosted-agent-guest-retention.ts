import { lstatSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { HostedAgentStore, HostedNativeSessionRecord } from "@joko/store";
import type { HostedAgentSettings } from "./hosted-agent-settings.js";

interface RetentionOptions {
  readonly root: string;
  readonly sessions: HostedAgentStore;
  readonly settings: HostedAgentSettings;
  readonly safeToRetire: (record: HostedNativeSessionRecord) => boolean;
  readonly now?: () => number;
}

const DAY = 86_400_000;
const logs = ["logs_2.sqlite", "logs_2.sqlite-wal", "logs_2.sqlite-shm"];
const lineage = (record: HostedNativeSessionRecord) => record.storageKey ?? record.key;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const normalized = (name: string) => process.platform === "win32" ? name.toLowerCase() : name;

// A guest's native home is private to one session lineage. The workspace here
// is a host-side projection. No Source project path is accepted by the sweeper.
async function inspect(root: string, cutoff: number, protectedIds: readonly string[], stopped: () => boolean) {
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || await realpath(root) !== root) return;
  const stack = [root], oldFiles: string[] = [], subdirectories: string[] = [];
  const sessionRoots = [join(root, "sessions") + sep, join(root, "native", "sessions") + sep];
  let latest = rootInfo.mtimeMs;
  while (stack.length) {
    const dir = stack.pop()!;
    if (stopped() || await realpath(dir) !== dir) return;
    for (const name of await readdir(dir)) {
      if (stopped() || name === "." || name === ".." || basename(name) !== name) return;
      const path = join(dir, name);
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isFile() && !info.isDirectory()) return;
      latest = Math.max(latest, info.mtimeMs);
      // Codex uses the guest home and Pi uses its native subdirectory.
      const session = sessionRoots.some(prefix => path.startsWith(prefix));
      if (info.isDirectory()) {
        stack.push(path);
        if (session && info.mtimeMs < cutoff) subdirectories.push(path);
      } else if (session && info.mtimeMs < cutoff && !protectedIds.some(id => normalized(name).includes(normalized(id)))) oldFiles.push(path);
    }
  }
  return { latest, oldFiles, subdirectories: subdirectories.reverse(), rootInfo };
}

// Keep the final leaf check and unlink inside the same lease transaction.
// In particular, re-read *all* companions before touching the main database.
function pruneLogFiles(directory: string, cutoff: number): number {
  const files: string[] = [];
  for (const name of logs) {
    const path = join(directory, name);
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file) { if (name === logs[0]) return 0; continue; }
    if (!file.isFile() || file.isSymbolicLink() || file.mtimeMs >= cutoff || realpathSync.native(path) !== path) return 0;
    files.push(path);
  }
  for (const path of files) unlinkSync(path);
  return files.length;
}

function pruneSessionLeaf(path: string, cutoff: number, directory: boolean): number {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink() || realpathSync.native(path) !== path) return 0;
  if (directory && info.isDirectory()) {
    try { rmdirSync(path); } catch (error) {
      if (!missing(error) && (error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
    }
  } else if (!directory && info.isFile() && info.mtimeMs < cutoff) {
    unlinkSync(path);
    return 1;
  }
  return 0;
}

export async function pruneHostedGuestHomes(options: RetentionOptions, stopped = () => false) {
  const { root, sessions, settings } = options;
  const result = { removed: 0, files: 0, errors: 0 };
  const initial = settings.snapshot(), limit = initial.value.guestHomeRetention;
  if (!limit?.enabled || stopped()) return result;
  const cutoff = (options.now ?? Date.now)() - limit.days * DAY;
  if (!Number.isFinite(cutoff) || !isAbsolute(root) || resolve(root) !== root) return result;
  const scopes = new Map<string, HostedNativeSessionRecord[]>();
  for (const record of sessions.list()) {
    const id = lineage(record), rows = scopes.get(id) ?? [];
    rows.push(record);
    scopes.set(id, rows);
  }
  // The journal, never a directory listing, is the source of ownership. A
  // restored clone can hold its parent's storage after that parent is gone.
  const closed = (record: HostedNativeSessionRecord) => record.owner.trust === "guest"
    && (record.state === "closed" || record.state === "purging")
    && record.derivation?.state !== "running" && record.derivation?.state !== "unknown"
    && options.safeToRetire(record) && sessions.retentionReady(record.key, cutoff);
  const current = () => !stopped() && settings.snapshot().revision === initial.revision;
  for (const [id, rows] of scopes) {
    if (!current()) break;
    // Cancelled derivations fence late deliveries, including ones that never
    // started. They cannot authorize cleanup or prove an interrupted removal.
    if (!/^[a-f0-9]{64}$/u.test(id) || rows.every(row => row.derivation?.state === "cleaned") || !rows.every(closed)) continue;
    const directory = join(root, id);
    const stillClosed = () => {
      if (!current()) return false;
      const owners = sessions.list().filter(row => lineage(row) === id);
      return owners.length === rows.length && owners.every(owner => closed(owner)
        && rows.some(row => row.key === owner.key && row.state === owner.state && row.leaseId === owner.leaseId));
    };
    try {
      if (await realpath(root) !== root) continue;
      const ids = rows.flatMap(row => [row.binding?.nativeSessionId, row.binding?.opaqueRef, row.owner.nativeSessionId,
        row.derivation?.sourceBinding.nativeSessionId]).flatMap(value => value ? [basename(value.replaceAll("\\", "/"))] : []);
      let tree;
      try { tree = await inspect(directory, cutoff, ids, stopped); }
      catch (error) {
        if (!missing(error)) throw error;
        // A crash between removing the directory and retiring its journal is
        // recoverable. A missing path alone is never permission to drop a lease.
        if (rows.every(row => row.state === "purging") && stillClosed()) {
          try { await lstat(directory); }
          catch (absent) {
            if (!missing(absent)) throw absent;
            sessions.store.transaction(() => {
              if (stillClosed()) for (const row of rows) sessions.finishPurge(row.key, row.leaseId);
            });
          }
        }
        continue;
      }
      if (!tree) continue;
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink() || info.ino !== tree.rootInfo.ino || info.dev !== tree.rootInfo.dev
        || info.mtimeMs !== tree.rootInfo.mtimeMs || await realpath(directory) !== directory) continue;
      if (tree.latest < cutoff || rows.every(row => row.state === "purging")) {
        // Fence the entire lineage in one transaction. A resume or new child
        // between inspection and this point invalidates the whole observation.
        const fenced = sessions.store.transaction(() => {
          if (!stillClosed()) return false;
          for (const row of rows) sessions.beginPurge(row.key, row.leaseId);
          return true;
        });
        if (!fenced) continue;
        await rm(directory, { recursive: true, force: false });
        sessions.store.transaction(() => { for (const row of rows) sessions.finishPurge(row.key, row.leaseId); });
        result.removed++;
      } else {
        // Yield between bounded batches so resume and shutdown can interrupt a
        // large retained history. Remove only empty, previously old descendants.
        for (const paths of [tree.oldFiles, tree.subdirectories]) {
          for (let start = 0; start < paths.length; start += 16) {
            await setImmediate();
            if (!sessions.store.transaction(() => {
              if (!stillClosed()) return false;
              for (const path of paths.slice(start, start + 16)) result.files += pruneSessionLeaf(path, cutoff, paths === tree.subdirectories);
              return true;
            })) break;
          }
        }
        result.files += sessions.store.transaction(() => stillClosed() ? pruneLogFiles(directory, cutoff) : 0);
      }
    } catch (error) { if (!missing(error)) result.errors++; }
  }
  return result;
}

export class HostedGuestRetention {
  readonly #initial: NodeJS.Timeout;
  readonly #periodic: NodeJS.Timeout;
  #flight?: Promise<void>;
  #requested = false;
  #closed = false;
  constructor(readonly options: RetentionOptions) {
    this.#initial = setTimeout(() => { void this.trigger(); }, 60_000).unref();
    this.#periodic = setInterval(() => { void this.trigger(); }, 6 * 60 * 60_000).unref();
  }
  trigger(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#requested = true;
    return this.#flight ??= this.#run();
  }
  async #run(): Promise<void> {
    try {
      while (this.#requested && !this.#closed) {
        this.#requested = false;
        try {
          const result = await pruneHostedGuestHomes(this.options, () => this.#closed);
          if (result.errors) console.warn("Guest home cleanup could not finish for %d directories.", result.errors);
        } catch { console.warn("Guest home cleanup could not verify the current settings or ownership."); }
      }
    } finally { this.#flight = undefined; }
  }
  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#initial);
    clearInterval(this.#periodic);
    await this.#flight;
  }
}
