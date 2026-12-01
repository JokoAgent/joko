import type { ExtensionCatalogDescriptor } from "./extension-catalog.js";
import type { ExtensionSourceDescriptor } from "./extension-source-manager.js";
import type { PiResourceDescriptor } from "./resource-manager.js";

interface Binding {
  readonly name: string;
  readonly ordinal: number;
  readonly extensionId?: string;
  readonly revision?: bigint;
  readonly setupReady?: boolean;
}

export interface SetupPackageProjection {
  readonly backendId?: string;
  readonly packageName?: string;
  readonly version?: string;
  readonly enabled: boolean;
  readonly bindings: readonly Binding[];
  readonly gitMarketName?: string;
  readonly packageContentRevision?: string;
  readonly receiver?: { installed: boolean; canToggle: boolean };
}

/** Match only a manifest package identity. A path or free-form label is manual. */
export function setupPackageName(value: string | undefined) {
  return value && value.length <= 214 && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/iu.test(value) ? value : undefined;
}

const label = (value: string) => value.length > 0 && value.length <= 256 && !/[\\/\u0000-\u001f\u007f]/u.test(value);
const bindingOrder = (left: Binding, right: Binding) => left.name.localeCompare(right.name, "en") || left.ordinal - right.ordinal;

export function setupExtensionPackages(resources: readonly PiResourceDescriptor[], sources: readonly ExtensionSourceDescriptor[],
  extensions: readonly ExtensionCatalogDescriptor[], receivingCatalog: boolean): SetupPackageProjection[] {
  const bySource = new Map(sources.map(source => [source.id, source]));
  const installed = new Map<string, ExtensionCatalogDescriptor[]>(), available = new Map<string, ExtensionCatalogDescriptor>();
  for (const extension of extensions) {
    const { owner } = extension;
    if (owner.kind === "resource" && extension.installed) {
      const entries = installed.get(owner.resourceId);
      if (entries) entries.push(extension); else installed.set(owner.resourceId, [extension]);
    } else if (owner.kind === "source" && !extension.installed) available.set(JSON.stringify([owner.sourceId, owner.entryId]), extension);
  }
  const rows: SetupPackageProjection[] = [];
  for (const resource of resources) {
    const owners = installed.get(resource.id);
    if (!owners || resource.scope === "project" || resource.targetId || !["package", "extension"].includes(resource.kind)
      || !["installed", "loaded", "disabled", "update_available"].includes(resource.state)) continue;
    const details = resource.resourceDetails.filter(detail => detail.kind === "extension");
    const names = (resource.kind === "extension" ? details.slice(0, 1) : details).map(detail => detail.name || resource.name);
    if (!names.length && resource.kind === "extension") names.push(resource.name);
    if (!names.length || !names.every(label)) continue;
    const ordinals = new Map<string, number>();
    const bindings = names.map(name => {
      const ordinal = ordinals.get(name) ?? 0; ordinals.set(name, ordinal + 1);
      // Repeated same-name siblings cannot be distinguished by their public labels.
      const matches = owners.filter(entry => entry.name === name);
      const handle = matches.length === 1 ? matches[0] : undefined;
      const state = handle?.setup?.state;
      const setupReady = state === "ready" ? true
        : receivingCatalog && state && state !== "not_required" ? false : undefined;
      return { name, ordinal, setupReady, ...(receivingCatalog && handle ? { extensionId: handle.id, revision: handle.revision } : {}) };
    }).sort(bindingOrder);
    const original = resource.extensionSource, market = original && bySource.get(original.sourceId);
    const recordedName = original?.gitMarketName ?? (market?.source.kind === "git" && market.revision === original?.sourceRevision ? market.name : undefined);
    const gitMarketName = recordedName && label(recordedName) ? recordedName : undefined;
    rows.push({ backendId: resource.backendId, packageName: resource.packageNameDeclared ? setupPackageName(resource.packageIdentity) : undefined, version: resource.version && label(resource.version) ? resource.version : undefined,
      enabled: resource.enabled, bindings, ...(gitMarketName && original ? { gitMarketName, packageContentRevision: original.packageContentRevision } : {}),
      ...(receivingCatalog ? { receiver: { installed: true, canToggle: resource.canToggle && owners.length === bindings.length
        && bindings.every(binding => binding.extensionId !== undefined) } } : {}) });
  }
  if (receivingCatalog) for (const source of sources) {
    if (source.source.kind !== "git" || source.state !== "ready" || !label(source.name)) continue;
    const packages = new Map<string, ExtensionSourceDescriptor["entries"][number][]>();
    for (const entry of source.entries) {
      const entries = packages.get(entry.resourceId);
      if (entries) entries.push(entry); else packages.set(entry.resourceId, [entry]);
    }
    for (const entries of packages.values()) {
      const first = entries[0]!, packageName = setupPackageName(first.packageName);
      if (!packageName || !entries.every(entry => entry.packageNameDeclared && entry.packageName === packageName && entry.version === first.version
        && entry.packageContentRevision === first.packageContentRevision && label(entry.bindingName))) continue;
      const bindings = entries.map(entry => {
        const candidate = available.get(JSON.stringify([source.id, entry.id]));
        const handle = candidate?.owner.kind === "source" && candidate.owner.sourceRevision === source.revision
          && candidate.owner.contentRevision === entry.contentRevision ? candidate : undefined;
        return { name: entry.bindingName, ordinal: entry.bindingOrdinal, extensionId: handle?.id, revision: handle?.revision };
      }).sort(bindingOrder);
      if (!bindings.every(binding => binding.extensionId !== undefined)) continue;
      rows.push({ packageName, version: first.version && label(first.version) ? first.version : undefined, enabled: false, bindings, gitMarketName: source.name,
        packageContentRevision: first.packageContentRevision, receiver: { installed: false, canToggle: false } });
    }
  }
  return rows.sort((a, b) => JSON.stringify([a.backendId, a.packageName, a.bindings[0]?.name, a.gitMarketName])
    .localeCompare(JSON.stringify([b.backendId, b.packageName, b.bindings[0]?.name, b.gitMarketName]), "en"));
}
