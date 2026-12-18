import { randomBytes } from "node:crypto";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  utimesSync,
  writeSync
} from "node:fs";
import { lstat, mkdir, open, readFile, rename, unlink, utimes } from "node:fs/promises";
import { dirname } from "node:path";

export const DEFAULT_CROSS_PROCESS_LOCK_STALE_MS = 10_000;
export const DEFAULT_CROSS_PROCESS_LOCK_WAIT_MS = 3_000;
export const DEFAULT_CROSS_PROCESS_LOCK_HEARTBEAT_MS = 2_000;
const DEFAULT_RETRY_MS = 35;
const MAX_TAKEOVERS = 3;
const MAX_LOCK_RECORD_BYTES = 4_096;

export type CrossProcessFileLockStatus =
  | { readonly held: true }
  | { readonly held: false; readonly reason: "busy" | "unavailable" };

export interface CrossProcessFileLockOptions {
  readonly label: string;
  readonly waitMs?: number;
  readonly staleMs?: number;
  readonly heartbeatMs?: number;
  readonly retryMs?: number;
  readonly signal?: AbortSignal;
  readonly beforeAttempt?: () => void;
  readonly now?: () => number;
  readonly isPidAlive?: (pid: number) => boolean;
}

export interface SyncCrossProcessLockOptions {
  readonly label?: string;
  readonly staleMs?: number;
  readonly heartbeatMs?: number;
  readonly now?: () => number;
  readonly isPidAlive?: (pid: number) => boolean;
}

interface LockFileRecord {
  readonly pid: number;
  readonly nonce: string;
  readonly startedAt: number;
  readonly label?: string;
}

interface LockSnapshot {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly record: LockFileRecord | undefined;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // EPERM means the process exists under another user/privilege context.
    return code === "EPERM";
  }
}

function parseLockRecord(raw: string): LockFileRecord | undefined {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed === null
      || typeof parsed !== "object"
      || typeof parsed.pid !== "number"
      || !Number.isSafeInteger(parsed.pid)
      || parsed.pid <= 0
      || typeof parsed.nonce !== "string"
      || parsed.nonce.length === 0
      || parsed.nonce.length > 128
      || typeof parsed.startedAt !== "number"
      || !Number.isFinite(parsed.startedAt)
    ) {
      return undefined;
    }
    return {
      pid: parsed.pid,
      nonce: parsed.nonce,
      startedAt: parsed.startedAt,
      ...(typeof parsed.label === "string" ? { label: parsed.label } : {})
    };
  } catch {
    return undefined;
  }
}

function isContentionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EEXIST" || code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

function isMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT";
}

function sameSnapshot(left: LockSnapshot, right: LockSnapshot): boolean {
  return left.dev === right.dev
    && (left.ino === 0 && right.ino === 0 ? true : left.ino === right.ino)
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.record?.nonce === right.record?.nonce;
}

function isLockStale(
  snapshot: LockSnapshot,
  nowMs: number,
  staleMs: number,
  isPidAlive: (pid: number) => boolean
): boolean {
  if (nowMs - snapshot.mtimeMs >= staleMs) return true;
  if (snapshot.record !== undefined && snapshot.record.pid !== process.pid && !isPidAlive(snapshot.record.pid)) {
    return true;
  }
  return false;
}

async function readLockSnapshotAsync(lockPath: string): Promise<LockSnapshot | undefined> {
  try {
    const info = await lstat(lockPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_LOCK_RECORD_BYTES) {
      return { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, record: undefined };
    }
    const raw = await readFile(lockPath, "utf8").catch(() => "");
    return {
      dev: info.dev,
      ino: info.ino,
      size: info.size,
      mtimeMs: info.mtimeMs,
      record: parseLockRecord(raw)
    };
  } catch {
    return undefined;
  }
}

function readLockSnapshotSync(lockPath: string): LockSnapshot | undefined {
  try {
    const info = lstatSync(lockPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_LOCK_RECORD_BYTES) {
      return { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, record: undefined };
    }
    let raw = "";
    try {
      raw = readFileSync(lockPath, "utf8");
    } catch {
      raw = "";
    }
    return {
      dev: info.dev,
      ino: info.ino,
      size: info.size,
      mtimeMs: info.mtimeMs,
      record: parseLockRecord(raw)
    };
  } catch {
    return undefined;
  }
}

