import { createHash } from "node:crypto";
import { automaticTaskProviderGroupPrefix, type ModelDescriptor } from "@joko/contracts";
import type { ProviderModel } from "@joko/core";
import { subscriptionModelCoveredBy, validSubscriptionFingerprint } from "./paired-subscription-catalog.js";
import { toProtoModelDescriptor } from "./proto-mapper.js";
import type { ProviderGroupDirectorySource } from "./provider-group-directory.js";
import { ACP_ENGINE_KIND } from "./extension-acp-adapter.js";
import { isPublicProviderFamily } from "./public-provider-family.js";
import type { TaskModelGroupSource } from "./task-model-groups.js";

export interface TaskProviderMember {
  readonly source: ProviderGroupDirectorySource;
  readonly model: ProviderModel;
  readonly sameModelsOnly?: true;
  readonly reference: TaskModelGroupSource;
}

export interface TaskProviderRoute {
  readonly groupId: string;
  readonly reference: TaskModelGroupSource;
  readonly name: string;
  readonly modelName: string;
  readonly members: readonly TaskProviderMember[];
  readonly listed: boolean;
}

export const autoProviderPrefix = automaticTaskProviderGroupPrefix;
export function physicalReference(source: ProviderGroupDirectorySource, model: ProviderModel): TaskModelGroupSource {
  return { sourceKey: source.key, backendId: source.backendId, providerId: source.providerId, modelId: model.modelId };
}
export function taskProviderModelKey(model: ProviderModel): string {
  // Only one wrapper is interchangeable. Nested paths and context variants retain their identity.
  return (model.logicalId ?? model.modelId).toLowerCase().replace(/^[a-z0-9][a-z0-9._-]*\/([^/]+)$/u, "$1");
}

export function taskProviderRoutes(sources: readonly ProviderGroupDirectorySource[],
  enabled: (source: ProviderGroupDirectorySource, model: ProviderModel) => boolean): Map<string, TaskProviderRoute> {
  const families = new Map<string, Map<ProviderGroupDirectorySource, Map<string, ProviderModel>>>();
  const engines = new Map<string, TaskProviderMember[]>();
  for (const source of sources) {
    if (!source.available || source.kind !== "local" && !source.remotelyEnabled) continue;
    const plugin = source.agentKind === ACP_ENGINE_KIND;
    if (plugin && (source.kind === "share" || source.remoteGroup)) continue;
    const family = source.brand && isPublicProviderFamily(source.brand) ? source.brand : undefined;
    if (!family && !plugin) continue;
    const models = new Map<string, ProviderModel>();
    for (const model of source.models) {
      const key = taskProviderModelKey(model);
      if (key && !models.has(key) && enabled(source, model)) models.set(key, model);
    }
    if (plugin) for (const [key, model] of models) {
      // The engine's implicit default is not an identity shared with an unrelated Provider.
      if (key === "default" || model.modelId === "default") continue;
      const candidates = engines.get(key) ?? [];
      candidates.push({ source, model, reference: physicalReference(source, model), sameModelsOnly: true });
      engines.set(key, candidates);
    }
    if (!models.size || !family) continue;
    const rows = families.get(family) ?? new Map();
    rows.set(source, models); families.set(family, rows);
  }
  const routes = new Map<string, TaskProviderRoute>();
  const comparable = new Map<ProviderModel, ModelDescriptor>();
  const controls = (source: ProviderGroupDirectorySource, model: ProviderModel) => {
    let value = comparable.get(model);
    if (!value) {
      const id = taskProviderModelKey(model);
      const offered = toProtoModelDescriptor(source.backendId, model);
      value = { ...offered, key: { ...offered.key!, modelId: id }, logicalId: id };
      comparable.set(model, value);
    }
    return value;
  };
  for (const [family, members] of families) {
    const providerRouteId = "provider-family/" + family;
    // Prefer the project's own computer. A matching account may be removed only for models the retained source can run.
    const ordered = [...members].sort(([a], [b]) => Number(b.kind === "local") - Number(a.kind === "local"));
    const byModel = new Map<string, TaskProviderMember[]>(), retained = new Set<string>();
    for (const [source, models] of ordered) for (const [key, model] of models) {
      const children = byModel.get(key) ?? [];
      const proof = source.kind !== "share" && source.subscriptionSourceKey;
      if (proof && validSubscriptionFingerprint(proof) && children.some(other => other.source.kind !== "share" && other.source.subscriptionSourceKey === proof
        && other.source.agentKind === source.agentKind && subscriptionModelCoveredBy(controls(source, model), controls(other.source, other.model)))) continue;
      children.push({ source, model, reference: physicalReference(source, model) }); byModel.set(key, children); retained.add(source.key);
    }
    // Only a whole, presently eligible source can establish the family and model.
    // Append matching engine slots after it, preserving the original name and default choice.
    for (const [modelId, children] of byModel) {
      if (!children.some(child => child.source.agentKind !== ACP_ENGINE_KIND)) continue;
      for (const member of engines.get(modelId) ?? []) {
        if (member.source.brand === family || children.some(child => child.source.key === member.source.key)) continue;
        children.push(member);
        retained.add(member.source.key);
      }
    }
    for (const [modelId, children] of byModel) {
      const groupId = autoProviderPrefix + createHash("sha256").update(JSON.stringify([family, modelId])).digest("hex").slice(0, 40);
      const reference = { providerRouteId, sourceKey: providerRouteId, modelId, backendId: "", providerId: "" };
      routes.set(groupId, { groupId, reference, name: ordered[0]![0].providerName, modelName: children[0]!.model.displayName,
        members: children, listed: retained.size >= 2 });
    }
  }
  return routes;
}
