import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, opendir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { redactSecrets } from "@joko/core";

export interface HelpFeedbackInput {
  readonly requestId: string;
  readonly question: string;
  readonly answer: string;
  readonly title: string;
  readonly body: string;
  readonly locale: string;
}

interface RecordValue {
  readonly format: 1;
  readonly ownerId: string;
  readonly id: string;
  readonly createdAt: string;
  readonly input: HelpFeedbackInput;
}

export const HELP_LOCALES = new Set(["zh-CN", "zh-TW", "en", "ja", "ko"]);
const DRAFT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const MAX_DRAFT_BYTES = 768 * 1024;
const MAX_DRAFTS = 512;
const MAX_STORAGE_BYTES = 64 * 1024 * 1024;

export class HelpFeedbackCapacityError extends Error {
  constructor() { super("Local help feedback storage has reached its limit."); }
}

export function validateHelpFeedback(input: HelpFeedbackInput): HelpFeedbackInput {
  if (!DRAFT_ID.test(input.requestId)
    || !HELP_LOCALES.has(input.locale)
    || typeof input.question !== "string" || !input.question.trim() || input.question.length > 24_000
    || typeof input.answer !== "string" || input.answer.length > 24_000
    || typeof input.title !== "string" || !input.title.trim() || input.title.length > 1_000
    || typeof input.body !== "string" || input.body.length > 64_000) throw new RangeError("Help feedback input is invalid.");
  return { requestId: input.requestId.toLowerCase(), question: input.question, answer: input.answer,
    title: input.title, body: input.body, locale: input.locale };
}

/** Private immutable drafts; no Event, Operation, Session, diagnostics or remote publication. */
export class HelpFeedbackStore {
  #tail: Promise<unknown> = Promise.resolve();
  constructor(readonly directory: string, private readonly redact: (value: string) => string = value => value) {}

  async create(ownerId: string, raw: HelpFeedbackInput, assertCurrent: () => void): Promise<string> {
    const validated = validateHelpFeedback(raw);
    const effect = this.#tail.then(async () => {
      assertCurrent();
      const input = this.#redacted(validated);
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const path = join(this.directory, `${input.requestId}.json`);
      const stored = await this.#read(path);
      assertCurrent();
      if (stored !== undefined) {
        let value: RecordValue;
        try { value = JSON.parse(stored) as RecordValue; }
        catch { throw new Error("Help feedback storage is unavailable."); }
        if (!value || Object.keys(value).sort().join(",") !== "createdAt,format,id,input,ownerId"
          || value.format !== 1 || value.ownerId !== ownerId || typeof value.id !== "string"
          || typeof value.createdAt !== "string" || JSON.stringify(this.#redacted(validateHelpFeedback(value.input))) !== JSON.stringify(input)) {
          throw new Error("Help feedback request identity cannot be reused.");
        }
        if (JSON.stringify(value.input) !== JSON.stringify(input)) {
          const bytes = Buffer.from(JSON.stringify({ ...value, input }));
          if (bytes.length > MAX_DRAFT_BYTES) throw new HelpFeedbackCapacityError();
          await this.#write(path, bytes, assertCurrent);
        }
        return value.id;
      }
      const value: RecordValue = { format: 1, ownerId, id: randomUUID(), createdAt: new Date().toISOString(), input };
      const bytes = Buffer.from(JSON.stringify(value));
      if (bytes.length > MAX_DRAFT_BYTES) throw new HelpFeedbackCapacityError();
      await this.#requireCapacity(bytes.length, assertCurrent);
      await this.#write(path, bytes, assertCurrent);
      return value.id;
    });
    this.#tail = effect.catch(() => undefined);
    return effect;
  }

  #redacted(input: HelpFeedbackInput): HelpFeedbackInput {
    const safe = (value: string, limit: number) => {
      const redacted = redactSecrets(this.redact(value));
      return redacted.length <= limit ? redacted : redacted.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
    };
    return { ...input, question: safe(input.question, 24_000), answer: safe(input.answer, 24_000),
      title: safe(input.title, 1_000), body: safe(input.body, 64_000) };
  }

  async #read(path: string): Promise<string | undefined> {
    const info = await lstat(path).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (!info) return undefined;
    if (!info.isFile() || info.size > MAX_DRAFT_BYTES) throw new Error("Help feedback storage is unavailable.");
    const handle = await open(path, "r");
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino || current.size > MAX_DRAFT_BYTES) {
        throw new Error("Help feedback storage changed.");
      }
      const bytes = Buffer.alloc(current.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset !== current.size) throw new Error("Help feedback storage changed.");
      return bytes.toString("utf8", 0, offset);
    } finally { await handle.close(); }
  }

  async #requireCapacity(size: number, assertCurrent: () => void): Promise<void> {
    let remainingDrafts = MAX_DRAFTS - 1;
    let remainingBytes = MAX_STORAGE_BYTES - size;
    for await (const entry of await opendir(this.directory)) {
      assertCurrent();
      if (!entry.isFile() || !DRAFT_ID.test(entry.name.slice(0, 36)) || !entry.name.slice(36).startsWith(".json")) continue;
      const current = await lstat(join(this.directory, entry.name)).catch(error => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      if (!current?.isFile()) continue;
      remainingBytes -= current.size;
      if (--remainingDrafts < 0 || remainingBytes < 0) throw new HelpFeedbackCapacityError();
    }
  }

  async #write(path: string, bytes: Uint8Array, assertCurrent: () => void): Promise<void> {
    const temporary = `${path}.tmp-${randomUUID()}`;
    try {
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
      assertCurrent();
      await rename(temporary, path);
      assertCurrent();
    } finally { await rm(temporary, { force: true }); }
  }
}
