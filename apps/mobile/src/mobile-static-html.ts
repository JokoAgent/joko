import type { MobileTextPages } from "./mobile-text-pages";

export const staticHtmlPolicy = [
  "default-src 'none'", "script-src 'none'", "connect-src 'none'", "img-src data:", "style-src 'unsafe-inline' data:",
  "media-src data:", "font-src data:", "base-uri 'none'", "form-action 'none'", "frame-src 'none'", "object-src 'none'"
].join("; ");

const cacheName = "joko-static-previews";
const entry = "index.html";
let swept = false;

export function staticHtmlInline(text: string) {
  return '<!doctype html><meta http-equiv="Content-Security-Policy" content="' + staticHtmlPolicy + '">' + text.replace(/^\uFEFF/u, "");
}

export interface StaticHtmlSnapshot {
  readonly uri: string;
  readonly documentUrl: string;
}

/** One verified document, no child resources, device URLs, scripts or task credentials. */
export async function startStaticHtml(pages: MobileTextPages, signal: AbortSignal): Promise<StaticHtmlSnapshot> {
  signal.throwIfAborted();
  const [{ default: server }, { Directory, File, FileMode, Paths }, { getRandomBytes }] = await Promise.all([
    import("../modules/joko-mcp-app-surface/src/JokoMcpAppSurfaceModule"), import("expo-file-system"), import("expo-crypto")
  ]);
  signal.throwIfAborted();
  if (!server?.start || !(Paths.availableDiskSpace >= Number(pages.byteSize) + 256 * 1024 * 1024)) {
    throw new Error("Static file preview unavailable.");
  }
  const parent = new Directory(Paths.cache, cacheName);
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
  let started = false, closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    try { if (started) await server.stop(token); }
    finally { if (directory.exists) directory.delete(); }
  })();
  const retire = () => { void close().catch(() => undefined); };
  try {
    const target = new File(directory, "0");
    target.create();
    const handle = target.open(FileMode.WriteOnly);
    try {
      const encoder = new TextEncoder();
      for (let i = 0; i < pages.count; ++i) {
        signal.throwIfAborted();
        handle.writeBytes(encoder.encode(pages.read(i).text));
        if (i % 8 === 7) await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
    } finally { handle.close(); }
    signal.throwIfAborted();
    if (BigInt(target.size) !== pages.byteSize || !directory.uri.startsWith("file:///")) throw new Error("Incomplete HTML preview.");
    const root = decodeURIComponent(directory.uri.slice("file://".length));
    started = true;
    signal.addEventListener("abort", retire, { once: true });
    const uri = await server.start(root, entry, token, staticHtmlPolicy + "; sandbox", [[entry, "0", "text/html"]]);
    if (signal.aborted) {
      // The first stop and cache cleanup may have finished before native
      // registration. Retire that exact late listener before rejecting.
      await server.stop(token).catch(() => undefined);
      signal.throwIfAborted();
    }
    const match = /^(http:\/\/127\.0\.0\.1:([1-9]\d{0,4}))\/__joko\/([a-f0-9]{48})$/u.exec(uri);
    if (!match || Number(match[2]) > 65_535 || match[3] !== token) throw new Error("Invalid HTML preview endpoint.");
    return { uri, documentUrl: match[1] + "/" + entry };
  } catch (error) {
    signal.removeEventListener("abort", retire);
    await close().catch(() => undefined);
    throw error;
  }
}
