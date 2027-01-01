import { networkGroupRoute, olderPartnerRoom, type NetworkMessageLink, type PartnerNetworkRoom } from "@joko/contracts";
import type { ConnectionProfile } from "./model.js";
import type { PartnerNetworkApi } from "./partner-network-api.js";

export function networkLinkRoute(profile: ConnectionProfile, connectionGeneration: number, link: NetworkMessageLink) {
  const { groupId, position } = link;
  return { kind: "partners", profileId: profile.id, groupId, groupMessage: {
    kind: "groupMessage", groupId, profileId: profile.id, serverId: profile.serverId, deviceId: profile.deviceId,
    connectionGeneration, messageId: position.messageId, sequence: String(position.sequence), threadRootId: position.threadRootId
  } } as const;
}

function joined(room: PartnerNetworkRoom): boolean {
  return !room.removedFromList && room.availability === "available" && (room.state === "active" || room.state === "archived")
    && room.members.some(member => member.id === room.selfId && member.kind === "human" && member.state === "joined");
}

/** Follow a public link using the original paired connection's permissions.
 * Unlike a notification, a link can address a read message or one's own reply. */
export async function verifyNetworkMessageLink(
  api: Pick<PartnerNetworkApi, "listPartnerNetwork" | "getPartnerNetwork">,
  serverId: string, link: NetworkMessageLink, signal: AbortSignal
): Promise<boolean> {
  if (link.serverId !== serverId || signal.aborted) return false;
  const { groupId, position } = link;
  const matches = (await api.listPartnerNetwork({}, { signal })).rooms.filter(room => networkGroupRoute(room) === groupId);
  const original = matches[0];
  if (signal.aborted || matches.length !== 1 || !original || !joined(original)) return false;
  const { snapshot } = await api.getPartnerNetwork({
    roomId: original.id, joinId: original.joinId, history: { selection: { case: "window",
      value: { threadRootId: position.threadRootId, aroundMessageId: position.messageId, limit: 1 } } }
  }, { signal });
  const room = snapshot?.room, page = snapshot?.history;
  if (signal.aborted || !room || !joined(room) || room.id !== original.id || room.joinId !== original.joinId
    || room.hostServerId !== original.hostServerId || room.selfId !== original.selfId || olderPartnerRoom(room, original)
    || !page || page.entries.length !== 1 || page.anchorSequence !== position.sequence) return false;
  const message = page.entries[0]?.message, root = page.threadRoot;
  if (!message || message.deleted || message.id !== position.messageId || message.sequence !== position.sequence
    || message.threadRootId !== position.threadRootId) return false;
  return position.threadRootId === "" ? !root : !!root && !root.deleted && !root.threadRootId && root.id === position.threadRootId;
}