async function quarantineStaleLockAsync(lockPath: string, expected: LockSnapshot): Promise<boolean> {
  const rechecked = await readLockSnapshotAsync(lockPath);
  if (rechecked === undefined || !sameSnapshot(expected, rechecked)) return false;
  const quarantined = `${lockPath}.stale.${randomBytes(6).toString("hex")}`;
  try {
    await rename(lockPath, quarantined);
  } catch {
    return false;
  }
  await unlink(quarantined).catch(() => undefined);
  return true;
}

function quarantineStaleLockSync(lockPath: string, expected: LockSnapshot): boolean {
  const rechecked = readLockSnapshotSync(lockPath);
  if (rechecked === undefined || !sameSnapshot(expected, rechecked)) return false;
  const quarantined = `${lockPath}.stale.${randomBytes(6).toString("hex")}`;
  try {
    renameSync(lockPath, quarantined);
  } catch {
    return false;
  }
  try {
    unlinkSync(quarantined);
  } catch {
    // Best-effort cleanup of quarantined stale lock file.
  }
  return true;
}

async function releaseOwnedLockAsync(lockPath: string, ownNonce: string): Promise<void> {
  try {
    const snapshot = await readLockSnapshotAsync(lockPath);
    if (snapshot?.record?.nonce !== ownNonce) return;
    await unlink(lockPath);
  } catch (error) {
    if (!isMissingError(error)) {
      // Best-effort release; heartbeat has already stopped.
    }
  }
}

function releaseOwnedLockSync(lockPath: string, ownNonce: string): void {
  try {
    const snapshot = readLockSnapshotSync(lockPath);
    if (snapshot?.record?.nonce !== ownNonce) return;
    unlinkSync(lockPath);
  } catch (error) {
    if (!isMissingError(error)) {
      // Best-effort release; heartbeat has already stopped.
    }
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Atomic cross-process `.lock` file mutex (`open(..., 'wx')`) with a 2-second
 * heartbeat and 10-second stale / dead-PID quarantine takeover.
 */
export async function withCrossProcessFileLock<T>(
  lockPath: string,
  options: CrossProcessFileLockOptions,
  task: (status: CrossProcessFileLockStatus) => Promise<T>
): Promise<T> {
  const now = options.now ?? Date.now;
  const waitMs = Math.max(0, options.waitMs ?? DEFAULT_CROSS_PROCESS_LOCK_WAIT_MS);
  const staleMs = Math.max(100, options.staleMs ?? DEFAULT_CROSS_PROCESS_LOCK_STALE_MS);
  const heartbeatMs = Math.max(50, options.heartbeatMs ?? DEFAULT_CROSS_PROCESS_LOCK_HEARTBEAT_MS);
  const retryMs = Math.max(5, options.retryMs ?? DEFAULT_RETRY_MS);
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const deadline = now() + waitMs;

  let held = false;
  let reason: "busy" | "unavailable" = "unavailable";
  let ownNonce: string | undefined;
  let takeovers = 0;

  try {
    await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  } catch {
    options.signal?.throwIfAborted();
    options.beforeAttempt?.();
    return task({ held: false, reason: "unavailable" });
  }

  for (;;) {
    options.signal?.throwIfAborted();
    options.beforeAttempt?.();
    const nonce = randomBytes(16).toString("hex");
    const payload = JSON.stringify({
      pid: process.pid,
      nonce,
      startedAt: now(),
      label: options.label
    } satisfies LockFileRecord);
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(payload, "utf8");
      } finally {
        await handle.close();
      }
      ownNonce = nonce;
      held = true;
      break;
    } catch (error) {
      if (!isContentionError(error)) {
        reason = "unavailable";
        break;
      }
      if (takeovers < MAX_TAKEOVERS) {
        const snapshot = await readLockSnapshotAsync(lockPath);
        if (snapshot !== undefined && isLockStale(snapshot, now(), staleMs, isPidAlive)) {
          options.signal?.throwIfAborted();
          options.beforeAttempt?.();
          takeovers += 1;
          if (await quarantineStaleLockAsync(lockPath, snapshot)) {
            continue;
          }
        }
      }
      if (now() >= deadline) {
        reason = "busy";
        break;
      }
      await delay(retryMs, options.signal);
    }
  }

  const heartbeat = held && ownNonce !== undefined
    ? setInterval(() => {
      const stamp = new Date(now());
      void utimes(lockPath, stamp, stamp).catch(() => undefined);
    }, heartbeatMs)
    : undefined;
  heartbeat?.unref?.();

  try {
    options.signal?.throwIfAborted();
    options.beforeAttempt?.();
    return await task(held ? { held: true } : { held: false, reason });
  } finally {
    if (heartbeat !== undefined) clearInterval(heartbeat);
    if (held && ownNonce !== undefined) {
      await releaseOwnedLockAsync(lockPath, ownNonce);
    }
  }
}

