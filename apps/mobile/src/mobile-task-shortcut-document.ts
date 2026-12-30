import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isShortcutResourcePath, shortcutPreviewIndex, shortcutPreviewLimits as limits,
  type ExtensionCardPreviewResource, type ExtensionCardServicePollShortcutPreviewResponse } from "@joko/contracts";
import type { TaskShortcutPreview } from "@joko/connection-transport";
import { withHtmlPreviewCsp } from "./mobile-file-html";
import { snapshotType, startWorkspaceHtmlSnapshot } from "./mobile-file-html-snapshot";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { bytesToDataUri } from "./workspace-files";

export interface ShortcutGame {
  readonly title: string; readonly author: string; readonly description: string;
  readonly instructions: string; readonly tags: string; readonly poster?: string;
}
export interface ShortcutDocument {
  readonly revision: string;
  readonly extensionName: string;
  readonly immersive: boolean;
  readonly game?: ShortcutGame;
  readonly source: { uri: string } | { baseUrl: string; html: string };
}

export interface ShortcutTransfer {
  readonly loaded: number;
  readonly total: number;
  readonly bytesPerSecond?: number;
}
interface ShortcutFeedback {
  missing?(filename: string): void;
  progress?(value: ShortcutTransfer): void;
}

function trackTransfer(entry: number, total: number, signal: AbortSignal, progress: (value: ShortcutTransfer) => void) {
  // A metadata file can also be requested by the page. Count its byte ranges
  // once toward the package, but include all received data in network speed.
  const ranges = new Map<string, Set<number>>();
  let loaded = entry, received = 0;
  let last = Date.now(), timer: ReturnType<typeof setTimeout> | undefined;
  const samples = [{ time: last, bytes: 0 }];
  const publish = () => {
    timer = undefined;
    if (signal.aborted) return;
    last = Date.now();
    while (samples.length && last - samples[0]!.time > 3_000) samples.shift();
    samples.push({ time: last, bytes: received });
    const first = samples[0]!, elapsed = last - first.time;
    progress({ loaded, total, ...(elapsed >= 500 && { bytesPerSecond: Math.round((received - first.bytes) * 1000 / elapsed) }) });
  };
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  progress({ loaded, total });
  return (path: string, offset: number, size: number) => {
    const seen = ranges.get(path) ?? new Set<number>();
    if (!seen.has(offset)) {
      seen.add(offset);
      ranges.set(path, seen);
      loaded += size;
    }
    received += size;
    if (timer !== undefined) return;
    const wait = 150 - (Date.now() - last);
    if (wait > 0) timer = setTimeout(publish, wait);
    else publish();
  };
}

function unavailable(): never { throw new Error("The original plugin preview is unavailable."); }
const digest = (data: Uint8Array) => bytesToHex(sha256(data));

/** The renderer sees only this snapshot. Neither a plugin URL nor a phone
 * request is ever resolved against the service's filesystem or network. */
