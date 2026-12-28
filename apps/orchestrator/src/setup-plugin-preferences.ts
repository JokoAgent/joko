import { create, toJsonString } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { SetupPluginBindingSchema, SetupPluginConcurrencySchema, type SetupPluginBinding, type SetupPluginConcurrency } from "@joko/contracts";
import { operationBodyHash, type OperationalStore } from "@joko/store";
import type { ExtensionCatalogDescriptor } from "./extension-catalog.js";
import type { ExtensionSourceDescriptor } from "./extension-source-manager.js";
import type { PiResourceDescriptor } from "./resource-manager.js";
import { inferenceConcurrencyState, inferenceLimit, setInferenceConcurrency } from "./extension-inference-concurrency.js";
import { setupExtensionPackages } from "./setup-extension-packages.js";
import { checkSetupSettingsSize } from "./setup-settings-limits.js";

export interface PluginLocation {
  readonly binding: SetupPluginBinding;
  readonly extension: ExtensionCatalogDescriptor;
}
export function pluginBindingKey({ backendId, packageName, marketName, bindingName, sourceDigest }: SetupPluginBinding) {
  return JSON.stringify([backendId, packageName, marketName, bindingName, sourceDigest]);
}

// Installation ids, project paths, source URLs and account grants never leave their node.
// For a manually installed package only identical content has a portable identity.
export function setupPluginLocations(resources: readonly PiResourceDescriptor[], sources: readonly ExtensionSourceDescriptor[],
  extensions: readonly ExtensionCatalogDescriptor[], redact: (text: string) => string): PluginLocation[] {
  const handles = new Map(extensions.map(item => [item.id, item]));
  const packages = new Map(resources.map(row => [row.id, row]));
  const catalogs = new Map(sources.map(row => [row.id, row]));
  const result = new Map<string, PluginLocation | undefined>();
  for (const pkg of setupExtensionPackages(resources, sources, extensions, true)) {
    if (!pkg.receiver?.installed || !pkg.backendId || !pkg.packageName) continue;
    for (const row of pkg.bindings) {
      if (!row.extensionId || row.ordinal !== 0) continue;
      const extension = handles.get(row.extensionId), owner = extension?.owner;
      if (!extension?.installed || owner?.kind !== "resource") continue;
      const installed = packages.get(owner.resourceId);
      if (!installed || installed.symbolicLinkDetected || installed.specialFileDetected
        || owner.resourceVersion !== installed.versionNumber || owner.discoveredRevision !== installed.discoveredRevision
        || !/^sha256:[a-f0-9]{64}$/u.test(installed.discoveredRevision)) continue;
      const marketName = pkg.gitMarketName ?? "";
      if ([pkg.backendId, pkg.packageName, marketName, row.name].some(v => redact(v) !== v)) continue;
      const source = installed.extensionSource && catalogs.get(installed.extensionSource.sourceId);
      const sourceDigest = operationBodyHash(source?.source.kind === "git" ? ["git", source.sourceIdentity]
        : !installed.extensionSource && installed.sourceKind === "npm" ? ["npm", pkg.packageName] : ["content", installed.discoveredRevision]);
      const binding = create(SetupPluginBindingSchema, { backendId: pkg.backendId, packageName: pkg.packageName,
        marketName, bindingName: row.name, sourceDigest });
      const key = pluginBindingKey(binding);
      // A repeated public identity is ambiguous, including when only one copy has explicit settings.
      result.set(key, result.has(key) ? undefined : { binding, extension });
    }
  }
  return [...result.values()].filter((item): item is PluginLocation => item !== undefined);
}

function concurrencyRows(store: OperationalStore, locations: readonly PluginLocation[]) {
  return locations.flatMap(({ binding, extension }) => {
    const current = inferenceConcurrencyState(store, extension);
    if (!current) return [];
    const key = pluginBindingKey(binding);
    const receiverToken = operationBodyHash({ key, id: extension.id, owner: extension.owner,
      extensionRevision: extension.revision, revision: current.revision!.value });
    return [{ binding, extension, key, receiverToken, current }];
  });
}

export function setupPluginConcurrency(store: OperationalStore, locations: readonly PluginLocation[], receiving: boolean) {
  const group = create(SetupPluginConcurrencySchema, {
    entries: concurrencyRows(store, locations).flatMap(({ current, binding, receiverToken }) =>
      receiving || current.limit !== undefined ? [{ binding, limit: current.limit, receiverToken: receiving ? receiverToken : undefined }] : [])
  });
  checkSetupSettingsSize(Buffer.byteLength(toJsonString(SetupPluginConcurrencySchema, group)));
  return group.entries.length ? group : undefined;
}

export function applySetupPluginConcurrency(store: OperationalStore, locations: readonly PluginLocation[], group: SetupPluginConcurrency) {
  checkSetupSettingsSize(Buffer.byteLength(toJsonString(SetupPluginConcurrencySchema, group)));
  if (!group.entries.length) throw new ConnectError("Choose a plugin limit to import.", Code.InvalidArgument);
  const candidates = new Map(concurrencyRows(store, locations).map(row => [row.key, row]));
  const seen = new Set<string>();
  const writes = group.entries.flatMap(entry => {
    const key = entry.binding && pluginBindingKey(entry.binding);
    if (!key || !entry.receiverToken || seen.has(key) || inferenceLimit(entry.limit) === undefined) {
      throw new ConnectError("Review each plugin and limit once.", Code.InvalidArgument);
    }
    seen.add(key);
    const row = candidates.get(key);
    if (!row) throw new ConnectError("The installed plugin no longer matches.", Code.FailedPrecondition);
    // A user choice made after preview always wins. A reset invalidates the old witness.
    if (row.current.limit !== undefined) return [];
    if (entry.receiverToken !== row.receiverToken) throw new ConnectError("Review the current plugin installation.", Code.Aborted);
    return [{ extension: row.extension, revision: row.current.revision!.value, limit: entry.limit }];
  });
  for (const row of writes) setInferenceConcurrency(store, row.extension, row.extension.revision, row.revision, row.limit);
  return { appliedFields: writes.length, retainedFields: group.entries.length - writes.length };
}
