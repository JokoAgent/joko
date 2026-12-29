import { timestampMs } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { capabilityNames, readSubscriptionCapacity, type MenubarSubscriptionInput, type PluginEngineAccountPool, type PluginEngineAccountsApi } from "@joko/contracts";
import type { ProviderRuntimeView } from "./model.js";

type Quota = Pick<MenubarSubscriptionInput, "account" | "plan" | "windows" | "balances" | "updatedAtMs" | "consuming"> & { readonly id: string };
interface ProviderQuotas { readonly providerId: string; readonly accounts: readonly Quota[] }
export interface DesktopPluginQuotas {
  readonly byRoute: ReadonlyMap<string, ProviderQuotas>;
  readonly unreachable: readonly string[];
}

export const pluginQuotaRoute = (backendId: string, providerId?: string): string => JSON.stringify([backendId, providerId ?? null]);
export const temporarilyUnavailable = (error: unknown): boolean =>
  error instanceof ConnectError && (error.code === Code.Unavailable || error.code === Code.DeadlineExceeded);

function publicQuotas(pool: PluginEngineAccountPool, remote: boolean): ProviderQuotas {
  const managed = pool.methods.length > 0;
  const accounts = pool.accounts.flatMap((row): Quota[] => {
    if (!row.quota || row.paused || (managed ? !["signed-in", "limited"].includes(row.state) : !row.original)) return [];
    const windows = row.quota.windows.map(window => ({ kind: "custom" as const, label: window.label,
      models: window.models?.ids,
      ...(window.capacity ? { capacity: readSubscriptionCapacity(window.capacity) } : {}),
      usedPercent: 100 - window.remainingPercent, resetsAtMs: window.resetsAt ? timestampMs(window.resetsAt) : null,
      windowMinutes: window.windowMinutes ?? 0 }));
    const balances = row.quota.balances.flatMap(row => {
      const amount = Number(row.amount);
      return /^[A-Z]{3}$/u.test(row.currency) && row.amount.trim() && Number.isFinite(amount) ? [{ currency: row.currency, amount }] : [];
    });
    return [{ id: row.id, account: managed && row.identity ? row.identity : null, plan: managed && row.plan ? row.plan : null,
      windows, balances, updatedAtMs: row.quota.observedAt ? timestampMs(row.quota.observedAt) : null, consuming: !remote && row.running > 0 }];
  });
  return { providerId: pool.providerId, accounts };
}

export async function readDesktopPluginQuotas(api: Pick<PluginEngineAccountsApi, "read"> | undefined, providers: readonly ProviderRuntimeView[],
  refresh: boolean, remote: boolean, signal: AbortSignal, check: () => void): Promise<DesktopPluginQuotas> {
  const byRoute = new Map<string, ProviderQuotas>(), unreachable: string[] = [];
  if (!api) return { byRoute, unreachable };
  const seen = new Set<string>();
  for (const provider of providers) {
    if (provider.routingEnabled === false || !provider.capabilities.has(capabilityNames.providerEngineAccountUsage)) continue;
    // An owner-linked computer publishes only its original engine. Let its service resolve the base pool.
    const providerId = remote ? undefined : provider.id, route = pluginQuotaRoute(provider.backendId, providerId);
    if (seen.has(route)) continue;
    seen.add(route); check();
    try {
      const pool = await api.read(provider.backendId, refresh, signal, undefined, providerId);
      check();
      if (pool.backendId === provider.backendId && (!providerId || pool.providerId === providerId)) byRoute.set(route, publicQuotas(pool, remote));
    } catch (error) {
      check();
      if (temporarilyUnavailable(error)) unreachable.push(route);
    }
  }
  return { byRoute, unreachable };
}

export function retainUnreachablePluginQuotas(current: DesktopPluginQuotas, previous?: DesktopPluginQuotas): DesktopPluginQuotas {
  if (!previous || !current.unreachable.length) return current;
  const byRoute = new Map(current.byRoute);
  for (const key of current.unreachable) {
    const old = previous.byRoute.get(key);
    if (old) byRoute.set(key, old);
  }
  return { ...current, byRoute };
}
