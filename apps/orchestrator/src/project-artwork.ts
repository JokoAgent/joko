import { posix } from "node:path";
import { Code, ConnectError } from "@connectrpc/connect";
import { containsRecognizedCredential } from "@joko/core";
import type { OperationalStore, StoredTarget } from "@joko/store";
import { isPublicBrowserHostname, requestPublicBrowserResource } from "@joko/tool-browser";
import sharp from "sharp";
import { projectIdentity, visibleProject } from "./session-helper-projects.js";
import type { WorkspaceService } from "./workspace-service.js";

export interface ProjectArtwork {
  readonly image: string | null;
  readonly source: string;
  readonly kind: "local" | "website" | "github" | "none";
  readonly candidate: boolean;
}

const empty: ProjectArtwork = { image: null, source: "", kind: "none", candidate: false };
const imageBytes = 1024 * 1024;
const metadataBytes = 256 * 1024;
const imageFiles = /\.(?:png|webp|jpe?g|ico|svg|gif)$/iu;
const localPaths = [
  "public/apple-touch-icon.png", "public/icon.png", "public/favicon.png", "public/favicon.svg", "app/icon.png", "src/app/icon.png",
  "assets/icon.png", "assets/images/icon.png", "resources/icon.png", "build/icon.png", "icon.png", "favicon.png", "favicon.svg",
  "public/favicon.ico", "favicon.ico", "apps/desktop/resources/icon.png", "apps/mobile/assets/icon.png"
];
const manifests = ["manifest.webmanifest", "manifest.json", "public/manifest.webmanifest", "public/manifest.json"];

