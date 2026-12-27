import type { MenubarView, TaskModelGroupSource, TaskModelGroupSourceRef } from "@joko/contracts";
import type { AppSnapshot } from "./model.js";

export const menuProviderKey = (backendId: string, providerId: string) => JSON.stringify([backendId, providerId]);
const memberKey = (ref: TaskModelGroupSourceRef) => JSON.stringify([ref.sourceKey, ref.backendId, ref.providerId, ref.modelId]);

/** Use a single gateway's current physical directory. Route IDs and account handles never become native actions. */
export function appendMenuProviderGroups(view: MenubarView, locale: string, snapshot: AppSnapshot,
  catalog: readonly TaskModelGroupSource[], sourceIds: ReadonlyMap<string, readonly string[]>): void {
  const hidden = new Set(view.manage.filter(row => row.hidden).map(row => row.id));
  const visible = new Map(view.sources.filter(row => !hidden.has(row.id)).map(row => [row.id, row]));
  const models = new Map(snapshot.models.filter(model => model.available && model.routingEnabled !== false
    && (!model.source || model.source.kind === "local")).map(model => [JSON.stringify([model.backendId, model.providerId, model.modelId]), model]));
  const physical = new Set(catalog.flatMap(row => row.available && !row.paused && row.source && !row.source.providerRouteId
    ? [memberKey(row.source)] : []));
  const groups = new Map<string, Map<string, { limited: boolean; models: Set<string> }>>();
  for (const route of catalog) {
    if (!route.source?.providerRouteId || !route.available || route.paused) continue;
    const members = route.routeMembers.flatMap(member => {
      const ref = member.source;
      if (!ref || ref.providerRouteId || !physical.has(memberKey(ref))) return [];
      const key = menuProviderKey(ref.backendId, ref.providerId);
      const model = models.get(JSON.stringify([ref.backendId, ref.providerId, ref.modelId]));
      if (!model || !sourceIds.get(key)?.some(id => visible.has(id))) return [];
      return [{ key, model, limited: member.sameModelsOnly }];
    });
    const owner = members.find(member => !member.limited);
    if (!owner) continue;
    const peers = groups.get(owner.key) ?? new Map<string, { limited: boolean; models: Set<string> }>();
    groups.set(owner.key, peers);
    for (const peer of members) {
      if (peer.key === owner.key) continue;
      const row = peers.get(peer.key) ?? { limited: true, models: new Set<string>() };
      row.limited &&= peer.limited;
      row.models.add(owner.model.name);
      peers.set(peer.key, row);
    }
  }
  for (const [owner, peers] of groups) for (const id of sourceIds.get(owner) ?? []) {
    const detail = view.details[id];
    if (!detail || !visible.has(id)) continue;
    for (const [peer, row] of peers) {
      const names = new Set((sourceIds.get(peer) ?? []).flatMap(id => visible.get(id)?.name ?? []));
      const label = row.limited ? (locale === "zh-CN" ? "仅限同款模型" : "Same models only")
        : (locale === "zh-CN" ? "供应商组" : "Provider group");
      detail.facts.push({ label, value: [...names].join(" · "), sub: [...row.models].join(" · ") });
    }
  }
}
