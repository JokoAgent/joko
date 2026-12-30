import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { HTML_SNAPSHOT_CSP, HTML_SNAPSHOT_PROLOG } from "./mobile-file-html";
import { htmlResourceMimeFor } from "./mobile-file-html-resources";
import type { MobileTextPages } from "./mobile-text-pages";
import { canonicalWorkspacePath } from "./workspace-files";

const maximumEntries = 2_000;
const maximumBytes = 100 * 1024 * 1024;
const reserveBytes = 256 * 1024 * 1024;
let swept = false;

interface SnapshotFile {
  readonly byteSize: bigint;
  readonly sha256Hex: string;
  readonly mediaType: string;
}

export interface WorkspaceHtmlSnapshotSource {
  /** Trusted host initialization after the guard, before every author document. */
  readonly documentBootstrap?: string;
  onResourceFailure?(relative: string): void;
  readonly entry: SnapshotFile & { readonly name: string; readonly content: string | MobileTextPages };
  assertCurrent(signal: AbortSignal): void;
  revalidate(signal: AbortSignal): Promise<void>;
  resolve(relative: string, maximumBytes: number, signal: AbortSignal): Promise<SnapshotFile & {
    download(signal: AbortSignal): Promise<Uint8Array>;
  }>;
}

export function snapshotType(path: string): string | undefined {
  if (!path || path.length > 4096 || /[:\\\u0000-\u001f\u007f]/u.test(path)
    || path.split("/").some(part => !part || part.startsWith("."))) return;
  try { if (canonicalWorkspacePath(path) !== path) return; } catch { return; }
  if (/\.html?$/iu.test(path)) return "text/html";
  if (/\.xhtml$/iu.test(path)) return "application/xhtml+xml";
  if (/\.txt$/iu.test(path)) return "text/plain";
  return htmlResourceMimeFor(path) ?? undefined;
}

const documentType = (type?: string) => type === "text/html" || type === "application/xhtml+xml";

