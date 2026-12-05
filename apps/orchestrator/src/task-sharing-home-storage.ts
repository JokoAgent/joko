import { createReadStream } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const ARCHIVE_NAME = "settled-task-sharing-actions.sqlite";

/** Durable receipts and unresolved submissions outside the Home directory snapshot. */
export class TaskSharingHomeReceipts {
  private constructor(private readonly database: DatabaseSync) {}

  static async open(directory: string, serverId: string, createIfMissing: boolean): Promise<TaskSharingHomeReceipts | undefined> {
    const path = join(directory, ARCHIVE_NAME);
    let info = await lstat(path).catch(missing);
    if (!info) {
      if (!createIfMissing) return undefined;
      const file = await open(path, "wx", 0o600);
      await file.close();
      info = await lstat(path);
    }
    if (!info.isFile() || info.nlink !== 1 || process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      throw new Error("The shared task receipt archive must be a private regular file.");
    }
    const database = new DatabaseSync(path, { allowExtension: false, defensive: true });
    const archive = new TaskSharingHomeReceipts(database);
    try {
      database.exec("PRAGMA trusted_schema = OFF");
      archive.transaction(() => {
        database.exec(`
          CREATE TABLE IF NOT EXISTS home (id INTEGER PRIMARY KEY CHECK (id = 1), server_id TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS actions (operation_id TEXT PRIMARY KEY, receipt TEXT NOT NULL) WITHOUT ROWID;
          CREATE TABLE IF NOT EXISTS join_intents (operation_id TEXT NOT NULL UNIQUE, receipt TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS closed_joins (join_id TEXT NOT NULL UNIQUE, membership TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS pending_writes (
            join_id TEXT NOT NULL, operation_id TEXT NOT NULL, request_digest TEXT NOT NULL,
            PRIMARY KEY (join_id, operation_id)
          ) WITHOUT ROWID;
        `);
        database.prepare("INSERT OR IGNORE INTO home (id, server_id) VALUES (1, ?)").run(serverId);
        if (database.prepare("SELECT server_id FROM home WHERE id = 1").get()?.server_id !== serverId) {
          throw new Error("The shared task receipt archive belongs to another Home.");
        }
      });
      return archive;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  find(operationId: string): string | undefined {
    const row = this.database.prepare("SELECT receipt FROM actions WHERE operation_id = ?").get(operationId);
    return typeof row?.receipt === "string" ? row.receipt : undefined;
  }

  add(operationId: string, receipt: string): void {
    const result = this.database.prepare("INSERT OR IGNORE INTO actions (operation_id, receipt) VALUES (?, ?)").run(operationId, receipt);
    if ((result.changes === 0 || result.changes === 0n) && this.find(operationId) !== receipt) {
      throw new Error("The settled shared task receipt changed.");
    }
  }

  findJoinIntent(operationId: string): string | undefined {
    const row = this.database.prepare("SELECT receipt FROM join_intents WHERE operation_id = ?").get(operationId);
    return typeof row?.receipt === "string" ? row.receipt : undefined;
  }

  *joinIntents(): Iterable<string> {
    for (const row of this.database.prepare("SELECT receipt FROM join_intents ORDER BY rowid").iterate()) {
      if (typeof row.receipt !== "string") throw new Error("The archived join receipt is invalid.");
      yield row.receipt;
    }
  }

  addJoinIntent(operationId: string, receipt: string): void {
    const result = this.database.prepare("INSERT OR IGNORE INTO join_intents (operation_id, receipt) VALUES (?, ?)").run(operationId, receipt);
    if ((result.changes === 0 || result.changes === 0n) && this.findJoinIntent(operationId) !== receipt) {
      throw new Error("The settled shared task join receipt changed.");
    }
  }

  findClosedJoin(joinId: string): string | undefined {
    const row = this.database.prepare("SELECT membership FROM closed_joins WHERE join_id = ?").get(joinId);
    return typeof row?.membership === "string" ? row.membership : undefined;
  }

  *closedJoins(): Iterable<string> {
    for (const row of this.database.prepare("SELECT membership FROM closed_joins ORDER BY rowid").iterate()) {
      if (typeof row.membership !== "string") throw new Error("The archived task membership is invalid.");
      yield row.membership;
    }
  }

  saveClosedJoin(joinId: string, membership: string): void {
    this.database.prepare(`INSERT INTO closed_joins (join_id, membership) VALUES (?, ?)
      ON CONFLICT (join_id) DO UPDATE SET membership = excluded.membership`).run(joinId, membership);
  }

  writeDigest(joinId: string, operationId: string): string | undefined {
    const row = this.database.prepare("SELECT request_digest FROM pending_writes WHERE join_id = ? AND operation_id = ?").get(joinId, operationId);
    return typeof row?.request_digest === "string" ? row.request_digest : undefined;
  }

  reserveWrite(joinId: string, operationId: string, requestDigest: string): boolean {
    const result = this.database.prepare(`
      INSERT OR IGNORE INTO pending_writes (join_id, operation_id, request_digest) VALUES (?, ?, ?)
    `).run(joinId, operationId, requestDigest);
    return result.changes === 1 || result.changes === 1n;
  }

  restoreWrite(joinId: string, operationId: string, requestDigest: string): void {
    if (!this.reserveWrite(joinId, operationId, requestDigest) && this.writeDigest(joinId, operationId) !== requestDigest) {
      throw new Error("The shared task write receipt changed.");
    }
  }

  settleWrite(joinId: string, operationId: string, requestDigest: string): void {
    this.database.prepare("DELETE FROM pending_writes WHERE join_id = ? AND operation_id = ? AND request_digest = ?")
      .run(joinId, operationId, requestDigest);
  }

  retireWrites(joinId: string): void {
    this.database.prepare("DELETE FROM pending_writes WHERE join_id = ?").run(joinId);
  }

  transaction<T>(work: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  /** Startup owns the archive exclusively while it reads the legacy file. */
  async importLegacy(work: () => Promise<void>): Promise<void> {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      await work();
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void { this.database.close(); }
}

export const HOME_RECORD_FIELDS = ["intents", "joined", "writes", "actions"] as const;
type LegacyList = typeof HOME_RECORD_FIELDS[number];
type HomeField = LegacyList | "format" | "serverId";
type HomeEntry = { readonly field: HomeField; readonly value: unknown };
type ParseState = "open" | "key" | "colon" | "field" | "first-entry" | "entry" | "item-end" | "field-end" | "done";
export const MAXIMUM_HOME_RECORD_BYTES = 16 * 1024 * 1024;
const whitespace = (value: string) => value === " " || value === "\n" || value === "\r" || value === "\t";

/** Stream legacy single-line JSON one directory entry at a time. */
export async function* readLegacyHomeEntries(path: string): AsyncGenerator<HomeEntry> {
  const parser = new LegacyHomeParser();
  for await (const chunk of createReadStream(path, { encoding: "utf8" })) yield* parser.feed(String(chunk));
  parser.finish();
}

class LegacyHomeParser {
  readonly #seen = new Set<HomeField>();
  #state: ParseState = "open";
  #field: HomeField | undefined;
  #token: { readonly kind: "key" | "field" | "entry"; readonly pieces: string[]; bytes: number } | undefined;
  #depth = 0;
  #quoted = false;
  #escape = false;

  *feed(chunk: string): Iterable<HomeEntry> {
    let start = 0;
    for (let index = 0; index < chunk.length;) {
      const char = chunk[index]!;
      if (this.#token) {
        if (!this.#quoted && this.#depth === 0 && (whitespace(char) || ",]}:".includes(char))) {
          this.#append(chunk.slice(start, index));
          const entry = this.#complete();
          if (entry) yield entry;
          continue;
        }
        this.#advanceToken(char);
      } else if (!whitespace(char) && this.#syntax(char)) {
        start = index;
        this.#advanceToken(char);
      }
      index++;
    }
    if (this.#token) this.#append(chunk.slice(start));
  }

  finish(): void {
    if (this.#state !== "done" || this.#token || this.#seen.size !== HOME_RECORD_FIELDS.length + 2) throw invalidLegacyHome();
  }

  #syntax(char: string): boolean {
    switch (this.#state) {
      case "open":
        if (char !== "{") throw invalidLegacyHome();
        this.#state = "key";
        break;
      case "key":
        if (char !== '"') throw invalidLegacyHome();
        this.#token = { kind: "key", pieces: [], bytes: 0 };
        return true;
      case "colon":
        if (char !== ":") throw invalidLegacyHome();
        this.#state = "field";
        break;
      case "field":
        if (this.#field === "format" || this.#field === "serverId") {
          this.#token = { kind: "field", pieces: [], bytes: 0 };
          return true;
        }
        if (char !== "[") throw invalidLegacyHome();
        this.#state = "first-entry";
        break;
      case "first-entry":
        if (char === "]") {
          this.#state = "field-end";
          break;
        }
        // A nonempty array starts with the same value as an entry after a comma.
        this.#state = "entry";
        return this.#syntax(char);
      case "entry":
        if (char !== "{" && char !== '"') throw invalidLegacyHome();
        this.#token = { kind: "entry", pieces: [], bytes: 0 };
        return true;
      case "item-end":
        if (char !== "," && char !== "]") throw invalidLegacyHome();
        this.#state = char === "," ? "entry" : "field-end";
        break;
      case "field-end":
        if (char !== "," && char !== "}") throw invalidLegacyHome();
        this.#state = char === "," ? "key" : "done";
        break;
      case "done":
        throw invalidLegacyHome();
    }
    return false;
  }

  #advanceToken(char: string): void {
    if (this.#quoted) {
      if (this.#escape) this.#escape = false;
      else if (char === "\\") this.#escape = true;
      else if (char === '"') this.#quoted = false;
    } else if (char === '"') this.#quoted = true;
    else if (char === "{" || char === "[") this.#depth++;
    else if (char === "}" || char === "]") this.#depth--;
    if (this.#depth < 0 || this.#depth > 64) throw invalidLegacyHome();
  }

  #append(text: string): void {
    const token = this.#token!;
    token.bytes += Buffer.byteLength(text);
    if (token.bytes > MAXIMUM_HOME_RECORD_BYTES) throw invalidLegacyHome();
    if (text) token.pieces.push(text);
  }

  #complete(): HomeEntry | undefined {
    const { kind, pieces } = this.#token!;
    this.#token = undefined;
    const value: unknown = JSON.parse(pieces.join(""));
    if (kind === "key") {
      if (value !== "format" && value !== "serverId" && !HOME_RECORD_FIELDS.includes(value as LegacyList)) throw invalidLegacyHome();
      const field = value as HomeField;
      if (this.#seen.has(field)) throw invalidLegacyHome();
      this.#seen.add(field);
      this.#field = field;
      this.#state = "colon";
      return undefined;
    }
    this.#state = kind === "field" ? "field-end" : "item-end";
    return { field: this.#field!, value };
  }
}

function missing(error: unknown): undefined {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
  return undefined;
}

function invalidLegacyHome(): Error { return new Error("The legacy shared task directory is invalid."); }
