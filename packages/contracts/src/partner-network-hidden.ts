import type { PartnerNetworkRoom } from "./gen/joko/v1/partner_network_pb.js";
import { partnerMutationWasRejected } from "./partner-autonomy.js";
import { isJoinedPartnerNetworkGroup } from "./partner-network.js";

type RestoreRequest = {
  roomId: string; joinId: string; actorId: string; operationId: string; expectedRevision: bigint; action: "restore-list";
};
interface Directory {
  listPartnerNetwork(request: {}, options: { signal: AbortSignal }): Promise<{ rooms: PartnerNetworkRoom[] }>;
  managePartnerNetwork(request: RestoreRequest, options: { signal: AbortSignal }): Promise<{ room?: PartnerNetworkRoom }>;
}

export function isHiddenPartnerNetworkGroup(room: PartnerNetworkRoom): boolean {
  return room.removedFromList && isJoinedPartnerNetworkGroup(room);
}

function identity(room: PartnerNetworkRoom): string {
  return JSON.stringify([room.hostServerId, room.id, room.joinId, room.selfId]);
}

/** Only a private directory or conversation snapshot can retire a saved group composer. */
export function partnerNetworkDraftRemoved(room: PartnerNetworkRoom): boolean {
  return !!room.id && !!room.hostServerId && !!room.selfId && room.revision > 0n && room.availability === "available"
    && (room.removedFromList || room.state === "dissolved")
    && room.members.some(actor => actor.id === room.selfId && actor.kind === "human" && actor.state === "joined");
}

/** A removal receipt belongs to one membership on one host. A failed read or ordinary archive never discards drafts. */
export function confirmedPartnerNetworkRemoval(
  original: PartnerNetworkRoom, action: string, result?: PartnerNetworkRoom
): boolean {
  if (!result || !original.id || !original.hostServerId || !original.selfId || original.revision <= 0n
    || identity(original) !== identity(result) || result.revision !== original.revision + 1n) return false;
  if (action === "remove-list") return result.removedFromList && result.availability === "available"
    && result.state === original.state;
  if (action === "leave") return result.availability === "denied"
    && result.members.some(actor => actor.id === original.selfId && actor.kind === "human" && actor.state === "left");
  return action === "dissolve" && original.state !== "dissolved" && result.state === "dissolved";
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
          if (restored && identity(restored) === key && isJoinedPartnerNetworkGroup(restored) && !restored.removedFromList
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
