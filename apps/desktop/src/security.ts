import { isAbsolute, dirname, extname, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { desktopExtensionWindowKey, isDesktopExtensionWindowOwner, isDesktopPartnerWindowOwner, type DesktopExtensionWindowOwner, type DesktopPartnerWindowOwner, type DesktopSessionWindowOwner } from "./channels.js";

export const DESKTOP_APP_SCHEME = "joko";
export const DESKTOP_APP_HOST = "app";
export const DESKTOP_APP_ORIGIN = `${DESKTOP_APP_SCHEME}://${DESKTOP_APP_HOST}`;
export const DESKTOP_APP_ENTRY_URL = `${DESKTOP_APP_ORIGIN}/index.html`;

export const DESKTOP_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-src 'self' https: http: joko-mcp-app:",
  "frame-ancestors 'none'",
  "form-action 'none'",
  // diagrams.net's fixed, self-hosted GraphViewer artifact evaluates its
  // internal graph codec. Inline and remote scripts remain forbidden.
  "script-src 'self' 'unsafe-eval'",
  "worker-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http: joko-wallpaper:",
  "media-src 'self' data: blob: joko-wallpaper:",
  "font-src 'self' data:",
  // CSP cannot express RFC1918/ULA ranges. The main-process webRequest policy
  // below narrows `http:`/`ws:` back to trusted local-network hosts.
  // PDF.js reads authenticated, in-memory artifact URLs from this origin.
  "connect-src 'self' blob: https: http: wss: ws:"
].join("; ");

export interface DesktopNavigationPolicy {
  readonly packagedEntryPath: string;
  readonly packagedBundleRoot: string;
  readonly developmentUrl?: string;
  readonly developmentOrigin?: string;
}

export interface IpcSenderIdentity<TWindow, TContents, TFrame> {
  readonly owner: TWindow | null | undefined;
  readonly expectedWindow: TWindow | undefined;
  readonly sender: TContents;
  readonly ownerContents: TContents | undefined;
  readonly senderFrame: TFrame | undefined;
  readonly mainFrame: TFrame;
  readonly frameUrl: string | undefined;
}

export function createNavigationPolicy(packagedEntryPath: string, developmentUrl?: string): DesktopNavigationPolicy {
  const entry = resolve(packagedEntryPath);
  if (!isAbsolute(packagedEntryPath) || entry !== packagedEntryPath) {
    throw new Error("The packaged Desktop entry must be a normalized absolute path.");
  }
  if (developmentUrl === undefined) {
    return { packagedEntryPath: entry, packagedBundleRoot: dirname(entry) };
  }
  const parsed = new URL(developmentUrl);
  if (
    parsed.protocol !== "http:" ||
    !isLoopbackHostname(parsed.hostname) ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new Error("JOKO_WEB_DEV_URL must be a credential-free loopback HTTP URL.");
  }
  return {
    packagedEntryPath: entry,
    packagedBundleRoot: dirname(entry),
    developmentUrl: parsed.href,
    developmentOrigin: parsed.origin
  };
}

/** Main-frame navigation is exact in packaged mode and same-origin in dev mode. */
export function isAllowedMainFrameNavigation(value: string, policy: DesktopNavigationPolicy): boolean {
  if (/[\u0000-\u001f\u007f]/u.test(value)) return false;
  try {
    const url = new URL(value);
    if (policy.developmentOrigin !== undefined) {
      return url.origin === policy.developmentOrigin && url.username === "" && url.password === "";
    }
    return url.protocol === `${DESKTOP_APP_SCHEME}:` &&
      url.hostname === DESKTOP_APP_HOST && url.port === "" &&
      url.username === "" && url.password === "" &&
      url.pathname === "/index.html" && isAllowedDesktopAppEntrySearch(url.search);
  } catch {
    return false;
  }
}

/** File subresources may only resolve within the immutable packaged Web bundle. */
export function isAllowedPackagedBundleResource(value: string, policy: DesktopNavigationPolicy): boolean {
  if (policy.developmentOrigin !== undefined) return false;
  try {
    const url = new URL(value);
    if (url.protocol === "file:") return pathContains(policy.packagedBundleRoot, resolve(fileURLToPath(url)));
    return resolvePackagedAppResource(value, policy) !== undefined;
  } catch {
    return false;
  }
}

