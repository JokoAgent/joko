import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { DesktopLocalAsrStatus } from "@joko/contracts";

// The public CPU export of FunAudioLLM/SenseVoiceSmall. Never bundle the
// weights, use a moving branch, or let a renderer supply a URL or filename.
const origin = "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/";
export const senseVoiceAssets = [
  { role: "tokens", file: "tokens.txt", size: 315_894, sha: "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc" },
  { role: "model", file: "model.int8.onnx", size: 239_233_841, sha: "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51" }
] as const;
export interface LocalAsrPaths { readonly model: string; readonly tokens: string }
type Fault = NonNullable<DesktopLocalAsrStatus["error"]>;
class ModelError extends Error {
  constructor(readonly kind: Fault) { super("Offline speech model unavailable."); }
}

export class LocalAsrModels {
  readonly #verified = new Map<string, string>();
  #job?: { owner: AbortSignal; controller: AbortController; task: Promise<void> };
  #error?: Fault;
  #received = 0;
  constructor(private readonly directory: string, readonly supported: boolean,
    private readonly receive: typeof fetch = fetch,
    private readonly assets: ReadonlyArray<{ role: keyof LocalAsrPaths; file: string; size: number; sha: string }> = senseVoiceAssets) {}

  async status(): Promise<DesktopLocalAsrStatus> {
    const total = this.assets.reduce((n, asset) => n + asset.size, 0);
    const ready = !this.#job && await this.paths() !== undefined;
    return { supported: this.supported, total, received: ready ? total : this.#job ? this.#received : 0,
      state: this.#job ? "downloading" : ready ? "ready" : this.#error ? "failed" : "missing",
      ...(!this.#job && !ready && this.#error ? { error: this.#error } : {}) };
  }

  async paths(): Promise<LocalAsrPaths | undefined> {
    if (!this.supported || !await this.#safeDirectory()) return undefined;
    const paths = { model: "", tokens: "" };
    for (const asset of this.assets) {
      const path = join(this.directory, asset.file);
      if (!await this.#verify(path, asset)) return undefined;
      paths[asset.role] = path;
    }
    return paths;
  }

  download(owner: AbortSignal): Promise<void> {
    if (!this.supported || owner.aborted) return Promise.reject(new Error("Offline speech unavailable."));
    if (this.#job) return this.#job.task;
    this.#error = undefined;
    this.#received = 0;
    const controller = new AbortController();
    const signal = AbortSignal.any([owner, controller.signal]);
    const task = this.#install(signal).catch(error => {
      if (!signal.aborted) this.#error = error instanceof ModelError ? error.kind : "disk";
    }).finally(() => { this.#job = undefined; });
    this.#job = { owner, controller, task };
    return task;
  }

  async cancel(owner: AbortSignal): Promise<void> {
    const job = this.#job;
    if (job?.owner !== owner) return;
    job.controller.abort();
    await job.task;
  }

  async #safeDirectory(): Promise<boolean> {
    return (await lstat(this.directory).catch(() => undefined))?.isDirectory() === true;
  }

  async #verify(path: string, asset: { size: number; sha: string }): Promise<boolean> {
    try {
      const info = await lstat(path, { bigint: true });
      if (!info.isFile() || info.size !== BigInt(asset.size)) return false;
      const key = [info.dev, info.ino, info.mtimeNs, info.ctimeNs, asset.sha].join(":");
      if (this.#verified.get(path) === key) return true;
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      if (hash.digest("hex") !== asset.sha) return false;
      this.#verified.set(path, key);
      return true;
    } catch { return false; }
  }

  async #install(signal: AbortSignal): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!await this.#safeDirectory()) throw new ModelError("disk");
    for (const asset of this.assets) {
      signal.throwIfAborted();
      const path = join(this.directory, asset.file);
      if (await this.#verify(path, asset)) { this.#received += asset.size; continue; }
      const temporary = path + "." + randomUUID() + ".part";
      const file = await open(temporary, "wx", 0o600);
      try {
        const request = AbortSignal.any([signal, AbortSignal.timeout(600_000)]);
        const response = await this.receive(origin + asset.file, { credentials: "omit", signal: request })
          .catch(() => { throw new ModelError("network"); });
        if (!response.ok || !response.body) throw new ModelError("network");
        const reader = response.body.getReader();
        let length = 0;
        const hash = createHash("sha256");
        try {
          while (true) {
            const chunk = await reader.read().catch(() => { throw new ModelError("network"); });
            request.throwIfAborted();
            if (chunk.done) break;
            length += chunk.value.length;
            if (length > asset.size) throw new ModelError("checksum");
            hash.update(chunk.value);
            await file.writeFile(chunk.value);
            this.#received += chunk.value.length;
          }
        } finally { await reader.cancel().catch(() => undefined); }
        if (length !== asset.size || hash.digest("hex") !== asset.sha) throw new ModelError("checksum");
        await file.sync();
        await file.close();
        signal.throwIfAborted();
        if (!await this.#safeDirectory()) throw new ModelError("disk");
        await rename(temporary, path);
        this.#verified.delete(path);
      } finally {
        await file.close();
        await rm(temporary, { force: true });
      }
    }
  }
}
