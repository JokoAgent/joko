import { createHash, randomUUID } from "node:crypto";
import { linkSync, lstatSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OperationalStore } from "@joko/store";

function readOptional(path: string) {
  try { return readFileSync(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

function settings(raw: string | undefined, strict = false): Record<string, unknown> {
  const parsed: unknown = raw === undefined ? {} : JSON.parse(raw);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  if (strict) throw new Error("The local settings profile is invalid.");
  return {};
}

function replace(path: string, text: string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

function fileIdentity(path: string) {
  try {
    const info = statSync(path, { bigint: true });
    return [info.dev, info.ino, info.size, info.mtimeNs].join("/");
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

function digest(content: string) { return createHash("sha256").update(content).digest("hex"); }

/** The profile file is authoritative. The journal only covers the boundary between publishing it and committing the v1 receipt. */
export class SetupProfileFile {
  readonly #path: string;
  readonly #journal: string;
  constructor(dataDirectory: string, name: string, readonly store: OperationalStore, readonly options?: { readonly maxBytes: number; readonly strictRoot: boolean }) {
    this.#path = join(dataDirectory, name);
    this.#journal = `${this.#path}.setup-pending`;
  }

  #read() {
    if (this.options) {
      try {
        const info = lstatSync(this.#path);
        if (!info.isFile() || info.size > this.options.maxBytes) throw new Error("The local settings file cannot be read.");
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return readOptional(this.#path);
  }

  read(): Record<string, unknown> {
    if (readOptional(this.#journal) !== undefined) throw new Error("The local setup receipt is pending.");
    return settings(this.#read(), this.options?.strictRoot);
  }

  revision(): string | undefined {
    if (readOptional(this.#journal) !== undefined) throw new Error("The local setup receipt is pending.");
    try {
      const info = lstatSync(this.#path, { bigint: true });
      if (!info.isFile() || this.options && info.size > BigInt(this.options.maxBytes)) throw new Error("The local settings file cannot be read.");
      return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/");
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  }

  /** Called inside the same immediate SQLite transaction as the authenticated Operation. */
  apply(operationId: string, patch: (fields: Record<string, unknown>) => Record<string, unknown> | undefined, selectedFields?: readonly string[]) {
    const counts = (written?: Record<string, unknown>) => {
      const appliedFields = written ? selectedFields?.filter(key => Object.hasOwn(written, key)).length ?? 1 : 0;
      return { appliedFields, retainedFields: (selectedFields?.length ?? 1) - appliedFields };
    };
    this.#settle();
    const previous = this.#read(), fields = settings(previous, this.options?.strictRoot), update = patch(fields);
    if (!update) return counts();
    const next = `${JSON.stringify({ ...fields, ...update }, undefined, 2)}\n`;
    if (this.options && Buffer.byteLength(next) > this.options.maxBytes) throw new Error("The local settings file is too large.");
    const staged = `${this.#path}.setup-staged`;
    try {
      replace(staged, next);
      replace(this.#journal, JSON.stringify({ operationId, previous: previous ?? null, identity: fileIdentity(staged), digest: digest(next) }));
      if (previous === undefined) {
        // Exclusive publication preserves a setting created after the preview, including by a local editor.
        try { linkSync(staged, this.#path); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST" && !patch(settings(this.#read(), this.options?.strictRoot))) return counts();
          throw error;
        }
      } else {
        const latest = this.#read();
        if (!patch(settings(latest, this.options?.strictRoot))) return counts();
        if (latest !== previous) throw new Error("The local settings changed during setup.");
        renameSync(staged, this.#path);
      }
      return counts(update);
    } finally { rmSync(staged, { force: true }); }
  }

  /** Also settles an interrupted publication at service startup before the SessionHost opens. */
  recover(): void {
    if (readOptional(this.#journal) === undefined) return;
    this.store.transaction(() => this.#settle());
  }

  #settle(): void {
    const raw = readOptional(this.#journal);
    if (raw === undefined) return;
    const marker = settings(raw);
    const { operationId, previous, identity } = marker;
    if (typeof operationId !== "string" || typeof identity !== "string" || typeof marker["digest"] !== "string"
      || (previous !== null && typeof previous !== "string")) {
      throw new Error("The local setup receipt is unreadable.");
    }
    if (this.store.findOperation(operationId)?.status !== "completed" && fileIdentity(this.#path) === identity
      && digest(readOptional(this.#path) ?? "") === marker["digest"]) {
      if (previous === null) rmSync(this.#path);
      else replace(this.#path, previous);
    }
    rmSync(this.#journal);
    rmSync(`${this.#path}.setup-staged`, { force: true });
  }
}