function localAsset(path: unknown, base = ""): string | undefined {
  if (typeof path !== "string" || !path || path.length > 1024 || /[\\?#:\p{C}]/u.test(path) || path.startsWith("//")
    || containsRecognizedCredential(path)) return;
  const relative = posix.normalize(posix.join(path.startsWith("/") ? "" : base, path.replace(/^\//u, "")));
  if (relative.split("/").some(part => !part || part.startsWith("."))) return;
  return relative;
}

function publicUrl(input: unknown, base?: URL): URL | undefined {
  if (typeof input !== "string" || !input || input.length > 2048 || /[\\\p{C}]/u.test(input) || containsRecognizedCredential(input)) return;
  try {
    const url = new URL(input, base);
    if (url.protocol !== "https:" || url.port || url.username || url.password || !isPublicBrowserHostname(url.hostname)) return;
    url.hash = "";
    return url;
  } catch { return; }
}

const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
function json(bytes?: Buffer) {
  try { return object(bytes && bytes.length <= metadataBytes ? JSON.parse(bytes.toString("utf8")) : undefined); }
  catch { return {}; }
}
function manifestImages(bytes?: Buffer) {
  const icons = json(bytes).icons;
  return Array.isArray(icons) ? icons.slice(0, 6).map(item => object(item).src) : [];
}

// Decode a bounded raster only. ICO containers contribute a PNG representation.
// SVG is rasterized here, and executable or externally referenced content is excluded.
async function imageData(input: Buffer | undefined): Promise<string | undefined> {
  if (!input || input.length < 8 || input.length > imageBytes) return;
  let bytes = input;
  if (bytes.readUInt32LE(0) === 0x10000) {
    const entries: Buffer[] = [];
    for (let i = 0; i < Math.min(64, bytes.readUInt16LE(4)); i++) {
      const cursor = 6 + i * 16;
      if (cursor + 16 > bytes.length) break;
      const count = bytes.readUInt32LE(cursor + 8);
      const start = bytes.readUInt32LE(cursor + 12);
      if (count >= 8 && start + count <= bytes.length && bytes.readUInt32BE(start) === 0x89504e47) {
        entries.push(bytes.subarray(start, start + count));
      }
    }
    const best = entries.sort((a, b) => b.length - a.length)[0];
    if (!best) return;
    bytes = best;
  }
  const header = bytes.subarray(0, 12).toString("latin1");
  if (!(header.startsWith("\x89PNG\r\n\x1A\n") || header.startsWith("\xff\xd8\xff")
    || /^GIF8[79]a/u.test(header) || header.startsWith("RIFF") && header.endsWith("WEBP"))) {
    if (bytes.length > metadataBytes) return;
    const svg = bytes.toString("utf8");
    if (!/^\s*(?:<\?xml\s[^>]*>\s*)?<svg[\s>]/iu.test(svg)
      || /<!|<\?xml-stylesheet|<(?:[\w-]+:)?(?:script|foreignObject|image|use|style|filter|animate|set)\b|\b(?:href|src|style|on\w+)\s*=|url\s*\(|@import|\\|&#/iu.test(svg)) return;
  }
  try {
    const source = sharp(bytes, { limitInputPixels: 16_000_000, animated: false, failOn: "warning" });
    const details = await source.metadata();
    if (!["png", "jpeg", "webp", "svg", "gif"].includes(details.format ?? "")) return;
    const png = await source.autoOrient().resize(96, 96, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png().timeout({ seconds: 2 }).toBuffer();
    if (png.length <= 48 * 1024) return "data:image/png;base64," + png.toString("base64");
  } catch { return; }
}

export interface ProjectArtworkReader {
  readonly directoryName: string;
  readonly check: () => void;
  readonly read: (path: string, limit: number) => Promise<Buffer | undefined>;
  readonly fetch?: (url: URL) => Promise<{ url: URL; body: Buffer } | undefined>;
}

export async function discoverProjectArtwork(reader: ProjectArtworkReader): Promise<ProjectArtwork> {
  let remaining = 8 * 1024 * 1024;
  let reads = 0;
  const read = async (path: string) => {
    reader.check();
    if (++reads > 80 || remaining <= 0) return;
    const limit = Math.min(imageFiles.test(path) ? imageBytes : metadataBytes, remaining);
    const data = await reader.read(path, limit).catch(() => undefined);
    reader.check();
    if (!data || data.length > limit) return;
    remaining -= data.length;
    return data;
  };
  const local = async (prefix: string, pkg: Record<string, unknown>, app: Record<string, unknown>) => {
    const candidates = new Set<string>();
    const add = (path: unknown, directory = "") => {
      const relative = localAsset(path, directory);
      if (relative && imageFiles.test(relative)) candidates.add(relative);
    };
    const build = object(pkg.build);
    for (const path of [object(app.expo).icon, app.icon, build.icon, object(build.mac).icon]) add(path);
    for (const path of manifests) {
      for (const source of manifestImages(await read(prefix + path))) add(source, posix.dirname(path));
    }
    for (const path of localPaths) add(path);
    for (const relative of candidates) {
      const source = prefix + relative;
      const image = await imageData(await read(source));
      reader.check();
      if (image) return { image, source, kind: "local" as const, candidate: false };
    }
  };
  const pkg = json(await read("package.json")), app = json(await read("app.json"));
  const found = await local("", pkg, app);
  if (found) return found;
  if (!Object.keys(pkg).length && !Object.keys(app).length) {
    const markdown = (await read("README.md"))?.subarray(0, 32 * 1024).toString("utf8") ?? "";
    const roots = new Set<string>();
    for (const match of markdown.matchAll(/(?<!!)\[[^\]\n]{1,256}\]\((?:<([^>\n]{1,1024})>|([^\s()]{1,1024}))\)/gu)) {
      let raw: string;
      try { raw = decodeURIComponent((match[1] ?? match[2]!).split("#")[0]!); } catch { continue; }
      if (raw.startsWith("/") || raw.split("/").includes("..")) continue;
      const relative = localAsset(raw.replace(/\/$/u, ""));
      if (!relative) continue;
      const path = /\/(?:README\.md|package\.json)$/iu.test(relative) ? posix.dirname(relative) : relative;
      if (path !== "." && path.split("/").length <= 12) roots.add(path);
      if (roots.size === 8) break;
    }
    const matching: { prefix: string; child: Record<string, unknown> }[] = [];
    for (const root of roots) {
      const prefix = root + "/";
      const child = json(await read(prefix + "package.json"));
      if (typeof child.name === "string" && child.name.split("/").at(-1)?.toLowerCase() === reader.directoryName.toLowerCase()) {
        matching.push({ prefix, child });
      }
    }
    if (matching.length === 1) {
      const { prefix, child } = matching[0]!;
      const linked = await local(prefix, child, json(await read(prefix + "app.json")));
      if (linked) return linked;
    }
  }
  if (!reader.fetch) return empty;
  const site = async (home: unknown) => {
    const url = publicUrl(home);
    if (!url || /(?:^|\.)github\.com$/iu.test(url.hostname)) return;
    const page = await reader.fetch!(url);
    reader.check();
    if (!page) return;
    const html = page.body.subarray(0, metadataBytes).toString("utf8");
    const icons = new Set<string>();
    const add = (href: unknown, base: URL) => { const asset = publicUrl(href, base); if (asset) icons.add(asset.href); };
    let manifest: URL | undefined;
    for (const tag of html.matchAll(/<link\b[^>]{1,4096}>/giu)) {
      const attrs = new Map<string, string>();
      for (const pair of tag[0].matchAll(/\s(rel|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu)) {
        attrs.set(pair[1]!.toLowerCase(), pair[2] ?? pair[3] ?? pair[4] ?? "");
      }
      const rel = attrs.get("rel")?.toLowerCase();
      if (rel === "manifest") manifest ??= publicUrl(attrs.get("href"), page.url);
      if (icons.size < 4 && rel && ["icon", "shortcut icon", "apple-touch-icon", "apple-touch-icon-precomposed"].includes(rel.trim().replace(/\s+/gu, " "))) add(attrs.get("href"), page.url);
      if (icons.size >= 4 && manifest) break;
    }
    if (manifest) {
      const resource = await reader.fetch!(manifest);
      reader.check();
      if (resource) for (const src of manifestImages(resource.body).slice(0, 3)) add(src, resource.url);
    }
    add("/apple-touch-icon.png", page.url);
    add("/favicon.ico", page.url);
    for (const href of [...icons].slice(0, 8)) {
      const result = await reader.fetch!(new URL(href));
      reader.check();
      const image = await imageData(result?.body);
      reader.check();
      if (image) return { kind: "website" as const, source: page.url.origin, image, candidate: false };
    }
  };
  const website = await site(pkg.homepage);
  if (website) return website;
  const repository = typeof pkg.repository === "string" ? pkg.repository : object(pkg.repository).url;
  const config = (await read(".git/config"))?.toString("utf8") ?? "";
  const origin = /^\s*\[remote\s+"origin"\]\s*\n((?:[^\[\n]*\n){0,16})/imu.exec(config + "\n")?.[1];
  const repo = [repository, origin?.match(/^\s*url\s*=\s*(\S+)/imu)?.[1]].flatMap(item =>
    typeof item === "string" ? /^(?:git@|(?:git\+)?(?:ssh|https):\/\/(?:git@)?)github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/iu.exec(item.trim()) ?? [] : []);
  if (!repo[1] || !repo[2] || repo[1].startsWith(".") || repo[2].startsWith(".")) return empty;
  const metadata = json((await reader.fetch(new URL("https://api.github.com/repos/" + repo[1] + "/" + repo[2])))?.body);
  reader.check();
  const projectWebsite = await site(metadata.homepage);
  if (projectWebsite) return projectWebsite;
  const avatar = publicUrl(object(metadata.owner).avatar_url);
  if (!avatar || avatar.hostname !== "avatars.githubusercontent.com") return empty;
  const image = await imageData((await reader.fetch(avatar))?.body);
  reader.check();
  return image ? { kind: "github", source: "https://github.com/" + repo[1], image, candidate: true } : empty;
}

type Cache = Map<string, { expiresAt: number; artwork: ProjectArtwork }>;
const caches = new WeakMap<WorkspaceService, Cache>();

export async function resolveProjectArtwork(options: {
  readonly store: OperationalStore;
  readonly workspaces: WorkspaceService;
  readonly target: StoredTarget;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  readonly allowPublic?: (origin: string) => Promise<boolean>;
}): Promise<ProjectArtwork> {
  const { store, workspaces, target, signal, assertCurrent, allowPublic } = options;
  const { id, workspaceRoot, trusted, remoteWorkspace } = target.descriptor;
  const checkTarget = () => {
    signal.throwIfAborted();
    assertCurrent();
    if (store.findTarget(id)?.revision !== target.revision) throw new ConnectError("The project changed. Refresh its settings.", Code.Aborted);
  };
  checkTarget();
  if (!trusted || !visibleProject(target, true, true) || remoteWorkspace?.kind === "device_peer") throw new ConnectError(
    "Use a trusted project on its original computer.", Code.PermissionDenied);
  const workspaceId = projectIdentity(target);
  const registration = workspaces.listRegistrations().find(row => row.id === workspaceId);
  if (!registration?.trusted || (!remoteWorkspace && (registration.remote || registration.root !== workspaceRoot))
    || remoteWorkspace && (registration.remote?.binding.kind !== "ssh" || registration.remote.binding.hostId !== remoteWorkspace.hostId
      || registration.remote.binding.hostTargetId !== remoteWorkspace.hostTargetId
      || registration.remote.binding.workspaceRoot !== remoteWorkspace.workspaceRoot)) {
    throw new ConnectError("The original project workspace is unavailable.", Code.FailedPrecondition);
  }
  const authority = await workspaces.capturePreviewAuthority(workspaceId, signal);
  const check = () => { checkTarget(); authority.assertCurrent(); };
  check();
  const key = JSON.stringify([id, target.revision.toString(), authority.identity]);
  let cache = caches.get(workspaces);
  if (!cache) { cache = new Map(); caches.set(workspaces, cache); }
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now() && (!allowPublic || hit.artwork.kind === "local")) return hit.artwork;
  const readSignal = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  const approved = new Map<string, boolean>();
  let requests = 0, remaining = 6 * 1024 * 1024;
  const fetch: ProjectArtworkReader["fetch"] = async url => {
    let current: URL | undefined = url;
    for (let depth = 0; current && depth <= 3; depth++) {
      check();
      if (!allowPublic || ++requests > 16 || remaining <= 0) return;
      const origin = current.origin;
      if (!approved.has(origin)) {
        if (approved.size >= 5) return;
        approved.set(origin, await allowPublic(origin));
        check();
      }
      if (!approved.get(origin)) throw new ConnectError("Public project artwork lookup was declined.", Code.PermissionDenied);
      const response = await requestPublicBrowserResource(current, {
        maximumBytes: Math.min(remaining, imageBytes), signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        assertCurrent: check, identifyApplication: true
      }).catch(() => undefined);
      check();
      if (!response) return;
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        current = publicUrl(response.headers.location, current);
        continue;
      }
      if (response.status !== 200) return;
      remaining -= response.body.length;
      return { url: current, body: response.body };
    }
  };
  const artwork = await discoverProjectArtwork({
    directoryName: posix.basename((remoteWorkspace?.workspaceRoot ?? workspaceRoot).replaceAll("\\", "/")), check,
    read: async (path, limit) => {
      readSignal.throwIfAborted();
      const file = await authority.preview(path, limit, limit, readSignal);
      if (file.truncated || file.entry.path !== path) return;
      return file.bytes ?? (file.text === undefined ? undefined : Buffer.from(file.text));
    },
    ...(allowPublic && { fetch })
  });
  check();
  // Never reuse an account avatar as automatic artwork or disclose an online
  // lookup to a local-only caller. A changed registration gets a new identity.
  if (artwork.kind === "local" || !allowPublic && !readSignal.aborted) {
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    cache.set(key, { artwork, expiresAt: Date.now() + (artwork.image ? 15 * 60_000 : 60_000) });
  }
  return artwork;
}