/**
 * Synchronous fail-fast sorted multi-path cross-process `.lock` acquisition
 * with heartbeat and dead-PID / stale quarantine takeover.
 */
export function acquireCrossProcessFileLocksSync(
  lockPaths: readonly string[],
  options: SyncCrossProcessLockOptions = {}
): { readonly isHeld: () => boolean; readonly release: () => void } | undefined {
  const sorted = [...new Set(lockPaths)].sort((left, right) => left.localeCompare(right, "en"));
  if (sorted.length === 0) return { isHeld: () => true, release: () => undefined };

  const now = options.now ?? Date.now;
  const staleMs = Math.max(100, options.staleMs ?? DEFAULT_CROSS_PROCESS_LOCK_STALE_MS);
  const heartbeatMs = Math.max(50, options.heartbeatMs ?? DEFAULT_CROSS_PROCESS_LOCK_HEARTBEAT_MS);
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const acquired: Array<{ readonly path: string; readonly nonce: string }> = [];

  const rollback = (): void => {
    for (let index = acquired.length - 1; index >= 0; index -= 1) {
      const entry = acquired[index]!;
      releaseOwnedLockSync(entry.path, entry.nonce);
    }
    acquired.length = 0;
  };

  for (const lockPath of sorted) {
    try {
      mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
    } catch {
      rollback();
      return undefined;
    }

    let acquiredPath = false;
    for (let attempt = 0; attempt <= MAX_TAKEOVERS; attempt += 1) {
      const nonce = randomBytes(16).toString("hex");
      const payload = JSON.stringify({
        pid: process.pid,
        nonce,
        startedAt: now(),
          label: options.label ?? "skill-mutation"
      } satisfies LockFileRecord);
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        try {
          writeSync(fd, payload, undefined, "utf8");
        } finally {
          closeSync(fd);
        }
        acquired.push({ path: lockPath, nonce });
        acquiredPath = true;
        break;
      } catch (error) {
        if (!isContentionError(error)) {
          rollback();
          return undefined;
        }
        if (attempt < MAX_TAKEOVERS) {
          const snapshot = readLockSnapshotSync(lockPath);
          // A suspended live owner can resume with an open transaction.
          // Age only reclaims incomplete lock records. Valid records require a dead owner.
          const abandoned = snapshot !== undefined && (snapshot.record === undefined
            ? now() - snapshot.mtimeMs >= staleMs : !isPidAlive(snapshot.record.pid));
          if (snapshot !== undefined && abandoned && quarantineStaleLockSync(lockPath, snapshot)) continue;
        }
        break;
      }
    }

    if (!acquiredPath) {
      rollback();
      return undefined;
    }
  }

  let released = false;
  const isHeld = () => !released && acquired.every(entry => readLockSnapshotSync(entry.path)?.record?.nonce === entry.nonce);
  if (!isHeld()) {
    rollback();
    return undefined;
  }
  const heartbeat = setInterval(() => {
    if (!isHeld()) {
      clearInterval(heartbeat);
      return;
    }
    const stamp = new Date(now());
    for (const entry of acquired) {
      try {
        utimesSync(entry.path, stamp, stamp);
      } catch {
        // Best-effort heartbeat refresh.
      }
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  return {
    isHeld,
    release: () => {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      rollback();
    }
  };
}
