import type { PartnerNetworkMessage, PartnerNetworkMessageReaders, PartnerNetworkRoom, PartnerNetworkSnapshot } from "./gen/joko/v1/partner_network_pb.js";
import { olderPartnerRoom } from "./partner-network.js";

interface ReadersApi {
  getPartnerNetwork(request: { roomId: string; joinId: string; readersMessageId: string },
    options: { signal: AbortSignal }): Promise<{ snapshot?: PartnerNetworkSnapshot }>;
}

function joined(room: PartnerNetworkRoom) {
  return room.availability === "available" && room.state !== "dissolved"
    && room.members.some(member => member.id === room.selfId && member.kind === "human" && member.state === "joined");
}

export function canViewPartnerReaders(room: PartnerNetworkRoom, message: PartnerNetworkMessage) {
  return message.authorId === room.selfId && !message.deleted && (!message.kind || message.kind === "message")
    && message.readByOthers !== undefined && joined(room);
}

// Scoped to the current room visit. A details response must never replace a
// timeline window or its read cursors, including when the window was paged.
export class PartnerMessageReaders {
  #request = 0;
  #source?: { room: PartnerNetworkRoom; id: string; read: boolean };
  result?: PartnerNetworkMessageReaders;
  failed = false;

  constructor(private readonly api: ReadersApi, private readonly signal: AbortSignal, private readonly changed: () => void) {}

  get open() { return this.#source !== undefined; }
  close() {
    this.#request++;
    this.#source = this.result = undefined;
    this.failed = false;
    this.changed();
  }
  current(room: PartnerNetworkRoom | undefined, messages: readonly PartnerNetworkMessage[]) {
    const source = this.#source;
    if (!room || !source || this.signal.aborted || room.id !== source.room.id || room.joinId !== source.room.joinId
      || room.hostServerId !== source.room.hostServerId || room.selfId !== source.room.selfId) return;
    return messages.find(message => message.id === source.id && canViewPartnerReaders(room, message));
  }
  sync(room: PartnerNetworkRoom | undefined, message: PartnerNetworkMessage | undefined) {
    if (!this.#source) return;
    if (!room || !message) this.close();
    else if (message.readByOthers !== this.#source.read || room.revision !== this.#source.room.revision) void this.show(room, message);
  }
  async show(room: PartnerNetworkRoom, message: PartnerNetworkMessage) {
    if (this.signal.aborted || !canViewPartnerReaders(room, message)) return;
    const request = ++this.#request;
    this.#source = { room, id: message.id, read: !!message.readByOthers };
    this.failed = false;
    this.result = undefined;
    this.changed();
    try {
      const { snapshot } = await this.api.getPartnerNetwork({ roomId: room.id, joinId: room.joinId, readersMessageId: message.id }, { signal: this.signal });
      if (request !== this.#request || this.signal.aborted) return;
      const current = snapshot?.room, result = snapshot?.messageReaders;
      if (!current || !joined(current) || olderPartnerRoom(current, room) || current.id !== room.id || current.joinId !== room.joinId
        || current.hostServerId !== room.hostServerId || current.selfId !== room.selfId || result?.messageId !== message.id
        || result.readCount > result.eligibleCount || (message.readByOthers && !result.readCount)
        || result.readers.length !== (result.listed ? result.readCount : 0)
        || result.readers.some(reader => !reader.actorId || reader.actorId === room.selfId)
        || new Set(result.readers.map(reader => reader.actorId)).size !== result.readers.length) {
        this.failed = true;
      } else this.result = result;
    } catch {
      if (request !== this.#request || this.signal.aborted) return;
      this.failed = true;
    }
    this.changed();
  }
}
