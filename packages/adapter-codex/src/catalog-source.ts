import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { parse } from "smol-toml";
import type { CodexModelCatalog } from "./custom-model-catalog.js";

export const MAXIMUM_SOURCE_BYTES = 16 * 1024 * 1024;
export const MAXIMUM_MODELS = 4_096;
const MAXIMUM_CONFIG_BYTES = 1024 * 1024;

interface CatalogSource {
  readonly value: CodexModelCatalog;
  readonly digest: string;
}

// A configured launch catalog is not proof of the signed-in account's visible models.
export async function readAccountModelCache(codexHome: string): Promise<unknown> {
  const { value } = await readCatalog(join(resolve(codexHome), "models_cache.json"));
  return value;
}

export async function readLaunchCatalog(codexHome: string, executable?: string): Promise<CatalogSource | undefined> {
  const home = resolve(codexHome);
  const primary = await readConfiguration(join(home, "config.toml"), true);
  let path = primary["model_catalog_json"];
  const profile = primary["profile"];
  if (profile !== undefined) {
    if (typeof profile !== "string" || !profile.trim() || profile === "." || profile === ".."
      || /[\\/:\x00-\x1f]/u.test(profile)) throw new Error("Invalid Codex profile name.");
    const selected = await readConfiguration(join(home, profile + ".config.toml"), false);
    if (Object.hasOwn(selected, "model_catalog_json")) path = selected["model_catalog_json"];
  }
  if (path === undefined) {
    try {
      return validateCatalog(await readCatalog(join(home, "models_cache.json")));
    } catch {
      return readProgramCatalog(executable);
    }
  }
  // Only an explicit setting in the native profile may select a different local file.
  // Never silently substitute unrelated cache instructions for a broken user selection.
  if (typeof path !== "string" || !path.trim() || /^[\\/]{2}/u.test(path)) throw new Error("Invalid Codex model catalog path.");
  return validateCatalog(await readCatalog(resolve(home, path)));
}

async function readConfiguration(path: string, optional: boolean): Promise<Record<string, unknown>> {
  const bytes = await readStableFile(path, MAXIMUM_CONFIG_BYTES, optional);
  return bytes ? parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) : {};
}

async function readCatalog(path: string): Promise<{ value: unknown; digest: string }> {
  const bytes = await readStableFile(path, MAXIMUM_SOURCE_BYTES, false);
  if (!bytes) throw new Error("Missing Codex model catalog.");
  return decodeCatalog(bytes);
}

function decodeCatalog(bytes: Buffer): { value: unknown; digest: string } {
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  return { value, digest: createHash("sha256").update(bytes).digest("hex") };
}

function validateCatalog({ value, digest }: { value: unknown; digest: string }): CatalogSource {
  if (!value || typeof value !== "object" || !("models" in value) || !Array.isArray(value.models)
    || !value.models.length
    || value.models.some(item => !item || typeof item.slug !== "string" || !item.slug.trim())) {
    throw new Error("Invalid Codex model catalog.");
  }
  return { value: value as CodexModelCatalog, digest };
}

// No PATH lookup or subprocess. The launch owner supplies the exact local program.
// Share a scan between concurrent launches, invalidating on replacement or in-place upgrades.
const embedded = new Map<string, { info: Stats; pending: Promise<CatalogSource | undefined> }>();

export async function readProgramCatalog(executable?: string): Promise<CatalogSource | undefined> {
  return executable && isAbsolute(executable) ? readEmbeddedCatalog(executable).catch(() => undefined) : undefined;
}

async function readEmbeddedCatalog(executable: string): Promise<CatalogSource | undefined> {
  const path = await realpath(executable);
  const info = await lstat(path);
  if (!info.isFile() || info.size > 1024 ** 3) return undefined;
  const previous = embedded.get(path);
  if (previous && sameFile(info, previous.info)) return previous.pending;
  const pending = scanExecutable(path, info);
  embedded.delete(path);
  if (embedded.size >= 2) embedded.delete(embedded.keys().next().value!);
  embedded.set(path, { info, pending });
  try {
    return await pending;
  } catch (error) {
    if (embedded.get(path)?.pending === pending) embedded.delete(path);
    throw error;
  }
}

async function scanExecutable(path: string, info: Stats): Promise<CatalogSource | undefined> {
  const file = await open(path, "r");
  try {
    if (!sameFile(info, await file.stat())) return undefined;
    const block = Buffer.allocUnsafe(1024 * 1024);
    let tail = "", candidates = 0;
    for (let offset = 0; offset < info.size;) {
      const { bytesRead } = await file.read(block, 0, Math.min(block.length, info.size - offset), offset);
      if (!bytesRead) break;
      // Latin-1 keeps byte offsets exact even with non-text data around the JSON.
      const window = tail + block.toString("latin1", 0, bytesRead);
      for (const match of window.matchAll(/\{\r?\n  "models": \[/gu)) {
        if (match.index + match[0].length <= tail.length) continue;
        if (++candidates > 16) return undefined;
        const start = offset - tail.length + match.index;
        const source = await readEmbeddedObject(file, start, info.size);
        if (!source) continue;
        return sameFile(info, await file.stat()) && sameFile(info, await lstat(path)) ? source : undefined;
      }
      offset += bytesRead;
      tail = window.slice(-16);
    }
    return undefined;
  } finally {
    await file.close();
  }
}

async function readEmbeddedObject(file: FileHandle, start: number, size: number): Promise<CatalogSource | undefined> {
  const chunks: Buffer[] = [];
  const end = Math.min(start + MAXIMUM_SOURCE_BYTES, size);
  let depth = 0, quoted = false, escaped = false;
  for (let offset = start; offset < end;) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, end - offset));
    const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
    if (!bytesRead) break;
    for (let index = 0; index < bytesRead; index++) {
      const byte = chunk[index];
      if (byte === 0) return undefined;
      if (escaped) escaped = false;
      else if (quoted && byte === 92) escaped = true;
      else if (byte === 34) quoted = !quoted;
      else if (!quoted && byte === 123) depth++;
      else if (!quoted && byte === 125 && --depth === 0) {
        chunks.push(chunk.subarray(0, index + 1));
        try {
          return validateCatalog(decodeCatalog(Buffer.concat(chunks)));
        } catch {
          return undefined;
        }
      }
    }
    chunks.push(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return undefined;
}

async function readStableFile(path: string, limit: number, optional: boolean): Promise<Buffer | undefined> {
  let info: Stats;
  try {
    info = await lstat(path);
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > limit) throw new Error("Unsafe Codex catalog source.");
  const canonical = await realpath(path);
  if (process.platform === "win32" ? canonical.toLowerCase() !== path.toLowerCase() : canonical !== path) {
    throw new Error("Aliased Codex catalog source.");
  }
  const handle = await open(canonical, "r");
  try {
    const before = await handle.stat();
    if (!sameFile(info, before) || !before.isFile()) throw new Error("Codex catalog source changed.");
    const bytes = Buffer.alloc(before.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("Codex catalog source truncated.");
      offset += bytesRead;
    }
    if (!sameFile(before, await handle.stat()) || !sameFile(before, await lstat(path))) {
      throw new Error("Codex catalog source changed.");
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}