/** Navigation stays on this lease. Only the initial request may carry its bootstrap token. */
export function snapshotDocumentAddress(url: string, bootstrap: string): string | undefined {
  try {
    const target = new URL(url);
    if (target.origin !== new URL(bootstrap).origin || target.username || target.password
      || !url.startsWith(target.origin + "/") || /[\\\u0000-\u001f\u007f]/u.test(url)) return;
    const raw = url.slice(target.origin.length + 1).split(/[?#]/u, 1)[0]!;
    const parts = raw.split("/").map(decodeURIComponent);
    if (parts.some(part => part.includes("/") || part.startsWith("."))) return;
    if (parts.at(-1) === "") parts[parts.length - 1] = "index.html";
    const path = parts.join("/");
    if (documentType(snapshotType(path))) return path + target.search + target.hash;
  } catch { /* Invalid percent escapes or an unrelated URL. */ }
}

export interface WorkspaceHtmlSnapshot {
  readonly uri: string;
  /** Resolves after the listener, in-flight reads and private files have retired. */
  close(): Promise<void>;
}

/** The native listener accepts a numeric filename, never a Workspace path. */
export async function startWorkspaceHtmlSnapshot(source: WorkspaceHtmlSnapshotSource, signal: AbortSignal,
  onFailure: () => void): Promise<WorkspaceHtmlSnapshot> {
  const { entry } = source;
  source.assertCurrent(signal);
  if (entry.name.includes("/") || !documentType(snapshotType(entry.name)) || entry.mediaType !== snapshotType(entry.name)) {
    throw new Error("The HTML entry is unavailable.");
  }
  const [{ default: server }, { Directory, File, FileMode, Paths }, { getRandomBytes }] = await Promise.all([
    import("../modules/joko-mcp-app-surface/src/JokoMcpAppSurfaceModule"), import("expo-file-system"), import("expo-crypto")
  ]);
  source.assertCurrent(signal);
  if (!server?.startOnDemand || !server.resolveRequest || !server.addListener) throw new Error("HTML preview unavailable.");
  const parent = new Directory(Paths.cache, "joko-workspace-html");
  parent.create({ intermediates: true, idempotent: true });
  if (!swept) {
    for (const old of parent.list()) {
      if (old instanceof Directory && /^[a-f0-9]{48}$/u.test(old.name)) {
        try { old.delete(); } catch { /* Retry interrupted cleanup on the next launch. */ }
      }
    }
    swept = true;
  }
  const token = Array.from(getRandomBytes(24), byte => byte.toString(16).padStart(2, "0")).join("");
  const directory = new Directory(parent, token);
  directory.create();
  const listeners: Array<{ remove(): void }> = [];
  const requests = new Map<string, AbortController>();
  const staged = new Map<string, { filename: string; digest: string; mime: string }>();
  const encoder = new TextEncoder();
  const prolog = encoder.encode(HTML_SNAPSHOT_PROLOG + (source.documentBootstrap ?? ""));
  let bytesLeft = maximumBytes, sequence = 0, started = false, closing: Promise<void> | undefined;
  let starting: Promise<string> | undefined;
  let pending = Promise.resolve();
  const close = () => closing ??= (async () => {
    signal.removeEventListener("abort", stop);
    for (const listener of listeners) listener.remove();
    for (const request of requests.values()) request.abort();
    const opening = starting;
    try {
      if (started) await server.stop(token);
      // A late successful native registration can race the first stop.
      if (opening && await opening.then(() => true, () => false)) await server.stop(token);
    }
    finally { await pending; if (directory.exists) directory.delete(); }
  })();
  const stop = () => { void close().catch(() => undefined); };
  const stage = async (path: string, file: SnapshotFile, content: string | MobileTextPages | Uint8Array, current: AbortSignal) => {
    source.assertCurrent(current);
    const html = documentType(file.mediaType);
    const total = Number(file.byteSize) + (html ? prolog.length : 0);
    if (sequence >= maximumEntries || file.byteSize < 0n || total > bytesLeft || !(Paths.availableDiskSpace >= total + reserveBytes)
      || !/^[a-f0-9]{64}$/u.test(file.sha256Hex)) throw new Error("HTML resource unavailable.");
    const filename = String(sequence++), target = new File(directory, filename);
    target.create();
    try {
      const handle = target.open(FileMode.WriteOnly);
      const digest = sha256.create();
      let written = 0;
      const write = (chunk: Uint8Array) => {
        written += chunk.length;
        if (written > Number(file.byteSize)) throw new Error("HTML snapshot exceeded the selected size.");
        digest.update(chunk);
        handle.writeBytes(chunk);
      };
      try {
        if (html) handle.writeBytes(prolog);
        if (typeof content === "string") write(encoder.encode(content));
        else if (content instanceof Uint8Array) {
          // Avoid another full-document string for linked pages.
          const decoder = html ? new TextDecoder("utf-8", { fatal: true }) : undefined;
          for (let offset = 0, index = 0; offset < content.length; offset += 65_536, ++index) {
            source.assertCurrent(current);
            const chunk = content.subarray(offset, offset + 65_536);
            decoder?.decode(chunk, { stream: true });
            write(chunk);
            if (index % 8 === 7) await new Promise<void>(resolve => setTimeout(resolve, 0));
          }
          decoder?.decode();
        } else {
          for (let i = 0; i < content.count; ++i) {
            source.assertCurrent(current);
            write(encoder.encode(content.read(i).text));
            if (i % 8 === 7) await new Promise<void>(resolve => setTimeout(resolve, 0));
          }
        }
      } finally { handle.close(); }
      source.assertCurrent(current);
      if (target.size !== total || bytesToHex(digest.digest()) !== file.sha256Hex) throw new Error("The HTML snapshot changed.");
      const result = { filename, digest: file.sha256Hex, mime: html ? "text/html" : file.mediaType };
      staged.set(path, result);
      bytesLeft -= total;
      return result;
    } catch (error) {
      if (target.exists) target.delete();
      throw error;
    }
  };
  const serve = async (id: string, path: string, current: AbortSignal) => {
    const type = snapshotType(path);
    if (!type) { await server.resolveRequest(token, id, "", "", 404); return; }
    let checkingOwner = true;
    try {
      await source.revalidate(current);
      source.assertCurrent(current);
      let file = staged.get(path);
      if (path !== entry.name) {
        checkingOwner = false;
        const selected = await source.resolve(path, file ? maximumBytes : bytesLeft, current);
        source.assertCurrent(current);
        if (selected.mediaType !== type) throw new Error("The HTML resource type changed.");
        if (selected.sha256Hex !== file?.digest) {
          if (sequence >= maximumEntries || selected.byteSize > BigInt(bytesLeft)) throw new Error("The HTML resource exceeds the preview limit.");
          file = await stage(path, selected, await selected.download(current), current);
        }
        checkingOwner = true;
        await source.revalidate(current);
        source.assertCurrent(current);
      }
      if (!file) throw new Error("The HTML snapshot was released.");
      await server.resolveRequest(token, id, file.filename, file.mime, 200);
    } catch {
      if (current.aborted) return;
      if (checkingOwner || documentType(type)) onFailure();
      else source.onResourceFailure?.(path);
      await server.resolveRequest(token, id, "", "", checkingOwner ? 502 : 404);
    }
  };
  try {
    await source.revalidate(signal);
    await stage(entry.name, entry, entry.content, signal);
    await source.revalidate(signal);
    source.assertCurrent(signal);
    if (!directory.uri.startsWith("file:///")) throw new Error("HTML storage unavailable.");
    listeners.push(server.addListener("resourceRequest", event => {
      if (event.token !== token || signal.aborted || requests.has(event.id)) return;
      if (requests.size >= 64) {
        void server.resolveRequest(token, event.id, "", "", 502).catch(() => undefined);
        return;
      }
      const controller = new AbortController();
      requests.set(event.id, controller);
      const current = AbortSignal.any([signal, controller.signal]);
      // One Blob at a time bounds memory and coalesces repeated requests for a verified file.
      pending = pending.then(async () => {
        try { if (!current.aborted) await serve(event.id, event.path, current); }
        finally { requests.delete(event.id); }
      }).catch(() => { if (!current.aborted) onFailure(); });
    }));
    listeners.push(server.addListener("resourceClosed", event => {
      if (event.token === token) requests.get(event.id)?.abort();
    }));
    const root = decodeURIComponent(directory.uri.slice("file://".length));
    started = true;
    starting = server.startOnDemand(root, entry.name, token, HTML_SNAPSHOT_CSP);
    signal.addEventListener("abort", stop, { once: true });
    const uri = await starting;
    starting = undefined;
    source.assertCurrent(signal);
    const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/__joko\/([a-f0-9]{48})$/u.exec(uri);
    if (!match || Number(match[1]) > 65_535 || match[2] !== token) throw new Error("Invalid HTML preview endpoint.");
    return { uri, close };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}
