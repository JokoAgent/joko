import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AgentImportError, MAX_SNAPSHOT_BYTES, createEnvironmentRedactor, createImportBudget,
  deserializeImportSnapshotAsync, fingerprint, parseGrokBotExportBuffer, previewImportRedactions,
  serializeImportSnapshotAsync, snapshotGrokBot,
  type AgentImportSource, type ImportSource, type SourceReaderDeps,
} from "@joko/agent-import";
import { GROK_BOT_EXPORT_CHUNK_BYTES, grokBotExportByteLimit, type RegisterGrokBotExportRequest } from "@joko/contracts";

interface Upload {
  owner: string;
  zip: boolean;
  bytes: Buffer;
  received: number;
  expires: number;
}

interface RegisteredSource {
  owner: string;
  expires: number;
  source: AgentImportSource;
  snapshotJson: string;
  size: number;
}

export class GrokBotExportRegistry {
  readonly #namespace = randomUUID();
  readonly #uploads = new Map<string, Upload>();
  readonly #sources = new Map<string, RegisteredSource>();

  constructor(private readonly now: () => number, private readonly ttl: number) {}

  #prune(): void {
    const now = this.now();
    for (const map of [this.#uploads, this.#sources]) {
      for (const [id, entry] of map) if (entry.expires <= now) map.delete(id);
    }
  }

  list(owner: string): AgentImportSource[] {
    this.#prune();
    return [...this.#sources.values()].filter(entry => entry.owner === owner).map(entry => entry.source);
  }

  async preview(id: string, owner: string, assertOwner: () => void) {
    this.#prune();
    const entry = this.#sources.get(id);
    if (!entry) return undefined;
    if (entry.owner !== owner) throw new AgentImportError("PREVIEW_EXPIRED");
    return deserializeImportSnapshotAsync(entry.snapshotJson, assertOwner);
  }

  async register(request: RegisterGrokBotExportRequest, owner: string, deps: SourceReaderDeps): Promise<AgentImportSource[]> {
    deps.assertOwner();
    this.#prune();
    const { uploadId, totalBytes, offset, chunk, zip } = request;
    if (!/^[A-Za-z0-9_-]{16,100}$/.test(uploadId) || !Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
      throw new AgentImportError("INVALID_SELECTION");
    }
    if (totalBytes > grokBotExportByteLimit(zip)) throw new AgentImportError("SOURCE_FILE_TOO_LARGE");
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= totalBytes || offset % GROK_BOT_EXPORT_CHUNK_BYTES !== 0 ||
      chunk.byteLength !== Math.min(GROK_BOT_EXPORT_CHUNK_BYTES, totalBytes - offset)) throw new AgentImportError("INVALID_SELECTION");

    let upload = this.#uploads.get(uploadId);
    if (!upload) {
      if (offset !== 0) throw new AgentImportError("PREVIEW_EXPIRED");
      if (this.#uploads.size >= 4) throw new AgentImportError("SOURCE_SNAPSHOT_TOO_LARGE");
      upload = { owner, zip, bytes: Buffer.alloc(totalBytes), received: 0, expires: this.now() + this.ttl };
      this.#uploads.set(uploadId, upload);
    }
    if (upload.owner !== owner) throw new AgentImportError("PREVIEW_EXPIRED");
    if (upload.received !== offset || upload.zip !== zip || upload.bytes.length !== totalBytes) throw new AgentImportError("SOURCE_CHANGED");
    upload.bytes.set(chunk, offset);
    upload.received += chunk.byteLength;
    upload.expires = this.now() + this.ttl;
    if (upload.received < totalBytes) return [];

    const current = () => {
      deps.assertOwner();
      if (this.#uploads.get(uploadId) !== upload || upload.expires <= this.now()) throw new AgentImportError("PREVIEW_EXPIRED");
    };
    try {
      const filename = zip ? "export.zip" : "export.json";
      const bots = await parseGrokBotExportBuffer(filename, upload.bytes, createImportBudget(undefined, current));
      current();
      const digest = createHash("sha256").update(upload.bytes).digest("hex");
      // Snapshot metadata requires absolute native paths. Uploaded content is never opened by path.
      const root = path.join(tmpdir(), "joko-grok-bot-upload");
      const staged = new Map<string, RegisteredSource>();
      const budget = createImportBudget(MAX_SNAPSHOT_BYTES, current);
      for (const bot of bots) {
        const source: ImportSource = { kind: "grok-bot", name: bot.name, agentId: `${digest}-${bot.key}`,
          root, workspace: root, configFile: path.join(root, filename) };
        const snapshot = await snapshotGrokBot(source, bot, { ...deps, assertOwner: current });
        const snapshotJson = await serializeImportSnapshotAsync(snapshot, current);
        const size = Buffer.byteLength(snapshotJson);
        budget.reserve(size);
        const id = fingerprint([this.#namespace, owner, source.agentId]);
        const name = createEnvironmentRedactor(previewImportRedactions(snapshot.items))(source.name);
        staged.set(id, { owner, expires: this.now() + this.ttl, source: { id, kind: "grok-bot", name }, snapshotJson, size });
      }
      this.#prune();
      current();
      let count = staged.size;
      for (const [id, entry] of this.#sources) {
        if (staged.has(id)) continue;
        count++;
        budget.reserve(entry.size);
      }
      if (count > 256) throw new AgentImportError("SOURCE_TOO_MANY_ITEMS");
      for (const [id, entry] of staged) this.#sources.set(id, entry);
      return [...staged.values()].map(entry => entry.source);
    } finally {
      if (this.#uploads.get(uploadId) === upload) this.#uploads.delete(uploadId);
    }
  }

  clear(): void {
    this.#uploads.clear();
    this.#sources.clear();
  }
}
