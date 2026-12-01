import { create } from "@bufbuild/protobuf";
import { SetupSkillMarketOriginSchema, type SetupSkillMarketOrigin } from "@joko/contracts";
import type { PiResourceManager } from "./resource-manager.js";
import type { SkillCatalogEntry } from "./skill-manager.js";
import { SkillMarketError, type SkillMarketEntryIdentity, type SkillMarketManager } from "./skill-market-manager.js";
import type { SkillPublicationManager } from "./skill-publication-manager.js";

/** Source IDs are local to the node. Only a verified registry name and slug leave it. */
export function setupGlobalSkill(entry: SkillCatalogEntry, resources: PiResourceManager, market?: SkillMarketManager, publication?: SkillPublicationManager): {
  name: string; origin?: SetupSkillMarketOrigin; legacyPublication?: SkillMarketEntryIdentity
} | undefined {
  const installed = resources.setupGlobalSkill(entry.id);
  if (!installed || !portableLabel(entry.name)) return;
  const visibleName = (sourceId: string, entryId: string, slug: string, removedSourceName?: string) => {
    if (!market) return;
    try {
      const current = market.getCurrentEntry(sourceId, entryId);
      if (current.slug === slug) return current.sourceName;
    } catch (error) {
      if (!(error instanceof SkillMarketError)) throw error;
      if (error.code === "SOURCE_NOT_FOUND") return removedSourceName;
      if (error.code !== "ENTRY_NOT_FOUND") throw error;
    }
  };
  const origin = installed.market;
  if (origin) {
    const sourceName = visibleName(origin.sourceId, origin.entryId, origin.slug, origin.registryName);
    return { name: entry.name, origin: sourceName && portableLabel(sourceName) ? create(SetupSkillMarketOriginSchema, {
      sourceName, slug: origin.slug, installedVersion: origin.installedVersion, installedContentRevision: origin.installedContentRevision
    }) : undefined };
  }
  const jobs = publication?.list({ resourceId: entry.id }).filter(job => job.state === "published" && job.result
    && job.authority.scope === "global" && job.authority.backendId === entry.backendId) ?? [];
  // Publishing the same resource to several entries does not establish one registry identity.
  const latest = jobs[0], result = latest?.result;
  if (latest && result && jobs.every(job => job.result?.entryId === result.entryId && job.result.sourceId === result.sourceId)) {
    const slug = latest.metadata.slug, sourceName = visibleName(result.sourceId, result.entryId, slug);
    if (sourceName && portableLabel(sourceName)) {
      const current = market!.getCurrentEntry(result.sourceId, result.entryId);
      if (!latest.publishedTreeRevision && current.contentRevision !== result.entryContentRevision) return { name: slug };
      return { name: slug, origin: create(SetupSkillMarketOriginSchema, { sourceName, slug, installedVersion: result.version,
        installedContentRevision: latest.publishedTreeRevision ?? "" }), ...(!latest.publishedTreeRevision ? {
          legacyPublication: { sourceId: current.sourceId, entryId: current.id, sourceRevision: current.sourceRevision,
            entryRevision: current.revision, contentRevision: current.contentRevision } } : {}) };
    }
  }
  return { name: entry.name, origin: undefined };
}

function portableLabel(value: string) {
  return value.trim() !== "" && value.length <= 256 && !/[\\/\u0000-\u001f\u007f]/u.test(value);
}
