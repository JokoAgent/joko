import type { ExtensionCatalogDescriptor } from "./extension-catalog.js";
import type { ExtensionSourceDescriptor } from "./extension-source-manager.js";
import type { PiResourceDescriptor } from "./resource-manager.js";
import { setupExtensionPackages } from "./setup-extension-packages.js";

interface SelectedPackage {
  backendId: string;
  packageName: string;
  gitMarketName: string;
  installedContentRevision: string;
}

/** Reveal the live declaration only for the selected, installed publisher identity. */
export function setupExtensionGitSource(selected: SelectedPackage, resources: readonly PiResourceDescriptor[],
  sources: readonly ExtensionSourceDescriptor[], extensions: readonly ExtensionCatalogDescriptor[]) {
  const owners = setupExtensionPackages(resources, sources, extensions, false).filter(row => row.backendId === selected.backendId
    && row.packageName === selected.packageName && row.gitMarketName === selected.gitMarketName);
  if (owners.length !== 1 || owners[0]!.packageContentRevision !== selected.installedContentRevision) return;
  // The list of advertised Git markets has the same limit as the reference snapshot.
  const market = sources.filter(source => source.source.kind === "git" && source.source.repositoryUrl.length <= 2048)
    .slice(0, 32).find(source => source.name === selected.gitMarketName);
  if (!market || market.source.kind !== "git") return;
  const installed = resources.some(resource => resource.backendId === selected.backendId && resource.packageNameDeclared
    && resource.packageIdentity === selected.packageName && !resource.targetId && resource.scope !== "project"
    && resource.extensionSource?.sourceId === market.id && resource.extensionSource.packageContentRevision === selected.installedContentRevision
    && ["installed", "loaded", "disabled", "update_available"].includes(resource.state));
  if (!installed) return;
  return market.source;
}
