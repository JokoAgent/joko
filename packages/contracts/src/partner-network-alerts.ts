import type { PartnerNetworkAlert, PartnerNetworkRoom, PartnerNetworkSnapshot } from "./gen/joko/v1/partner_network_pb.js";
import { olderPartnerRoom, partnerNetworkAttention } from "./partner-network.js";

export type NetworkMessagePosition = Pick<PartnerNetworkAlert, "messageId" | "threadRootId" | "sequence">;

export interface PartnerNetworkAlertDestination {
  readonly kind: "groupMessage";
  readonly profileId: string;
  readonly serverId: string;
  readonly deviceId: string;
  readonly connectionGeneration: number;
  readonly groupId: string;
  readonly messageId: string;
  readonly threadRootId: string;
  readonly sequence: string;
}

export function networkGroupRoute(room: Pick<PartnerNetworkRoom, "joinId" | "id">) {
  return `network:${room.joinId || "host"}:${room.id}`;
}

export function currentNetworkAlert(room: PartnerNetworkRoom, position: NetworkMessagePosition) {
  return partnerNetworkAttention(room) && room.members.some(member => member.id === room.selfId && member.kind === "human" && member.state === "joined")
    && position.sequence > 0n && position.sequence <= room.latestSequence && !!position.messageId
    && room.notifications!.alerts.some(item => item.messageId === position.messageId
      && item.threadRootId === position.threadRootId && item.sequence === position.sequence);
}

// One tracker per authenticated connection. Snapshots at startup, membership
// replacement and preference changes establish a baseline without replaying history.
export class PartnerNetworkAlertTracker {
  #positions = new Map<string, { sequence: bigint; revision: bigint; readerRevision: bigint; preference: bigint }>();

  observe(rooms: readonly PartnerNetworkRoom[]) {
    const next = new Map<string, { sequence: bigint; revision: bigint; readerRevision: bigint; preference: bigint }>();
    const pending: { room: PartnerNetworkRoom; position: NetworkMessagePosition }[] = [];
    for (const room of rooms) {
      if (!room.notifications || room.state !== "active" || room.availability !== "available" || room.removedFromList) continue;
      const key = JSON.stringify([room.hostServerId, room.id, room.joinId, room.selfId]);
      const previous = this.#positions.get(key);
      if (previous && (room.revision < previous.revision || room.readerRevision < previous.readerRevision
        || room.latestSequence < previous.sequence || room.notifications.revision < previous.preference)) {
        next.set(key, previous);
        continue;
      }
      next.set(key, { sequence: room.latestSequence, revision: room.revision, readerRevision: room.readerRevision, preference: room.notifications.revision });
      if (!previous || previous.preference !== room.notifications.revision || room.notifications.alerts.length > 100) continue;
      const seen = new Set<string>();
      for (const position of room.notifications.alerts) {
        if (position.sequence <= previous.sequence || seen.has(position.messageId) || !currentNetworkAlert(room, position)) continue;
        seen.add(position.messageId);
        pending.push({ room, position });
      }
    }
    this.#positions = next;
    return pending;
  }
}

export function resolveNetworkAlert(original: PartnerNetworkRoom, position: NetworkMessagePosition, snapshot?: Pick<PartnerNetworkSnapshot, "room" | "messages">) {
  const room = snapshot?.room;
  if (!room || room.id !== original.id || room.joinId !== original.joinId || room.hostServerId !== original.hostServerId
    || room.selfId !== original.selfId || olderPartnerRoom(room, original) || room.notifications?.revision !== original.notifications?.revision
    || !currentNetworkAlert(room, position)) return;
  return snapshot.messages.find(message => message.id === position.messageId && message.sequence === position.sequence
    && message.threadRootId === position.threadRootId && !message.deleted && message.authorId !== room.selfId);
}
