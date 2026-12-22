import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { partnerNetworkTopicAccess, type PartnerNetworkRoom } from "@joko/contracts";
import type { MobileIncomingShareGroupDestination } from "./mobile-incoming-share-destinations";
import type { MobilePartnerNetworkApi } from "./mobile-partner-network";

// Native claims accept short, path-safe ids. A remote room id on its own is
// insufficient: the same id can recur on another Home or after a fresh join.
export function networkShareId(shareOwner: string, room: PartnerNetworkRoom) {
  const identity = [shareOwner, room.hostServerId, room.id, room.joinId, room.selfId];
  return "network_" + bytesToHex(sha256(utf8ToBytes(JSON.stringify(identity))));
}

export function acceptsNetworkShare(room: PartnerNetworkRoom) {
  return !!room.hostServerId && !!room.id && !!room.selfId && !room.removedFromList && room.availability === "available"
    && room.state === "active" && !partnerNetworkTopicAccess(room, "").blocked
    && room.members.some(row => row.id === room.selfId && row.kind === "human" && row.state === "joined");
}

export interface NetworkShareDestination extends MobileIncomingShareGroupDestination {
  readonly network: { roomId: string; joinId: string };
  readonly source: string;
}

export function networkShareDestinations(shareOwner: string, rooms: readonly PartnerNetworkRoom[]): NetworkShareDestination[] {
  const rows = new Map<string, NetworkShareDestination | undefined>();
  for (const room of rooms) {
    if (!acceptsNetworkShare(room)) continue;
    const groupId = networkShareId(shareOwner, room);
    rows.set(groupId, rows.has(groupId) ? undefined : {
      groupId, name: room.name, source: room.hostServerId.slice(0, 8) + " / " + room.id.slice(0, 8), network: { roomId: room.id, joinId: room.joinId },
      memberCount: room.members.filter(row => row.state === "joined").length,
      updatedAt: Number(room.updatedAtMs), online: true
    });
  }
  return [...rows.values()].filter(item => item !== undefined).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function verifyNetworkShare(api: MobilePartnerNetworkApi, destination: NetworkShareDestination, profileId: string, signal: AbortSignal) {
  if (!api.attachmentPicker || api.attachmentPicker.profileId !== profileId) return false;
  const response = await api.getPartnerNetwork(destination.network, { signal });
  signal.throwIfAborted();
  const room = response.snapshot?.room;
  return !!room && acceptsNetworkShare(room) && networkShareId(api.attachmentPicker.shareOwner, room) === destination.groupId;
}
