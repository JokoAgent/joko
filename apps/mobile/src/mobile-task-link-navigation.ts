import { parseConversationLink, taskLinkSourceProfileId } from "@joko/contracts";
import type { MobileState } from "./mobile-client";

interface TaskLocation {
  readonly profileId: string;
  readonly serverId: string;
  readonly connectionId: string;
  readonly deviceId: string;
  readonly sessionId: string;
}

export interface MobileTaskPath extends TaskLocation {
  readonly previous?: MobileTaskPath;
}

export interface MobileTaskLinkNavigation {
  readonly source: MobileTaskPath;
  readonly destination: MobileTaskPath;
  readonly url: string;
}

function savedLocation(state: MobileState, profileId: string, sessionId: string): TaskLocation | undefined {
  const sources = state.saved.filter(row => row.profileId === profileId);
  if (sources.length !== 1) return;
  const { serverId, deviceId, connectionId, credentialState } = sources[0]!;
  if (!serverId || !deviceId || !connectionId || ["missing", "unreadable", "identity-conflict"].includes(credentialState)) return;
  return { profileId, serverId, deviceId, connectionId, sessionId };
}

export function taskLocationAvailable(state: MobileState, location: TaskLocation) {
  const saved = savedLocation(state, location.profileId, location.sessionId);
  return saved?.connectionId === location.connectionId && saved.deviceId === location.deviceId && saved.serverId === location.serverId;
}

export function taskLocationSelected(state: MobileState, location: TaskLocation) {
  return state.status === "connected" && state.taskSource?.kind !== "joined" && state.activeProfileId === location.profileId
    && state.node?.serverId === location.serverId && state.selectedId === location.sessionId && taskLocationAvailable(state, location)
    && state.owner?.sessions.filter(row => row.sessionId === location.sessionId).length === 1;
}

// A drill-down retains only task and pairing identities. Back goes through the same authenticated selection as forward.
export function planMobileTaskLink(state: MobileState, path: MobileTaskPath | undefined, href?: string): MobileTaskLinkNavigation | undefined {
  if (!state.activeProfileId || !state.selectedId) return;
  const source: MobileTaskPath | undefined = path && taskLocationSelected(state, path) ? path : savedLocation(state, state.activeProfileId, state.selectedId);
  if (!source || !taskLocationSelected(state, source)) return;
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
    const task = savedLocation(state, profileId, link.sessionId);
    if (!task) return;
    destination = taskLocationSelected(state, task) ? source : { ...task, previous: source };
    if (link.messageId) query.set("message", link.messageId);
    if (link.messageEventId) query.set("event", link.messageEventId);
  }
  query.set("profile", destination.profileId);
  query.set("server", destination.serverId);
  return { source, destination, url: "joko://task/" + encodeURIComponent(destination.sessionId) + "?" + query.toString() };
}
