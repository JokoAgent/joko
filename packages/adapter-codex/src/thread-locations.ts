import { randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import * as fsp from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface CodexThreadLocation {
  readonly threadId: string;
  readonly path: string;
  readonly sqliteHome?: string;
}

export interface CodexThreadLocationRecovery {
  locate(threadId: string): Promise<CodexThreadLocation | undefined>;
  check(): void;
  checkDirectory(): void;
  checkPath?(value: CodexThreadLocation): void;
}

export interface CodexThreadStorageLocation {
  readonly historyHome: string;
  readonly sqliteHome: string;
  readonly rolloutPath?: string;
}

export class DamagedCodexThreadLocationError extends Error {
  constructor(readonly contents: Buffer, options?: ErrorOptions) {
    super(
      "The Codex history location index is damaged. Joko could not safely rebuild it from the original history.",
      options,
    );
    this.name = "DamagedCodexThreadLocationError";
  }
}

const THREAD_ID_RE = /^[a-zA-Z0-9-]{1,100}$/u;
const STATE_DB_RE = /^state_(\d+)\.sqlite$/iu;
const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 3_000;
const ROLLOUT_TAIL_MAX_BYTES = 2 * 1024 * 1024;
const ROLLOUT_HEAD_MAX_BYTES = 64 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isInsideDirectory(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function withLocationLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  const token = `${process.pid}:${randomUUID()}`;
  let acquired = false;
  for (;;) {
    try {
      await fsp.writeFile(lockPath, token, { flag: "wx", mode: 0o600 });
      acquired = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const stats = await fsp.stat(lockPath);
        if (Date.now() - stats.mtimeMs > LOCK_STALE_MS) {
          await fsp.rm(lockPath, { force: true }).catch(() => undefined);
          continue;
        }
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === "ENOENT") continue;
      }
      if (Date.now() >= deadline) throw new Error("Codex history location is busy.");
      await new Promise<void>(resolve => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
  try {
    return await fn();
  } finally {
    if (acquired) await fsp.rm(lockPath, { force: true }).catch(() => undefined);
  }
}

export function historyHomeForRollout(rollout: string): string {
  for (let dir = path.dirname(rollout); path.dirname(dir) !== dir; dir = path.dirname(dir)) {
    if (["sessions", "archived_sessions"].includes(path.basename(dir))) return path.dirname(dir);
  }
  throw new Error("Codex history storage is unavailable.");
}

export class CodexThreadLocations {
  constructor(
    private readonly directory: string,
    private readonly repairRollout?: (threadId: string, rolloutPath: string, sqliteHome: string) => string | Promise<string>,
    private readonly recovery?: CodexThreadLocationRecovery,
  ) {}

  private async prepareLocation(value: CodexThreadLocation): Promise<CodexThreadLocation> {
    if (!this.repairRollout) return value;
    const sqliteHome = value.sqliteHome ?? historyHomeForRollout(value.path);
    const repaired = await this.repairRollout(value.threadId, value.path, sqliteHome);
    const current = await this.readLocation(value.threadId);
    if (current?.path !== value.path || current.sqliteHome !== value.sqliteHome) {
      throw new Error("Codex thread location changed during history repair.");
    }
    return { ...value, path: repaired };
  }

  private file(threadId: string): string {
    if (!THREAD_ID_RE.test(threadId)) throw new Error("Invalid Codex thread id.");
    return path.join(this.directory, `${threadId}.json`);
  }

  private async readLocation(threadId: string): Promise<CodexThreadLocation | undefined> {
    let raw: Buffer;
    try {
      const file = this.file(threadId);
      const stat = await fsp.lstat(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024) throw new Error("Invalid Codex history location file.");
      raw = await fsp.readFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw.toString("utf8"));
    } catch (cause) {
      throw new DamagedCodexThreadLocationError(raw, { cause });
    }
    if (isRecord(value) && typeof value["threadId"] === "string" && value["threadId"] !== threadId) {
      throw new Error("The Codex history location index is damaged. It points to a different thread.");
    }
    if (
      !isRecord(value)
      || value["threadId"] !== threadId
      || typeof value["path"] !== "string"
      || !path.isAbsolute(value["path"])
      || (value["sqliteHome"] !== undefined
        && (typeof value["sqliteHome"] !== "string" || !path.isAbsolute(value["sqliteHome"])))
    ) {
      throw new DamagedCodexThreadLocationError(raw);
    }
    const location = {
      threadId,
      path: value["path"],
      ...(typeof value["sqliteHome"] === "string" ? { sqliteHome: value["sqliteHome"] } : {}),
    };
    this.recovery?.checkPath?.(location);
    return location;
  }

  private async readForResume(threadId: string): Promise<CodexThreadLocation | undefined> {
    try {
      return await this.readLocation(threadId);
    } catch (error) {
      if (!(error instanceof DamagedCodexThreadLocationError) || !this.recovery) throw error;
      try {
        this.recovery.checkDirectory();
        const location = await this.recovery.locate(threadId);
        if (!location) throw error;
        this.recovery.check();
        await this.writeLocation(location, error);
        return location;
      } catch (cause) {
        if (cause === error) throw error;
        throw new DamagedCodexThreadLocationError(error.contents, { cause });
      }
    }
  }

  private async rolloutExists(rollout: string): Promise<boolean> {
    try {
      const stat = await fsp.lstat(rollout);
      if (!stat.isFile()) throw new Error("Codex thread history is unavailable.");
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async read(threadId: string): Promise<string | undefined> {
    const value = await this.readLocation(threadId);
    if (!value) return undefined;
    if (!await this.rolloutExists(value.path)) throw new Error("Codex thread history is unavailable.");
    return value.path;
  }

  async prepareResume(
    threadId: string,
    prepareLegacy: (threadId: string) => Promise<string | undefined>,
  ): Promise<string | undefined> {
    const value = await this.readForResume(threadId);
    this.recovery?.check();
    const rollout = value
      ? await this.rolloutExists(value.path) ? (await this.prepareLocation(value)).path : undefined
      : await prepareLegacy(threadId);
    this.recovery?.check();
    return rollout;
  }

  async readStorage(
    threadId: string,
    legacy?: { readonly home: string; readonly prepare: (threadId: string) => Promise<string | undefined> },
  ): Promise<CodexThreadStorageLocation | undefined> {
    let value = legacy ? await this.readForResume(threadId) : await this.readLocation(threadId);
    if (!value) {
      const legacyRollout = await legacy?.prepare(threadId);
      if (!legacy || !legacyRollout) return undefined;
      await this.record(threadId, legacyRollout, legacy.home);
      return {
        historyHome: historyHomeForRollout(legacyRollout),
        sqliteHome: legacy.home,
        rolloutPath: legacyRollout,
      };
    }
    if (legacy) value = await this.prepareLocation(value);
    const historyHome = historyHomeForRollout(value.path);
    return {
      historyHome,
      sqliteHome: value.sqliteHome ?? historyHome,
      rolloutPath: value.path,
    };
  }

  async record(threadId: string, rolloutPath: string, sqliteHome?: string): Promise<void> {
    if (!path.isAbsolute(rolloutPath)) throw new Error("Invalid Codex rollout path.");
    await this.writeLocation({
      threadId,
      path: rolloutPath,
      ...(sqliteHome === undefined ? {} : { sqliteHome }),
    });
  }

  private async writeLocation(value: CodexThreadLocation, expected?: DamagedCodexThreadLocationError): Promise<void> {
    const file = this.file(value.threadId);
    if (expected) this.recovery?.checkDirectory();
    await fsp.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await fsp.writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx", flush: true });
      await withLocationLock(`${file}.lock`, async () => {
        if (expected) {
          const verified = await this.recovery?.locate(value.threadId);
          if (
            verified?.path !== value.path
            || verified.sqliteHome !== value.sqliteHome
            || !(await fsp.lstat(file)).isFile()
            || !(await fsp.readFile(file)).equals(expected.contents)
          ) {
            throw new Error("Codex thread location changed during history repair.");
          }
        }
        this.recovery?.check();
        if (expected) this.recovery?.checkDirectory();
        renameSync(temporary, file);
      });
    } finally {
      await fsp.rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}

export async function readFirstRolloutLine(file: string): Promise<string | undefined> {
  const handle = await fsp.open(file, "r");
  try {
    const buffer = Buffer.alloc(ROLLOUT_HEAD_MAX_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead <= 0) return undefined;
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const newline = text.indexOf("\n");
    return (newline === -1 ? text : text.slice(0, newline)).replace(/\r$/u, "");
  } finally {
    await handle.close();
  }
}

export async function matchesCompletedCodexTurn(file: string, turnId: string): Promise<boolean> {
  const handle = await fsp.open(file, "r");
  try {
    const stats = await handle.stat({ bigint: true });
    if (stats.size <= 0n || stats.size > BigInt(Number.MAX_SAFE_INTEGER)) return false;
    const size = Number(stats.size);
    const length = Math.min(size, ROLLOUT_TAIL_MAX_BYTES);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    if (bytesRead !== length) return false;
    const lines = buffer.toString("utf8").trimEnd().split("\n");
    if (length < size) lines.shift();
    for (const line of lines.reverse()) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry: unknown;
      try { entry = JSON.parse(trimmed); } catch { return false; }
      if (!isRecord(entry) || !isRecord(entry["payload"])) continue;
      if (entry["type"] === "turn_context") return false;
      if (entry["type"] === "event_msg") {
        if (entry["payload"]["type"] === "task_complete") return entry["payload"]["turn_id"] === turnId;
        if (entry["payload"]["type"] === "task_started" || entry["payload"]["type"] === "turn_aborted") return false;
      }
    }
    return false;
  } finally {
    await handle.close();
  }
}

function queryThreadRolloutPath(dbPath: string, threadId: string): string | undefined {
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    database.exec("PRAGMA query_only = ON");
    const rows = database.prepare('SELECT rollout_path FROM threads WHERE id = ? LIMIT 2').all(threadId);
    if (!rows.length) return undefined;
    if (rows.length !== 1 || typeof rows[0]!["rollout_path"] !== "string") throw new Error("Ambiguous Codex history.");
    return rows[0]!["rollout_path"];
  } finally {
    database.close();
  }
}

export interface LocateDamagedCodexIndexOptions {
  readonly threadId: string;
  readonly accountsDirectory: string;
  readonly sharedHome?: string;
  readonly expectedTurnId?: string;
  readonly expectedWorkspace?: string;
  readonly isCurrent?: () => boolean;
}

/**
 * Recover a damaged Codex thread-location index by scanning all canonical
 * account slot homes (plus optional shared home), verifying SQLite ownership,
 * rollout confinement, session_meta identity, and optional last completed turn.
 */
export async function locateDamagedCodexThreadIndex(
  options: LocateDamagedCodexIndexOptions,
): Promise<CodexThreadLocation | undefined> {
  if (!THREAD_ID_RE.test(options.threadId)) return undefined;
  if (options.isCurrent && !options.isCurrent()) return undefined;

  const accountEntries = await fsp.readdir(options.accountsDirectory, { withFileTypes: true });
  if (accountEntries.length > 256 || accountEntries.some(entry => entry.isSymbolicLink())) return undefined;
  const homes = accountEntries
    .filter(entry => entry.isDirectory() && entry.name !== "thread-index")
    .map(entry => path.join(options.accountsDirectory, entry.name));
  if (options.sharedHome) homes.push(options.sharedHome);

  let candidate: CodexThreadLocation | undefined;
  for (const home of homes) {
    if (options.isCurrent && !options.isCurrent()) return undefined;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fsp.readdir(home, { withFileTypes: true });
    } catch (error) {
      if (options.sharedHome && samePath(home, options.sharedHome) && (error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw error;
    }
    const states = entries
      .filter(entry => STATE_DB_RE.test(entry.name))
      .sort((a, b) => Number(STATE_DB_RE.exec(b.name)![1]) - Number(STATE_DB_RE.exec(a.name)![1]));
    if (states.length === 0) continue;
    if (!states[0]!.isFile() || !samePath(await fsp.realpath(home), home)) return undefined;
    const databasePath = path.join(home, states[0]!.name);
    const databaseStat = await fsp.lstat(databasePath);
    if (!databaseStat.isFile() || databaseStat.nlink !== 1 || !samePath(await fsp.realpath(databasePath), databasePath)) return undefined;

    const rolloutPath = queryThreadRolloutPath(databasePath, options.threadId);
    if (rolloutPath === undefined) continue;
    const normalizedFile = path.resolve(rolloutPath);
    if (candidate !== undefined || !path.isAbsolute(rolloutPath)) return undefined;

    let historyHome: string;
    try { historyHome = historyHomeForRollout(normalizedFile); } catch { return undefined; }
    if (!homes.some(known => samePath(known, historyHome)) || !isInsideDirectory(historyHome, normalizedFile)) {
      return undefined;
    }

    let fileStats: import("node:fs").Stats;
    try { fileStats = await fsp.lstat(normalizedFile); } catch { return undefined; }
    if (!fileStats.isFile() || fileStats.nlink !== 1 || fileStats.size <= 0 || !samePath(await fsp.realpath(normalizedFile), normalizedFile)) {
      return undefined;
    }

    const firstLine = await readFirstRolloutLine(normalizedFile);
    if (!firstLine) return undefined;
    let meta: unknown;
    try { meta = JSON.parse(firstLine); } catch { return undefined; }
    if (!isRecord(meta) || meta["type"] !== "session_meta" || !isRecord(meta["payload"]) || meta["payload"]["id"] !== options.threadId) {
      return undefined;
    }
    if (options.expectedWorkspace !== undefined) {
      const cwd = meta["payload"]["cwd"];
      if (typeof cwd !== "string" || !path.isAbsolute(cwd) || !samePath(cwd, options.expectedWorkspace)) return undefined;
    }
    if (options.expectedTurnId !== undefined && !await matchesCompletedCodexTurn(normalizedFile, options.expectedTurnId)) {
      return undefined;
    }
    candidate = { threadId: options.threadId, path: normalizedFile, sqliteHome: home };
  }

  if (options.isCurrent && !options.isCurrent()) return undefined;
  return candidate;
}