/** Maps the privileged app scheme to one immutable file inside the staged UI. */
export function resolvePackagedAppResource(value: string, policy: DesktopNavigationPolicy): string | undefined {
  if (policy.developmentOrigin !== undefined || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (
      url.protocol !== `${DESKTOP_APP_SCHEME}:` || url.hostname !== DESKTOP_APP_HOST || url.port !== "" ||
      url.username !== "" || url.password !== "" || !isAllowedPackagedAppResourceHash(url) ||
      (url.search !== "" && (url.pathname !== "/index.html" || !isAllowedDesktopAppEntrySearch(url.search)))
    ) return undefined;
    const decodedPath = decodeURIComponent(url.pathname);
    if (!decodedPath.startsWith("/") || decodedPath.includes("\0") || decodedPath.includes("\\")) return undefined;
    const segments = decodedPath.split("/").slice(1);
    if (segments.length === 0 || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      return undefined;
    }
    const candidate = resolve(policy.packagedBundleRoot, ...segments);
    return pathContains(policy.packagedBundleRoot, candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export function isAllowedDesktopAppEntrySearch(search: string): boolean {
  if (search === "") return true;
  const query = new URLSearchParams(search);
  if ([...query.keys()].join(",") === "remoteDesktopViewer") return query.get("remoteDesktopViewer") === "1";
  if ([...query.keys()].join(",") === "globalVoiceOverlay") return search === "?globalVoiceOverlay=1";
  if ([...query.keys()].join(",") === "runtimeProcessMonitor") {
    return query.get("runtimeProcessMonitor") === "1";
  }
  if ([...query.keys()].sort().join(",") === "bootExtension,extensionWindow") {
    return query.get("extensionWindow") === "1" &&
      /^extension_[a-f0-9]{32}$/u.test(query.get("bootExtension") ?? "");
  }
  return sessionWindowIdentity(query) !== undefined || partnerWindowIdentity(query) !== undefined;
}

/** Primary windows cannot adopt an auxiliary entry while retaining their broader preload. */
export function isAllowedPrimaryWindowNavigation(value: string, policy: DesktopNavigationPolicy): boolean {
  if (!isAllowedMainFrameNavigation(value, policy)) return false;
  try {
    const url = new URL(value);
    const expected = new URL(policy.developmentUrl ?? DESKTOP_APP_ENTRY_URL);
    return url.origin === expected.origin && url.pathname === expected.pathname && url.search === expected.search;
  } catch {
    return false;
  }
}

/** The dedicated runtime monitor may load only its exact query entry and no renderer-owned route. */
export function isAllowedRuntimeProcessMonitorNavigation(value: string, policy: DesktopNavigationPolicy): boolean {
  if (!isAllowedMainFrameNavigation(value, policy)) return false;
  try {
    const url = new URL(value);
    const expected = new URL(runtimeProcessMonitorEntryUrl(policy.developmentUrl ?? DESKTOP_APP_ENTRY_URL));
    return url.origin === expected.origin && url.pathname === expected.pathname &&
      url.search === expected.search && url.hash === "";
  } catch {
    return false;
  }
}

export function sessionWindowRouteHash(
  sessionId: string,
  anchor?: { readonly messageEventId?: string; readonly messageId?: string }
): string {
  if (!validSessionWindowIdentity(sessionId)) {
    throw new TypeError("Task window session identity is invalid.");
  }
  const query = new URLSearchParams();
  if (anchor?.messageEventId !== undefined) {
    if (!validSessionWindowIdentity(anchor.messageEventId)) {
      throw new TypeError("Task window message event identity is invalid.");
    }
    query.set("event", anchor.messageEventId);
  }
  if (anchor?.messageId !== undefined) {
    if (!validSessionWindowIdentity(anchor.messageId)) {
      throw new TypeError("Task window message identity is invalid.");
    }
    query.set("message", anchor.messageId);
  }
  const suffix = query.size === 0 ? "" : `?${query.toString()}`;
  return `#/tasks/${encodeURIComponent(sessionId)}${suffix}`;
}

export function isAllowedSessionWindowNavigation(
  value: string,
  sessionId: string,
  policy: DesktopNavigationPolicy
): boolean {
  if (!validSessionWindowIdentity(sessionId) || !isAllowedMainFrameNavigation(value, policy)) return false;
  try {
    const url = new URL(value);
    return sessionWindowIdentity(url.searchParams) === sessionId
      && isAllowedSessionWindowHash(url.hash, sessionId);
  } catch {
    return false;
  }
}

/** Read-only window metadata for the original document after an in-page navigation. */
export function isAllowedSessionWindowMetadata(value: string, owner: DesktopSessionWindowOwner, policy: DesktopNavigationPolicy): boolean {
  if (!isAllowedMainFrameNavigation(value, policy)) return false;
  const url = new URL(value), entry = new URL(policy.developmentUrl ?? DESKTOP_APP_ENTRY_URL);
  if (url.pathname !== entry.pathname || sessionWindowIdentity(url.searchParams) !== owner.sessionId) return false;
  const [path, query] = url.hash.slice(1).split("?", 2);
  if (!/^\/(?:tasks|new|settings|files)(?:\/|$)/u.test(path ?? "")) return false;
  const params = new URLSearchParams(query), profiles = params.getAll("profile");
  return !params.has("partner") && !params.has("backgroundExtension") && !params.has("join")
    && (profiles.length === 0 ? !params.has("server") : profiles.length === 1 && profiles[0] === owner.profileId);
}

export function isAllowedExtensionWindowNavigation(
  value: string,
  owner: DesktopExtensionWindowOwner,
  policy: DesktopNavigationPolicy
): boolean {
  if (!isDesktopExtensionWindowOwner(owner) || !isAllowedMainFrameNavigation(value, policy)) return false;
  try {
    const found = extensionWindowOwner(new URL(value));
    return found !== undefined && desktopExtensionWindowKey(found) === desktopExtensionWindowKey(owner);
  } catch {
    return false;
  }
}

export function partnerWindowEntryUrl(base: string, owner: DesktopPartnerWindowOwner): string {
  if (!isDesktopPartnerWindowOwner(owner)) throw new TypeError("Partner window owner is invalid.");
  const url = new URL(base);
  url.username = "";
  url.password = "";
  url.search = new URLSearchParams({
    partnerWindow: owner.kind, bootPartner: owner.conversationId, profile: owner.profileId, server: owner.serverId
  }).toString();
  url.hash = "";
  return url.href;
}

export function isAllowedPartnerWindowNavigation(value: string, owner: DesktopPartnerWindowOwner, policy: DesktopNavigationPolicy): boolean {
  if (!isDesktopPartnerWindowOwner(owner) || !isAllowedMainFrameNavigation(value, policy)) return false;
  const url = new URL(value);
  const expected = new URL(partnerWindowEntryUrl(policy.developmentUrl ?? DESKTOP_APP_ENTRY_URL, owner));
  return url.origin === expected.origin && url.pathname === expected.pathname && url.hash === ""
    && partnerWindowIdentity(url.searchParams) !== undefined && url.search === expected.search;
}

function partnerWindowIdentity(query: URLSearchParams): DesktopPartnerWindowOwner | undefined {
  if ([...query.keys()].sort().join(",") !== "bootPartner,partnerWindow,profile,server") return undefined;
  const owner = {
    kind: query.get("partnerWindow"), conversationId: query.get("bootPartner"),
    profileId: query.get("profile"), serverId: query.get("server")
  };
  return isDesktopPartnerWindowOwner(owner) ? owner : undefined;
}

function isAllowedPackagedAppResourceHash(url: URL): boolean {
  if (url.hash === "") return true;
  if (url.pathname === "/isolated-surface.html") return /^#v1-[a-f0-9]{32}$/u.test(url.hash);
  if (url.pathname !== "/index.html") return false;
  // The primary window owns renderer routing in its fragment. Auxiliary
  // entries carry an identity query and remain bound to one exact route below.
  if (url.search === "") return true;
  const sessionId = sessionWindowIdentity(url.searchParams);
  if (sessionId !== undefined) return isAllowedSessionWindowHash(url.hash, sessionId);
  return extensionWindowOwner(url) !== undefined;
}

function isAllowedSessionWindowHash(hash: string, sessionId: string): boolean {
  const expectedRoute = `#/tasks/${encodeURIComponent(sessionId)}`;
  if (hash === expectedRoute) return true;
  if (!hash.startsWith(`${expectedRoute}?`)) return false;
  const search = hash.slice(expectedRoute.length + 1);
  if (search === "") return false;
  const query = new URLSearchParams(search);
  const keys = [...query.keys()];
  if (keys.length === 0 || keys.length > 2 || search.split("&").length !== keys.length) return false;
  if (!keys.every((key) => key === "event" || key === "message")) return false;
  if (new Set(keys).size !== keys.length) return false;
  return keys.every((key) => validSessionWindowIdentity(query.get(key)));
}

export function extensionWindowEntryUrl(base: string, owner: DesktopExtensionWindowOwner): string {
  desktopExtensionWindowKey(owner);
  const url = new URL(base);
  url.username = ""; url.password = "";
  url.search = "";
  url.searchParams.set("extensionWindow", "1");
  url.searchParams.set("bootExtension", owner.extensionId);
  const query = new URLSearchParams({ profile: owner.profileId, server: owner.serverId });
  url.hash = `#/extensions/${encodeURIComponent(owner.extensionId)}?${query}`;
  return url.href;
}

function extensionWindowOwner(url: URL): DesktopExtensionWindowOwner | undefined {
  const extensionId = extensionWindowIdentity(url.searchParams);
  if (extensionId === undefined) return undefined;
  const parts = url.hash.split("?");
  const [route, search] = parts;
  if (parts.length !== 2 || route !== `#/extensions/${encodeURIComponent(extensionId)}` || search === undefined) return undefined;
  const query = new URLSearchParams(search);
  if ([...query.keys()].sort().join(",") !== "profile,server") return undefined;
  const owner = { extensionId, profileId: query.get("profile"), serverId: query.get("server") };
  return isDesktopExtensionWindowOwner(owner) ? owner : undefined;
}

function sessionWindowIdentity(query: URLSearchParams): string | undefined {
  if ([...query.keys()].sort().join(",") !== "bootSession,sessionWindow"
    || query.get("sessionWindow") !== "1") return undefined;
  const sessionId = query.get("bootSession");
  return validSessionWindowIdentity(sessionId) ? sessionId : undefined;
}

function validSessionWindowIdentity(value: unknown): value is string {
  return typeof value === "string"
    && value.length >= 1
    && value.length <= 256
    && value.trim() === value
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function extensionWindowIdentity(query: URLSearchParams): string | undefined {
  if ([...query.keys()].sort().join(",") !== "bootExtension,extensionWindow"
    || query.get("extensionWindow") !== "1") return undefined;
  const extensionId = query.get("bootExtension");
  return extensionId !== null && /^extension_[a-f0-9]{32}$/u.test(extensionId)
    ? extensionId
    : undefined;
}

/** Preserve the surface service's stricter CSP instead of intersecting it with the app-frame policy. */
export function isExtensionMainViewSubframeUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.username === "" && url.password === ""
      && url.search === "" && url.hash === ""
      && /^\/v1\/extensions\/main-views\/extension_surface_[a-f0-9]{32}\/[a-f0-9]{64}\/.+$/u.test(url.pathname);
  } catch {
    return false;
  }
}

export function shouldMergeDesktopFrameContentSecurityPolicy(resourceType: string, value: string, trustedUiOrigin?: string): boolean {
  let isolated = false;
  if (trustedUiOrigin !== undefined) try {
    const url = new URL(value), ui = new URL(trustedUiOrigin);
    isolated = url.protocol === ui.protocol && url.host === ui.host && url.username === "" && url.password === ""
      && url.pathname === "/isolated-surface.html" && url.search === "" && /^#v1-[a-f0-9]{32}$/u.test(url.hash);
  } catch { /* Invalid or unrelated subframes receive the application policy. */ }
  return resourceType === "mainFrame" || (resourceType === "subFrame" && !isolated && !isExtensionMainViewSubframeUrl(value));
}

/**
 * Build the standalone resource-monitor entry without a fragment on the
 * initial network request. Electron exposes that fragment to webRequest even
 * though it is renderer-owned state, so including it would make the strict
 * packaged-resource fence cancel the application entry itself.
 */
export function runtimeProcessMonitorEntryUrl(value: string): string {
  const url = new URL(value);
  url.search = "";
  url.hash = "";
  url.searchParams.set("runtimeProcessMonitor", "1");
  return url.href;
}

export function remoteDesktopViewerEntryUrl(value: string): string {
  const url = new URL(value); url.search = ""; url.hash = "";
  url.searchParams.set("remoteDesktopViewer", "1"); return url.href;
}

export function isAllowedRemoteDesktopViewerNavigation(value: string, policy: DesktopNavigationPolicy): boolean {
  return isAllowedMainFrameNavigation(value, policy) && value === remoteDesktopViewerEntryUrl(policy.developmentUrl ?? DESKTOP_APP_ENTRY_URL);
}

export function globalVoiceOverlayEntryUrl(base: string): string {
  const url = new URL(base);
  url.search = "?globalVoiceOverlay=1";
  url.hash = "";
  return url.href;
}

export function isAllowedGlobalVoiceOverlayNavigation(value: string, policy: DesktopNavigationPolicy): boolean {
  return isAllowedMainFrameNavigation(value, policy)
    && value === globalVoiceOverlayEntryUrl(policy.developmentUrl ?? DESKTOP_APP_ENTRY_URL);
}

export function isTrustedIpcSenderIdentity<TWindow, TContents, TFrame>(
  identity: IpcSenderIdentity<TWindow, TContents, TFrame>,
  policy: DesktopNavigationPolicy
): boolean {
  return identity.owner !== null &&
    identity.owner !== undefined &&
    identity.owner === identity.expectedWindow &&
    identity.ownerContents !== undefined &&
    identity.sender === identity.ownerContents &&
    identity.senderFrame !== undefined &&
    identity.senderFrame === identity.mainFrame &&
    identity.frameUrl !== undefined &&
    isAllowedMainFrameNavigation(identity.frameUrl, policy);
}

export function isSafeExternalUrl(value: string): boolean {
  if (/[\u0000-\u001f\u007f]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      url.hostname !== "" &&
      url.username === "" &&
      url.password === "";
  } catch {
    return false;
  }
}

/**
 * Defense-in-depth for renderer requests. HTTPS/WSS remain available for
 * remote Orchestrator nodes and provider flows; plaintext HTTP/WS is confined to
 * loopback, RFC1918, IPv6 ULA, and explicitly local DNS names.
 */
export function isAllowedRendererNetworkUrl(value: string): boolean {
  if (/[\u0000-\u001f\u007f]/u.test(value)) return false;
  try {
    const url = new URL(value);
    if (url.hostname === "" || url.username !== "" || url.password !== "") return false;
    if (url.protocol === "https:" || url.protocol === "wss:") return true;
    return (url.protocol === "http:" || url.protocol === "ws:") && isTrustedLocalNetworkHostname(url.hostname);
  } catch {
    return false;
  }
}

export function isTrustedLocalNetworkHostname(value: string): boolean {
  const hostname = canonicalHostname(value);
  if (hostname === "" || hostname === "0.0.0.0" || hostname === "::") return false;
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  const ipv4 = parseIpv4(hostname);
  if (ipv4 !== undefined) return isTrustedIpv4(ipv4);
  const ipv6 = parseIpv6(hostname);
  if (ipv6 !== undefined) return isTrustedIpv6(ipv6);
  if (hostname.endsWith(".local") || hostname.endsWith(".home.arpa")) return true;
  return !hostname.includes(".") && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(hostname);
}

export function canonicalExternalUrl(value: string): string {
  if (!isSafeExternalUrl(value)) throw new Error("Only credential-free HTTP(S) external links are allowed.");
  return new URL(value).href;
}

export function mergeContentSecurityPolicyHeaders(
  headers: Readonly<Record<string, readonly string[]>> | undefined
): Record<string, string[]> {
  const merged: Record<string, string[]> = {};
  const existingPolicies: string[] = [];
  for (const [name, values] of Object.entries(headers ?? {})) {
    if (name.toLowerCase() === "content-security-policy") existingPolicies.push(...values);
    else merged[name] = [...values];
  }
  merged["Content-Security-Policy"] = [...existingPolicies, DESKTOP_CONTENT_SECURITY_POLICY];
  return merged;
}

/** Apply only after the protocol has resolved a resource inside the immutable Web bundle. */
export function securePackagedAppScriptResponse(response: Response, resourcePath: string): Response {
  if (![".js", ".mjs"].includes(extname(resourcePath).toLowerCase())) return response;
  const headers = new Headers(response.headers);
  headers.append("content-security-policy", DESKTOP_CONTENT_SECURITY_POLICY);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function isSecureStorageBackend(
  platform: NodeJS.Platform,
  encryptionAvailable: boolean,
  selectedBackend?: string
): boolean {
  if (!encryptionAvailable) return false;
  if (platform !== "linux") return true;
  return selectedBackend !== undefined && ["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"].includes(selectedBackend);
}

export function validateProfileId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/u.test(value)) {
    throw new Error("Invalid profile identifier.");
  }
}

export function validateCredentialSecret(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length < 16 || Buffer.byteLength(value, "utf8") > 64 * 1024) {
    throw new Error("Credential is invalid.");
  }
}

