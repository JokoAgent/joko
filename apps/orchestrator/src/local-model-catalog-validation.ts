import { z } from "zod";
import {
  isLocalCatalogId, isPublicLocalModelReference, localCatalogRegistry, validLocalCatalogDate, validLocalCatalogGgufPackage, validLocalCatalogOllamaPackage,
  type LocalCatalogModel, type LocalCatalogOverrides
} from "@joko/local-model-runtime";

const id = z.string().refine(isLocalCatalogId);
const display = (max: number) => z.string().max(max).refine(value => value.trim().length > 0);
const locales = new Set(["en", "zh-CN", "zh-TW", "ja", "ko", "es", "fr", "de", "pt-PT", "pt-BR"]);
const descriptions = z.record(z.string().refine(key => locales.has(key)), display(500));
const packageVariant = z.object({
  libraryName: z.string(), sizeBytes: z.number(), minUnifiedMemoryGb: z.number(), appleSiliconOnly: z.boolean().optional()
}).strict().refine(validLocalCatalogOllamaPackage);
const ggufVariant = z.object({
  repo: z.string(), file: z.string(), quantization: z.string(), sizeBytes: z.number(), verifiedAt: z.string()
}).strict().refine(validLocalCatalogGgufPackage);
const evidence = z.object({
  url: display(2048).refine(value => {
    try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password; }
    catch { return false; }
  }),
  verifiedAt: z.string().refine(validLocalCatalogDate), status: z.enum(["measured", "estimated", "pending"])
}).strict();
const model = z.object({
  id, name: display(80), aliases: z.array(display(40)).max(16), descriptions: descriptions.optional(),
  variants: z.array(packageVariant).min(1).max(8), llamacpp: z.array(ggufVariant).max(8).optional(),
  runtimeProfile: z.enum(["plain", "qwen-xhigh"]).optional(), modelRef: display(256).optional(), evidence: z.array(evidence).max(8).optional()
}).strict();
const patch = model.partial();
const featured = z.array(id).max(8).refine(rows => new Set(rows).size === rows.length);
const removed = z.array(id).max(1024);
const rawSection = z.object({
  featuredIds: z.unknown().optional(), removedIds: z.unknown().optional(), patches: z.unknown().optional(), additions: z.unknown().optional()
}).strict();
const additions = z.array(model).max(1024);
const patches = z.record(id, patch).refine(rows => Object.keys(rows).length <= 1024);
const portable = z.object({ featuredIds: featured.optional(), removedIds: removed.optional(), patches: patches.optional(), additions: additions.optional() }).strict();
export function parseLocalCatalogSection(value: unknown): { readonly valid: boolean; readonly values?: LocalCatalogOverrides } {
  const parsed = portable.safeParse(value);
  if (parsed.success) return { valid: true, values: parsed.data };
  const section = rawSection.safeParse(value);
  if (!section.success) return { valid: false };
  const raw = section.data;
  const fields: LocalCatalogOverrides = {
    featuredIds: featured.safeParse(raw.featuredIds).data, removedIds: removed.safeParse(raw.removedIds).data,
    patches: raw.patches && typeof raw.patches === "object" && !Array.isArray(raw.patches) ? Object.fromEntries(
      Object.entries(raw.patches).slice(0, 1024).flatMap(([key, data]) => {
        const row = patch.safeParse(data);
        return isLocalCatalogId(key) && row.success ? [[key, row.data]] : [];
      })) : undefined,
    additions: Array.isArray(raw.additions) ? raw.additions.slice(0, 1024).flatMap(data => {
      const row = model.safeParse(data); return row.success ? [row.data] : [];
    }) : undefined
  };
  return { valid: false, values: fields };
}

function portableModel<T extends Partial<LocalCatalogModel>>(row: T) {
  const { runtimeProfile: _native, evidence: _evidence, ...fields } = row;
  return fields;
}

export function portableLocalCatalogSection(settings: LocalCatalogOverrides): { readonly values?: LocalCatalogOverrides; readonly partial: boolean } {
  const rows = [...Object.values(settings.patches ?? {}), ...settings.additions ?? []];
  if (rows.some(row => row.modelRef !== undefined && !isPublicLocalModelReference(row.modelRef))) return { partial: true };
  if (!rows.some(row => row.runtimeProfile !== undefined || row.evidence !== undefined)) return { values: settings, partial: false };
  const values = { ...settings, patches: settings.patches && Object.fromEntries(Object.entries(settings.patches).map(([key, row]) => [key, portableModel(row)])),
    additions: settings.additions?.map(row => portableModel(row)) };
  // Source-only evidence and native presets stay on their owner. A removed constraint must never activate a previously rejected package.
  const effective = (value: LocalCatalogOverrides) => {
    const registry = localCatalogRegistry(value);
    return JSON.stringify({ featuredIds: registry.featuredIds, models: registry.models.map(row => portableModel(row)) });
  };
  return effective(values) === effective(settings) ? { values, partial: true } : { partial: true };
}
