import type { ModelView } from "./model.js";
import { modelPreferenceKey, readModelConfiguration, type ModelPickerOwnerPreferences } from "./model-picker-preferences.js";

export interface ModelSelectionAlias {
  readonly key: string;
  readonly members: readonly ModelView[];
  readonly siblings: readonly ModelView[];
  readonly effort?: string;
  readonly fast?: true | "ultrafast";
}

type Preferences = Pick<ModelPickerOwnerPreferences, "configurations" | "visibility">;

/** A host hint does not override the local owner’s per-route choices. */
export function modelSelectionAliases(models: readonly ModelView[], prefs: Preferences): ReadonlyMap<ModelView, ModelSelectionAlias> {
  const candidates = new Map<string, ModelView[]>();
  for (const model of models) {
    if (!model.selectionAliasKey || (model.source && model.source.kind !== "local") || model.source?.grouped) continue;
    const id = JSON.stringify([model.providerId, model.selectionAliasKey]);
    const entries = candidates.get(id) ?? [];
    entries.push(model);
    candidates.set(id, entries);
  }
  const aliases = new Map<ModelView, ModelSelectionAlias>();
  for (const members of candidates.values()) {
    const key = members[0]!.selectionAliasKey!;
    if (new Set(members.map(row => row.modelId)).size < 2 || !members.some(row => row.modelId === key)
      || members.some(row => row.priceOverride || (row.logicalId && row.logicalId !== row.modelId))) continue;
    members.sort((a, b) => Number(b.modelId === key) - Number(a.modelId === key));
    const local = new Map<ModelView, ModelSelectionAlias>();
    for (const backend of new Set(members.map(row => row.backendId))) {
      const siblings = members.filter(row => row.backendId === backend);
      const configured = siblings.map(row => readModelConfiguration(prefs, backend, row.providerId, row.modelId));
      const efforts = new Set(configured.flatMap(value => value?.effort ? [value.effort] : []));
      const modes = new Set(configured.flatMap(value => value?.fast ? [value.fast] : []));
      const visibility = new Set(siblings.map(row => prefs.visibility[modelPreferenceKey(backend, row.providerId, row.modelId)]));
      visibility.delete(undefined);
      const [effort] = efforts, [fast] = modes;
      if (new Set(siblings.map(row => row.modelId)).size !== siblings.length || efforts.size > 1 || modes.size > 1
        || visibility.size > 1 || new Set(siblings.map(row => row.routingEnabled !== false)).size > 1
        || siblings.some(row => (effort && !row.efforts.includes(effort))
          || (fast === true && !row.supportsFast) || (fast === "ultrafast" && !row.supportsUltrafast))) break;
      for (const row of siblings) local.set(row, { key, members, siblings, ...(effort ? { effort } : {}), ...(fast ? { fast } : {}) });
    }
    if (local.size === members.length) for (const [model, alias] of local) aliases.set(model, alias);
  }
  return aliases;
}

export function visibleSelectionAliases(visible: readonly ModelView[], aliases: ReadonlyMap<ModelView, ModelSelectionAlias>,
  selected?: Pick<ModelView, "backendId" | "providerId" | "modelId">): ModelView[] {
  const available = new Set(visible);
  return visible.filter(model => {
    const group = aliases.get(model);
    if (!group) return true;
    const saved = group.siblings.find(candidate => available.has(candidate) && selected?.backendId === candidate.backendId
      && selected.providerId === candidate.providerId && selected.modelId === candidate.modelId);
    return model === (saved ?? group.siblings.find(candidate => available.has(candidate)));
  });
}
