import { createClient, type Client, type Transport } from "@connectrpc/connect";
import { PartnerNetworkService, type ViewedPartnerNetworkRoom } from "@joko/contracts";

export type PartnerNetworkApi = Client<typeof PartnerNetworkService> & {
  recordViewedRoom?(row: ViewedPartnerNetworkRoom, signal: AbortSignal): Promise<void>;
};

/** The normal authenticated connection owns this generated, room-limited client. */
export function createPartnerNetworkApi(transport: Transport, lifetime: AbortSignal, assertCurrent: () => void): Client<typeof PartnerNetworkService> {
  const rpc = createClient(PartnerNetworkService, transport);
  return Object.fromEntries(Object.entries<(request: never, options: { signal: AbortSignal }) => Promise<unknown>>(rpc).map(([name, method]) => [name,
    async (request: never, options?: { readonly signal?: AbortSignal }) => {
      const signal = options?.signal ? AbortSignal.any([lifetime, options.signal]) : lifetime;
      signal.throwIfAborted(); assertCurrent(); const result = await method(request, { signal }); signal.throwIfAborted(); assertCurrent(); return result;
    }
  ])) as Client<typeof PartnerNetworkService>;
}