export function mediaTypeForPath(path: string): string {
  const extension = extname(path).toLowerCase();
  return ({
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".json": "application/json",
    ".md": "text/markdown",
    ".txt": "text/plain"
  } as Readonly<Record<string, string>>)[extension] ?? "application/octet-stream";
}

export function isRelativeBundleAssetReference(value: string, entryPath: string): boolean {
  if (!value.startsWith("./") || value.includes("\0")) return false;
  try {
    const entryUrl = pathToFileURL(entryPath);
    const resolvedUrl = new URL(value, entryUrl);
    return resolvedUrl.protocol === "file:" && pathContains(dirname(entryPath), resolve(fileURLToPath(resolvedUrl)));
  } catch {
    return false;
  }
}

export function extractHtmlAssetReferences(html: string): readonly string[] {
  const references: string[] = [];
  const matcher = /\b(?:src|href)\s*=\s*["']([^"']+)["']/giu;
  for (const match of html.matchAll(matcher)) {
    const value = match[1];
    if (value !== undefined && !value.startsWith("#") && !value.startsWith("data:")) references.push(value);
  }
  return references;
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

function canonicalHostname(value: string): string {
  const lowered = value.trim().toLowerCase().replace(/^\[/u, "").replace(/\]$/u, "");
  return lowered.endsWith(".") ? lowered.slice(0, -1) : lowered;
}

function parseIpv4(value: string): readonly [number, number, number, number] | undefined {
  const parts = value.split(".");
  if (parts.length !== 4) return undefined;
  const numbers = parts.map((part) => Number(part));
  if (numbers.some((part, index) => !Number.isInteger(part) || part < 0 || part > 255 || String(part) !== parts[index])) {
    return undefined;
  }
  return numbers as unknown as readonly [number, number, number, number];
}

function isTrustedIpv4(value: readonly [number, number, number, number]): boolean {
  const [first, second] = value;
  return first === 10 || first === 127 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

function parseIpv6(value: string): readonly number[] | undefined {
  if (!value.includes(":")) return undefined;
  const double = value.indexOf("::");
  if (double !== -1 && double !== value.lastIndexOf("::")) return undefined;
  const left = (double === -1 ? value : value.slice(0, double)).split(":").filter(Boolean);
  const right = (double === -1 ? "" : value.slice(double + 2)).split(":").filter(Boolean);
  const parseWords = (parts: readonly string[]): number[] | undefined => {
    const words: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/u.test(part)) return undefined;
      words.push(Number.parseInt(part, 16));
    }
    return words;
  };
  const leftWords = parseWords(left);
  const rightWords = parseWords(right);
  if (leftWords === undefined || rightWords === undefined) return undefined;
  if (double === -1) return leftWords.length === 8 ? leftWords : undefined;
  const missing = 8 - leftWords.length - rightWords.length;
  if (missing < 1) return undefined;
  return [...leftWords, ...Array.from({ length: missing }, () => 0), ...rightWords];
}

function isTrustedIpv6(words: readonly number[]): boolean {
  if (words.length !== 8) return false;
  if (words.slice(0, 7).every((word) => word === 0) && words[7] === 1) return true;
  if ((words[0]! & 0xfe00) === 0xfc00) return true;
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) {
    return isTrustedIpv4([words[6]! >>> 8, words[6]! & 0xff, words[7]! >>> 8, words[7]! & 0xff]);
  }
  return false;
}

function pathContains(root: string, candidate: string): boolean {
  const suffix = relative(root, candidate);
  return suffix === "" || (!suffix.startsWith(`..${sep}`) && suffix !== ".." && !isAbsolute(suffix));
}
