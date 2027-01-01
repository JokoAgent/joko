import { parseNetworkMessageLink } from "./partner-network-link.js";

export interface ExtensionCardSessionTarget {
  readonly sessionId: string;
  readonly serverId?: string;
}

// A card may name a server, never a local profile, endpoint or credential.
// Treat a device qualifier as a server ID, never as the viewing client ID.
export function parseExtensionCardSessionLink(value: unknown): ExtensionCardSessionTarget | undefined {
  if (typeof value !== "string" || value.length > 288) return;
  const match = /^joko:\/\/session\/([A-Za-z0-9_-]{1,128})(?:\?(?:server|device)=([A-Za-z0-9_-]{1,128}))?$/u.exec(value);
  if (!match || match[2] === "local") return;
  return { sessionId: match[1]!, ...(match[2] ? { serverId: match[2] } : {}) };
}

export function extensionCardSessionLinkId(value: string): string | null {
  return parseExtensionCardSessionLink(value)?.sessionId ?? null;
}

/** Selects an already saved source; it never discovers or contacts a node. */
export function taskLinkSourceProfileId(
  profiles: readonly { readonly profileId: string; readonly serverId: string }[],
  activeProfileId: string | undefined,
  explicitProfileId: string | undefined,
  serverId: string | undefined
): string | undefined {
  if (serverId === undefined) {
    const id = explicitProfileId ?? activeProfileId;
    return id !== undefined && profiles.filter(profile => profile.profileId === id).length === 1 ? id : undefined;
  }
  const matches = profiles.filter(profile => profile.serverId === serverId
    && (explicitProfileId === undefined || profile.profileId === explicitProfileId)
    && profiles.filter(candidate => candidate.profileId === profile.profileId).length === 1);
  const active = matches.find(profile => profile.profileId === activeProfileId);
  return active?.profileId ?? (matches.length === 1 ? matches[0]!.profileId : undefined);
}

/** Browser task and project routes can carry their source in the entry or the hash.
 * Never choose between duplicate claims, even when both currently agree. */
export function parseAppRouteSource(entry: URLSearchParams, route: URLSearchParams):
  { readonly profileId?: string; readonly serverId?: string } | undefined {
  const profiles = [...entry.getAll("profile"), ...route.getAll("profile")];
  const servers = [...entry.getAll("server"), ...route.getAll("server")];
  if (profiles.length > 1 || servers.length > 1 || [...profiles, ...servers].some(value =>
    !boundedIdentity(value) || /[\p{Cc}\uFFFD]/u.test(value))) return;
  return {
    ...(profiles.length ? { profileId: profiles[0]! } : {}),
    ...(servers.length ? { serverId: servers[0]! } : {})
  };
}

/** Shared public task address. The caller validates the scheme and authority. */
export function parseTaskLinkTarget(url: URL) {
  const keys = new Set(["event", "message", "profile", "server"]);
  for (const [key] of url.searchParams) if (!keys.delete(key)) return;
  if (!/^\/[^/]+$/u.test(url.pathname)) return;
  let sessionId: string;
  try { sessionId = decodeURIComponent(url.pathname.slice(1)); } catch { return; }
  if (!boundedIdentity(sessionId)) return undefined;
  const profileId = optionalIdentityQuery(url, "profile");
  const serverId = optionalIdentityQuery(url, "server");
  const messageId = optionalIdentityQuery(url, "message");
  const messageEventId = optionalIdentityQuery(url, "event");
  if (profileId === false || serverId === false || messageId === false || messageEventId === false
    || (messageEventId !== undefined && messageId === undefined)) return undefined;
  return Object.freeze({
    kind: "session" as const,
    sessionId,
    ...(profileId === undefined ? {} : { profileId }),
    ...(serverId === undefined ? {} : { serverId }),
    ...(messageId === undefined ? {} : { messageId }),
    ...(messageEventId === undefined ? {} : { messageEventId })
  });
}

