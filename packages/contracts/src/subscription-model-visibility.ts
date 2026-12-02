interface Route {
  readonly backendId: string;
  readonly providerId: string;
  readonly modelId: string;
}

interface OfferedRoute extends Route {
  readonly source?: { readonly duplicateSubscriptionSource?: Route; readonly coveredSubscriptionSource?: Route };
}

/** Apply verified coverage to the current picker results. Execution, saved routes and device-specific searches keep their native keys. */
export function foldDuplicateSubscriptionModels<T extends OfferedRoute>(models: readonly T[], current?: Route): T[] {
  const key = (route: Route) => JSON.stringify([route.backendId, route.providerId, route.modelId]);
  const offered = new Map(models.map(model => [key(model), model] as const));
  const selected = current && key(current);
  const representatives = new Map<string, string>();
  for (const [id, model] of offered) {
    const covers = model.source?.coveredSubscriptionSource;
    if (!covers) continue;
    const target = key(covers);
    if (!offered.has(target) && !representatives.has(target)) representatives.set(target, id);
  }
  if (selected) {
    let source = offered.get(selected);
    const seen = new Set([selected]);
    while (source?.source?.coveredSubscriptionSource) {
      const target = key(source.source.coveredSubscriptionSource);
      if (seen.has(target)) break;
      seen.add(target);
      representatives.set(target, selected);
      source = offered.get(target);
    }
  }
  return models.filter(model => {
    const id = key(model);
    if (id === selected) return true;
    if (representatives.has(id)) return false;
    const preferred = model.source?.duplicateSubscriptionSource;
    if (!preferred) return true;
    const target = key(preferred);
    const representative = representatives.get(target) ?? (offered.has(target) ? target : undefined);
    return representative === undefined || representative === id;
  });
}
