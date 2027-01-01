import { parseConversationLink, taskLinkSourceProfileId } from "@joko/contracts";
import type { MobileState } from "./mobile-client";

interface LinkOwner {
  readonly profileId: string;
  readonly serverId: string;
  readonly connectionId: string;
  readonly deviceId: string;
}

export interface MobileTaskPath extends LinkOwner {
  readonly sessionId: string;
  readonly previous?: MobileTaskPath;
}

export interface MobileTaskLinkNavigation {
  readonly source: MobileTaskPath;
  readonly destination: MobileTaskPath;
  readonly url: string;
}

export type MobileConversationNavigation = MobileTaskLinkNavigation | {
  readonly source: MobileTaskPath;
  readonly destination: LinkOwner & { readonly groupId: string };
  readonly url: string;
};

function savedOwner(state: MobileState, profileId: string): LinkOwner | undefined {
  const sources = state.saved.filter(row => row.profileId === profileId);
  if (sources.length !== 1) return;
  const { serverId, deviceId, connectionId, credentialState } = sources[0]!;
  if (!serverId || !deviceId || !connectionId || ["missing", "unreadable", "identity-conflict"].includes(credentialState)) return;
  return { profileId, serverId, deviceId, connectionId };
}

export function taskLocationAvailable(state: MobileState, location: LinkOwner) {
  const saved = savedOwner(state, location.profileId);
  return saved?.connectionId === location.connectionId && saved.deviceId === location.deviceId && saved.serverId === location.serverId;
}

export function taskLocationSelected(state: MobileState, location: MobileTaskPath) {
  return state.status === "connected" && state.taskSource?.kind !== "joined" && state.activeProfileId === location.profileId
    && state.node?.serverId === location.serverId && state.selectedId === location.sessionId && taskLocationAvailable(state, location)
    && state.owner?.sessions.filter(row => row.sessionId === location.sessionId).length === 1;
}

function currentPath(state: MobileState, path: MobileTaskPath | undefined): MobileTaskPath | undefined {
  if (!state.activeProfileId || !state.selectedId) return;
  if (path && taskLocationSelected(state, path)) return path;
  const owner = savedOwner(state, state.activeProfileId);
  const source = owner && { ...owner, sessionId: state.selectedId };
  return source && taskLocationSelected(state, source) ? source : undefined;
}

export function planMobileGroupLink(state: MobileState, path: MobileTaskPath | undefined, url: string): MobileConversationNavigation | undefined {
  const source = currentPath(state, path);
  const target = parseConversationLink(url);
  if (!source || target?.kind !== "groupMessage") return;
  const profile = taskLinkSourceProfileId(state.saved, state.activeProfileId, undefined, target.link.serverId);
  const owner = profile && savedOwner(state, profile);
  if (!owner) return;
  return { source, destination: { ...owner, groupId: target.link.groupId }, url };
}

// A drill-down retains only task and pairing identities. Back goes through the same authenticated selection as forward.
export function planMobileTaskLink(state: MobileState, path: MobileTaskPath | undefined, href?: string): MobileTaskLinkNavigation | undefined {
  const source = currentPath(state, path);
  if (!source) return;
  let destination: MobileTaskPath;
  const query = new URLSearchParams();
  if (href === undefined) {
    if (!source.previous || !taskLocationAvailable(state, source.previous)) return;
    destination = source.previous;
  } else {
    const link = parseConversationLink(href);
    if (link?.kind !== "session") return;
    const profileId = taskLinkSourceProfileId(state.saved, state.activeProfileId, link.profileId, link.serverId);
    if (!profileId) return;
    const owner = savedOwner(state, profileId);
    if (!owner) return;
    const task = { ...owner, sessionId: link.sessionId };
    destination = taskLocationSelected(state, task) ? source : { ...task, previous: source };
    if (link.messageId) query.set("message", link.messageId);
    if (link.messageEventId) query.set("event", link.messageEventId);
  }
  query.set("profile", destination.profileId);
  query.set("server", destination.serverId);
  return { source, destination, url: "joko://task/" + encodeURIComponent(destination.sessionId) + "?" + query.toString() };
}