function optionalIdentityQuery(url: URL, key: string): string | undefined | false {
  if (!url.searchParams.has(key)) return undefined;
  const value = url.searchParams.get(key);
  return boundedIdentity(value) ? value : false;
}

function boundedIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 256 && value.trim() === value
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

/** Accept only the public conversation addresses produced by task and group sharing. */
export function parseConversationLink(value: unknown) {
  if (typeof value !== "string" || value.length > 4096 || /[\s\p{Cc}#\\]|%(?![\da-f]{2})/iu.test(value)) return;
  const link = parseNetworkMessageLink(value);
  if (link) return { kind: "groupMessage", link } as const;
  if (!/^joko:\/\/task\/[^/?]+(?:\?.+)?$/u.test(value)) return;
  let url: URL;
  try { url = new URL(value); } catch { return; }
  const task = parseTaskLinkTarget(url);
  if (!task || [task.sessionId, task.serverId, task.messageId, task.messageEventId]
    .some(field => field && /[\p{Cc}\uFFFD]/u.test(field))) return;
  return task;
}

/** Public addresses use the node identity. A saved profile belongs to one installation. */
export function buildPublicTaskLink(input: {
  readonly sessionId: string;
  readonly serverId?: string;
  readonly messageId?: string;
  readonly messageEventId?: string;
}): string {
  if (!boundedIdentity(input.sessionId)
    || (input.serverId !== undefined && !boundedIdentity(input.serverId))
    || (input.messageId !== undefined && !boundedIdentity(input.messageId))
    || (input.messageEventId !== undefined && !boundedIdentity(input.messageEventId))
    || (input.messageEventId !== undefined && input.messageId === undefined)) {
    throw new Error("A public Joko task link requires bounded task and message identities.");
  }
  const query = input.messageId === undefined
    ? ""
    : `?message=${encodeURIComponent(input.messageId)}${input.messageEventId === undefined
      ? "" : `&event=${encodeURIComponent(input.messageEventId)}`}`;
  const source = input.serverId === undefined ? "" : `${query === "" ? "?" : "&"}server=${encodeURIComponent(input.serverId)}`;
  const value = `joko://task/${encodeURIComponent(input.sessionId)}${query}${source}`;
  const parsed = parseConversationLink(value);
  if (parsed?.kind !== "session"
    || parsed.sessionId !== input.sessionId
    || parsed.profileId !== undefined
    || parsed.serverId !== input.serverId
    || parsed.messageId !== input.messageId
    || parsed.messageEventId !== input.messageEventId) {
    throw new Error("The public Joko task link exceeds its canonical handoff boundary.");
  }
  return value;
}

export interface PublicProjectLink {
  readonly projectId: string;
  readonly serverId: string;
}

function projectAddressPart(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/gu, char => "%" + char.charCodeAt(0).toString(16).toUpperCase());
}

/** Share only a backend target ID and its node. Never include a path, local profile or launch URL. */
export function buildPublicProjectLink({ projectId, serverId }: PublicProjectLink): string {
  if (!boundedIdentity(projectId) || !boundedIdentity(serverId) || projectId === "." || projectId === ".."
    || /[\p{Cc}\uFFFD]/u.test(projectId + serverId)) throw new Error("Invalid public project identity.");
  const value = `joko://project/${projectAddressPart(projectId)}?server=${projectAddressPart(serverId)}`;
  if (value.length > 4096) throw new Error("The public project address is too long.");
  return value;
}

export function parsePublicProjectLink(value: unknown): PublicProjectLink | undefined {
  if (typeof value !== "string" || value.length > 4096) return;
  const match = /^joko:\/\/project\/([^/?#]+)\?server=([^&#]+)$/u.exec(value);
  if (!match) return;
  try {
    const link = { projectId: decodeURIComponent(match[1]!), serverId: decodeURIComponent(match[2]!) };
    if (buildPublicProjectLink(link) === value) return link;
  } catch { return; }
}
