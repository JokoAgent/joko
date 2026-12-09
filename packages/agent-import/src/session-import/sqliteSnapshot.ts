import { constants as fsConstants, promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const SQLITE_SNAPSHOT_IDLE_TTL_MS = 2 * 60_000;

export interface SqliteSnapshotHandle {
  readonly file: string;
  dispose(): Promise<void>;
}

async function regularFileExists(filePath: string): Promise<boolean> {
  const stat = await fsp.stat(filePath).catch(() => null);
  return !!stat?.isFile();
}

async function copyFileCloneOrFallback(source: string, destination: string): Promise<void> {
  try {
    await fsp.copyFile(source, destination, fsConstants.COPYFILE_FICLONE);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOSYS' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'EINVAL' || code === 'EXDEV') {
      await fsp.copyFile(source, destination);
      return;
    }
    throw err;
  }
}

/**
 * Copies an external SQLite database (`<db>`, `<db>-wal`, `<db>-shm`) into an
 * ephemeral temporary snapshot directory so live external WAL locks and mtimes
 * are never touched.
 */
export async function snapshotSqlite(dbPath: string): Promise<SqliteSnapshotHandle | null> {
  if (!(await regularFileExists(dbPath))) return null;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'joko-session-import-'));
  const file = path.join(dir, path.basename(dbPath));
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      await copyFileCloneOrFallback(`${dbPath}${suffix}`, `${file}${suffix}`).catch((err: NodeJS.ErrnoException) => {
        if (suffix === '' || err.code !== 'ENOENT') throw err;
      });
    }
    return { file, dispose };
  } catch (err) {
    await dispose();
    throw err;
  }
}

export function openReadOnlySnapshotDatabase(snapshotFile: string): DatabaseSync {
  const db = new DatabaseSync(snapshotFile, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 3000; PRAGMA trusted_schema = OFF;');
  return db;
}

export async function withSqliteSnapshot<T>(
  dbPath: string,
  fn: (db: DatabaseSync) => T | Promise<T>,
): Promise<T | null> {
  const snap = await snapshotSqlite(dbPath);
  if (!snap) return null;
  let db: DatabaseSync | null = null;
  try {
    db = openReadOnlySnapshotDatabase(snap.file);
    return await fn(db);
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failure on ephemeral snapshot.
    }
    await snap.dispose();
  }
}

interface CachedSnapshotEntry {
  key: string;
  stamp: string;
  file: string;
  dispose: () => Promise<void>;
  users: number;
  timer: NodeJS.Timeout | null;
}

const cachedSnapshots = new Map<string, CachedSnapshotEntry>();

async function stampOf(dbPath: string): Promise<string | null> {
  const main = await fsp.stat(dbPath).catch(() => null);
  if (!main?.isFile()) return null;
  const wal = await fsp.stat(`${dbPath}-wal`).catch(() => null);
  return `${main.mtimeMs}:${main.size}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`;
}

function scheduleIdleEviction(entry: CachedSnapshotEntry, idleTtlMs: number): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    if (cachedSnapshots.get(entry.key) === entry && entry.users === 0) {
      cachedSnapshots.delete(entry.key);
      void entry.dispose();
    }
  }, idleTtlMs);
  entry.timer.unref?.();
}

function releaseCachedSnapshot(entry: CachedSnapshotEntry, idleTtlMs: number): void {
  entry.users = Math.max(0, entry.users - 1);
  if (entry.users > 0) return;
  if (cachedSnapshots.get(entry.key) !== entry) {
    if (entry.timer) clearTimeout(entry.timer);
    void entry.dispose();
    return;
  }
  scheduleIdleEviction(entry, idleTtlMs);
}

async function acquireCachedSnapshot(dbPath: string, idleTtlMs: number): Promise<CachedSnapshotEntry | null> {
  const key = path.resolve(dbPath);
  const stamp = await stampOf(key);
  if (!stamp) return null;

  const existing = cachedSnapshots.get(key);
  if (existing && existing.stamp === stamp) {
    if (existing.timer) {
      clearTimeout(existing.timer);
      existing.timer = null;
    }
    existing.users += 1;
    return existing;
  }

  const snap = await snapshotSqlite(key);
  if (!snap) return null;

  const next: CachedSnapshotEntry = {
    key,
    stamp,
    file: snap.file,
    dispose: snap.dispose,
    users: 1,
    timer: null,
  };
  if (existing) {
    cachedSnapshots.delete(key);
    if (existing.timer) clearTimeout(existing.timer);
    if (existing.users === 0) void existing.dispose();
  }
  cachedSnapshots.set(key, next);
  return next;
}

/**
 * Reuses an immutable temp SQLite snapshot across repeated reads of multi-session
 * databases (such as OpenCode `opencode.db` or Cursor `state.vscdb`) for up to
 * 2 minutes of idle time, automatically refreshing if the external DB or WAL changes.
 */
export async function withCachedSqliteSnapshot<T>(
  dbPath: string,
  fn: (db: DatabaseSync) => T | Promise<T>,
  idleTtlMs = SQLITE_SNAPSHOT_IDLE_TTL_MS,
): Promise<T | null> {
  const entry = await acquireCachedSnapshot(dbPath, idleTtlMs);
  if (!entry) return null;
  let db: DatabaseSync | null = null;
  try {
    db = openReadOnlySnapshotDatabase(entry.file);
    return await fn(db);
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failure on ephemeral snapshot.
    }
    releaseCachedSnapshot(entry, idleTtlMs);
  }
}

/**
 * Immediately evicts and removes all cached SQLite temporary snapshot directories.
 */
export async function disposeSessionImportSnapshots(): Promise<void> {
  const entries = [...cachedSnapshots.values()];
  cachedSnapshots.clear();
  await Promise.all(
    entries.map(async (entry) => {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      if (entry.users === 0) {
        await entry.dispose();
      }
    }),
  );
}
