import { createClient, type Client, type Transport } from "@connectrpc/connect";
import { PartnerNetworkService, type PartnerNetworkRoom, type ViewedPartnerNetworkRoom } from "@joko/contracts";
import { roomPositionOwner } from "./mobile-network-reading";

export interface MobileHomeNetworkGroups {
  list(signal: AbortSignal): Promise<readonly PartnerNetworkRoom[]>;
  readAvatar(room: PartnerNetworkRoom, signal: AbortSignal): Promise<Uint8Array>;
}

export interface MobileHomeNetworkSelection {
  readonly ownerKey: string;
  readonly room: PartnerNetworkRoom;
}

export async function listHomeNetworkGroups(api: Pick<MobilePartnerNetworkApi, "listPartnerNetwork">, signal: AbortSignal) {
  const { rooms } = await api.listPartnerNetwork({}, { signal });
  signal.throwIfAborted();
  const live = rooms.filter(room => room.state === "active" && !room.removedFromList && room.availability === "available"
    && room.hostServerId && room.id && room.selfId && room.members.some(member => member.id === room.selfId
      && member.kind === "human" && member.state === "joined"));
  const keys = new Set(live.map(room => roomPositionOwner("", room)));
  if (keys.size !== live.length) throw new Error("Ambiguous group membership.");
  return live;
}

export type MobilePartnerNetworkApi = Client<typeof PartnerNetworkService> & { readonly ownerKey: string;
  readonly attachmentPicker?: import("./mobile-network-attachments").MobileNetworkPicker;
  recordViewedRoom?(row: ViewedPartnerNetworkRoom, signal: AbortSignal): Promise<void> };
export function createMobilePartnerNetworkApi(transport: Transport, ownerKey: string, assertCurrent: (signal: AbortSignal) => void): MobilePartnerNetworkApi {
  const client = createClient(PartnerNetworkService, transport);
  return { ownerKey, ...Object.fromEntries(Object.entries<(request: never, options: { signal: AbortSignal }) => Promise<unknown>>(client).map(([name, method]) => [name,
    async (request: never, options?: { readonly signal?: AbortSignal }) => {
      const signal = options?.signal ?? new AbortController().signal;
      signal.throwIfAborted(); assertCurrent(signal); const result = await method(request, { signal }); signal.throwIfAborted(); assertCurrent(signal); return result;
    }
  ])) } as MobilePartnerNetworkApi;
}
