import type { PartnerNetworkRoom } from "./gen/joko/v1/partner_network_pb.js";
import { partnerMutationWasRejected } from "./partner-autonomy.js";

type RestoreRequest = {
  roomId: string; joinId: string; actorId: string; operationId: string; expectedRevision: bigint; action: "restore-list";
};
interface Directory {
  listPartnerNetwork(request: {}, options: { signal: AbortSignal }): Promise<{ rooms: PartnerNetworkRoom[] }>;
  managePartnerNetwork(request: RestoreRequest, options: { signal: AbortSignal }): Promise<{ room?: PartnerNetworkRoom }>;
}

function joined(room: PartnerNetworkRoom): boolean {
  if (!room.id || !room.hostServerId || !room.selfId || room.revision <= 0n
    || room.state !== "active" || room.availability !== "available") return false;
  const self = room.members.filter(actor => actor.id === room.selfId);
  return self.length === 1 && self[0]?.kind === "human" && self[0].state === "joined";
}

export function isHiddenPartnerNetworkGroup(room: PartnerNetworkRoom): boolean {
  return room.removedFromList && joined(room);
}

function identity(room: PartnerNetworkRoom): string {
  return JSON.stringify([room.hostServerId, room.id, room.joinId, room.selfId]);
}

/** One authenticated directory view. A retry is valid only for the same hidden membership and revision. */
export class HiddenPartnerNetworkGroups {
  readonly #pending = new Map<string, RestoreRequest>();
  #lifetime?: AbortController;
  rooms: readonly PartnerNetworkRoom[] = [];
  busy = false;
  error?: "denied" | "restoreChanged" | "restoreUnknown" | "unavailable";

  constructor(private readonly api: Directory, private readonly newId: () => string,
    private readonly changed: () => void, private readonly refreshDirectory: () => void) {}

  start(): () => void {
    const lifetime = new AbortController();
    this.#lifetime = lifetime;
    this.busy = false;
    void this.run();
    return () => lifetime.abort();
  }

  async run(room?: PartnerNetworkRoom): Promise<void> {
    const signal = this.#lifetime?.signal;
    if (!signal || signal.aborted || this.busy || room && (!this.rooms.includes(room) || !isHiddenPartnerNetworkGroup(room))) return;
    this.busy = true;
    this.error = undefined;
    this.changed();
    try {
      if (room) {
        const key = identity(room);
        const previous = this.#pending.get(key);
        const request: RestoreRequest = previous?.expectedRevision === room.revision ? previous : {
          roomId: room.id, joinId: room.joinId, actorId: room.selfId, expectedRevision: room.revision,
          action: "restore-list", operationId: this.newId()
        };
        this.#pending.set(key, request);
        try {
          const result = await this.api.managePartnerNetwork(request, { signal });
          if (signal.aborted) return;
          const restored = result.room;
          if (restored && identity(restored) === key && joined(restored) && !restored.removedFromList
            && restored.revision === request.expectedRevision + 1n) {
            this.#pending.delete(key);
            this.rooms = this.rooms.filter(item => item !== room);
            this.refreshDirectory();
            return;
          }
          this.error = "restoreUnknown";
        } catch (reason) {
          if (signal.aborted) return;
          if (partnerMutationWasRejected(reason)) {
            this.#pending.delete(key);
            this.error = denied(reason) ? "denied" : "restoreChanged";
          } else this.error = "restoreUnknown";
        }
        this.refreshDirectory();
      }
      this.rooms = [];
      const { rooms } = await this.api.listPartnerNetwork({}, { signal });
      if (signal.aborted) return;
      this.rooms = rooms.filter(isHiddenPartnerNetworkGroup);
      for (const [key, request] of this.#pending) {
        if (!this.rooms.some(item => identity(item) === key && item.revision === request.expectedRevision)) this.#pending.delete(key);
      }
    } catch (reason) {
      if (signal.aborted) return;
      this.rooms = [];
      this.error = denied(reason) ? "denied" : this.error ?? "unavailable";
    } finally {
      if (!signal.aborted) { this.busy = false; this.changed(); }
    }
  }
}

function denied(reason: unknown): boolean {
  const code = reason && typeof reason === "object" && "code" in reason ? reason.code : undefined;
  return code === 7 || code === 16; // PermissionDenied or Unauthenticated
}
