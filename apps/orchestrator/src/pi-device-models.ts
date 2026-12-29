import { deviceModelSnapshot, nativePiDeviceAccounts, piProviderModel, type PiDeviceCatalogEntry } from "@joko/adapter-pi";
import { operationBodyHash, type OperationalStore } from "@joko/store";
import { discoveredManagedModel, type ProviderCatalogManager } from "./credential-manager.js";
import { fetchProviderModels, type DiscoveredProviderModel } from "./provider-model-discovery.js";
import type { PiOAuthCredential } from "./pi-provider-auth-supervisor.js";

const accounts = nativePiDeviceAccounts();
type Route = typeof accounts.routes[number];
interface Catalog {
  readonly grant: string;
  readonly rows: readonly PiDeviceCatalogEntry[];
}

export function deviceCatalogKey(id: string): string {
  return "pi_device_models." + id;
}

function forRoute(route: Route, model: DiscoveredProviderModel): PiDeviceCatalogEntry[] {
  if (accounts.isChinaPlanModel(route.id, model.id)) {
    const ceiling = model.metadata?.contextWindowMax;
    return ceiling === undefined ? [] : [{ modelId: model.id, contextWindowMax: ceiling }];
  }
  const flash = route.id === "minimax-cn-plan" && model.id === "DeepSeek-Flash";
  if (!flash && route.id !== "nous-portal") return [];
  // An explicit catalog denial or supplied efforts outrank plan defaults.
  const metadata = flash ? { efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high", ...model.metadata } : model.metadata;
  const row = discoveredManagedModel({ ...model, metadata }, route.api);
  if (!row.defaultVisible || row.input && !row.input.includes("text")) return [];
  const projected = piProviderModel({ id: route.id, api: route.api, baseUrl: route.baseUrl, models: [row] }, row);
  const quote = route.id === "nous-portal" && model.tokenQuote?.baseUrl === route.baseUrl + "/" ? model.tokenQuote.prices : undefined;
  return [deviceModelSnapshot({
    ...projected, displayName: projected.displayName.length > 256 ? model.id : projected.displayName, cost: quote ?? {},
    pricing: quote && { source: "upstream", currencyCode: "USD",
      cacheReadAvailable: quote.cacheRead !== undefined, cacheWriteAvailable: quote.cacheWrite !== undefined }
  })];
}

/** Only public catalog fields and an opaque grant fingerprint survive service restart. */
export function deviceModelCatalog(route: Route, providers: ProviderCatalogManager, store: OperationalStore, scope: string) {
  const key = deviceCatalogKey(route.id);
  let catalog = store.findSetting<Catalog>("service", scope, key)?.value;
  return {
    list(grantId: string): readonly PiDeviceCatalogEntry[] {
      return catalog?.grant === operationBodyHash(grantId) ? catalog.rows : [];
    },
    async prepare(credential: PiOAuthCredential, signal: AbortSignal): Promise<() => void> {
      const source = accounts.grant(route.id, credential);
      if (!source) throw new Error("Unverified device model source.");
      const generation = providers.generation;
      const check = () => {
        signal.throwIfAborted();
        const stored = providers.readNativeCredential(route.id);
        if (!stored || providers.generation !== generation || !providers.get(providers.nativeAuthenticationBackendId, route.id).enabled
          || operationBodyHash(JSON.parse(stored.serializedCredential)) !== operationBodyHash(credential)) {
          throw new Error("Device model authorization changed.");
        }
      };
      check();
      const models = await fetchProviderModels({
        baseUrl: route.baseUrl, api: route.api, headers: { authorization: "Bearer " + credential.access }, signal
      });
      check();
      const rows = models.flatMap(model => forRoute(route, model));
      const text = JSON.stringify(rows);
      if (route.id === "nous-portal" && !rows.length || [credential.access, credential.refresh].some(secret => text.includes(secret))) {
        throw new Error("Invalid device model directory.");
      }
      return () => {
        check();
        const next = { grant: operationBodyHash(source.grantId), rows };
        store.setSetting("service", scope, key, next);
        catalog = next;
      };
    }
  };
}