export async function openShortcutDocument(access: TaskShortcutPreview, response: ExtensionCardServicePollShortcutPreviewResponse,
  locale: MobileSupportedLocale, documentBootstrap: string, signal: AbortSignal, onFailure: () => void,
  feedback?: ShortcutFeedback): Promise<ShortcutDocument> {
  const { active, revision, html, entrySha256, immersive, play, resources, extensionName } = response;
  const assertCurrent = (current: AbortSignal) => {
    signal.throwIfAborted(); current.throwIfAborted();
    if (!access.current()) unavailable();
  };
  assertCurrent(signal);
  if (!active || !html || html.length > limits.entryBytes || play && !immersive || resources.length > limits.resources) unavailable();
  const encode = new TextEncoder();
  const entry = encode.encode(html);
  if (entry.length > limits.entryBytes || digest(entry) !== entrySha256) unavailable();
  const files = new Map<string, ExtensionCardPreviewResource>();
  let total = entry.length;
  for (const resource of resources) {
    const { path, byteLength, sha256 } = resource;
    if (!isShortcutResourcePath(path) || files.has(path) || !snapshotType(path)
      || !Number.isSafeInteger(byteLength) || byteLength < 0 || !/^[a-f0-9]{64}$/u.test(sha256)
      || (total += byteLength) > limits.snapshotBytes) unavailable();
    files.set(path, resource);
  }
  const index = encode.encode(shortcutPreviewIndex(entrySha256, immersive, play, resources));
  if (index.length > limits.indexBytes || digest(index) !== revision) unavailable();
  const received = total > entry.length && feedback?.progress
    ? trackTransfer(entry.length, total, signal, feedback.progress) : undefined;
  const read = async (file: ExtensionCardPreviewResource, current: AbortSignal) => {
    assertCurrent(current);
    const bytes = new Uint8Array(file.byteLength);
    const stop = new AbortController();
    const reading = AbortSignal.any([current, stop.signal]);
    const part = async (offset: number) => {
      assertCurrent(reading);
      const result = await access.resource(revision, file.path, file.sha256, offset, reading);
      assertCurrent(reading);
      if (result.revision !== revision || result.sha256 !== file.sha256 || result.offset !== offset
        || result.data.length !== Math.min(bytes.length - offset, limits.chunkBytes)) unavailable();
      bytes.set(result.data, offset);
      received?.(file.path, offset, result.data.length);
    };
    try {
      // Verify the first part before issuing up to three more at a time.
      // Replies may arrive in any order, but each owns one exact byte range.
      if (bytes.length) await part(0);
      for (let offset = limits.chunkBytes; offset < bytes.length;) {
        const batch = [];
        for (; batch.length < 3 && offset < bytes.length; offset += limits.chunkBytes) batch.push(part(offset));
        await Promise.all(batch);
      }
    } catch (error) {
      stop.abort();
      throw error;
    }
    assertCurrent(current);
    if (digest(bytes) !== file.sha256) unavailable();
    return bytes;
  };
  const revalidate = async (current: AbortSignal) => {
    assertCurrent(current);
    const receipt = await access.poll(revision, current);
    assertCurrent(current);
    if (!receipt.active || receipt.revision !== revision) unavailable();
  };
  const game = play ? await gameInfo(files, file => read(file, signal), locale) : undefined;
  const common = { revision, extensionName, immersive, game };
  if (!files.size) return { ...common, source: { baseUrl: "about:blank", html: withHtmlPreviewCsp(documentBootstrap + html) } };
  const { uri } = await startWorkspaceHtmlSnapshot({
    entry: { name: "index.html", mediaType: "text/html", byteSize: BigInt(entry.length), sha256Hex: entrySha256, content: html },
    assertCurrent, revalidate, documentBootstrap,
    onResourceFailure(path) {
      if (signal.aborted || !access.current() || !isShortcutResourcePath(path) || !/\.(?:m?js|wasm)$/iu.test(path)) return;
      feedback?.missing?.(path.slice(path.lastIndexOf("/") + 1).replace(/[\u202a-\u202e\u2066-\u2069]/gu, "").slice(0, 96));
    },
    async resolve(path, budget, current) {
      assertCurrent(current);
      const file = files.get(path), mediaType = snapshotType(path);
      if (!file || !mediaType || file.byteLength > budget) unavailable();
      return { mediaType, byteSize: BigInt(file.byteLength), sha256Hex: file.sha256,
        download: async signal => {
          try { return await read(file, signal); }
          catch (error) { if (!signal.aborted) onFailure(); throw error; }
        } };
    }
  }, signal, onFailure);
  assertCurrent(signal);
  return { ...common, source: { uri } };
}

async function gameInfo(files: ReadonlyMap<string, ExtensionCardPreviewResource>,
  read: (file: ExtensionCardPreviewResource) => Promise<Uint8Array>, locale: MobileSupportedLocale): Promise<ShortcutGame> {
  const metadata = async (path: string): Promise<Record<string, unknown>> => {
    const file = files.get(path);
    if (!file || file.byteLength > 256 * 1024) return {};
    const bytes = await read(file);
    try {
      const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch { return {}; }
  };
  // Both files belong to the same verified revision. Start the localized
  // guide before the base guide returns, and publish only after both checks.
  const [game, localized] = await Promise.all([metadata("game.json"), metadata("locales/" + locale + ".json")]);
  const translation = localized._meta;
  const translated = translation && typeof translation === "object" && !Array.isArray(translation) ? translation as Record<string, unknown> : {};
  const text = (value: unknown, length: number) => typeof value === "string" ? value.trim().slice(0, length) : "";
  const field = (name: string, length: number) => text(translated[name], length) || text(game[name], length);
  const tags = translated.tags ?? game.tags;
  const how = translated.howto ?? game.howto;
  const instructions = Array.isArray(how) ? how.slice(0, 16).map(item => text(item, 240)).filter(Boolean).join("\n") : text(how, 3500);
  const path = text(game.poster, 1024).replace(/^\.\//u, "");
  const file = files.get(path), mime = snapshotType(path);
  let poster: string | undefined;
  if (file && mime && ["image/jpeg", "image/png", "image/webp"].includes(mime)
    && file.byteLength > 0 && file.byteLength <= 1024 * 1024) {
    const bytes = await read(file);
    const { inspectMobileImageGalleryBytes } = await import("./mobile-image-gallery");
    try {
      if (!inspectMobileImageGalleryBytes(bytes, mime).animated) poster = bytesToDataUri(bytes, mime);
    } catch { /* An unsupported poster may be omitted without losing the instructions. */ }
  }
  return { title: field("title", 120), author: text(game.author, 100) || text(game.creator, 100),
    description: field("desc", 1600), instructions: instructions || field("hint", 1200), poster,
    tags: Array.isArray(tags) ? tags.slice(0, 8).map(item => text(item, 40)).filter(Boolean).join(" · ") : text(tags, 240) };
}
