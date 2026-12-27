import type { MenubarSourceInput, MenubarSubscriptionInput, SubscriptionQuotaPool } from "@joko/contracts";
import type { DesktopMenuBarSource } from "./desktop-menu-bar.js";
import type { ProviderRuntimeView } from "./model.js";

const address = (node: string, backend: string, provider: string) => JSON.stringify([node, backend, provider]);

/** Use a single live owner directory. No transitive joins across different
 * observers, account labels, reset times or coincidentally equal balances. */
export function menuQuotaPools(owner: DesktopMenuBarSource | undefined, pools: readonly SubscriptionQuotaPool[] = []) {
  const members = new Map<string, { pool: number; generation: bigint } | null>();
  const add = (key: string, pool: number, generation: bigint) => {
    members.set(key, members.has(key) ? null : { pool, generation });
  };
  if (owner) pools.forEach(({ routes }, pool) => {
    if (routes.length < 2) return;
    for (const route of routes) {
      const { backendId, providerId, nodeId, nativeBackendId, instanceGeneration } = route;
      if (!nodeId || !backendId || !nativeBackendId || !providerId || instanceGeneration <= 0n) continue;
      if (nodeId !== owner.profile.serverId) {
        // The controller must still have this exact paired (never shared) route.
        const paired = owner.snapshot.models.some(model => model.available && model.routingEnabled !== false
          && model.backendId === backendId && model.providerId === providerId
          && model.source?.kind === "device" && model.source.nodeId === nodeId);
        if (!paired) continue;
        const hosted = owner.snapshot.backends.find(backend => backend.id === backendId)?.instanceGeneration;
        if (hosted && Number.isSafeInteger(hosted)) add(address(owner.profile.serverId, backendId, providerId), pool, BigInt(hosted));
      } else if (backendId !== nativeBackendId) continue;
      add(address(nodeId, nativeBackendId, providerId), pool, instanceGeneration);
    }
  });

  const cards = new Map<string, MenubarSubscriptionInput[]>();
  return {
    observe(source: DesktopMenuBarSource, provider: ProviderRuntimeView, bucket: string | undefined, card: MenubarSubscriptionInput, now: number) {
      if (provider.kind !== "subscription" || provider.authenticationState !== "authenticated"
        || !card.windows.some(row => row.kind !== "scoped" && (row.resetsAtMs === null || row.resetsAtMs > now))) return;
      const member = members.get(address(source.profile.serverId, provider.backendId, provider.id));
      const backend = source.snapshot.backends.find(row => row.id === provider.backendId);
      if (!member || !backend?.instanceGeneration || !Number.isSafeInteger(backend.instanceGeneration)
        || backend.health === "unavailable" || BigInt(backend.instanceGeneration) !== member.generation) return;
      const key = JSON.stringify([member.pool, bucket ?? null]);
      const rows = cards.get(key) ?? [];
      rows.push(card);
      cards.set(key, rows);
    },
    distinct(sources: MenubarSourceInput[]) {
      const removed = new Set<string>();
      for (const candidates of cards.values()) {
        if (candidates.length < 2) continue;
        // Never transplant a remote action or sum duplicated capacity. Keep
        // the local card, or the most recent report among remote computers.
        const winner = candidates.find(row => !row.device) ?? candidates.reduce((a, b) =>
          (b.updatedAtMs ?? 0) > (a.updatedAtMs ?? 0) ? b : a);
        winner.consuming = candidates.some(row => row.consuming);
        for (const row of candidates) if (row !== winner) removed.add(row.id);
      }
      return sources.filter(row => !removed.has(row.id));
    }
  };
}
