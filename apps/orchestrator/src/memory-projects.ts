import { evaluateOrderedPolicyRules, policyRiskForToolRisk, type TargetDescriptor } from "@joko/core";
import { isTargetDeleted, operationBodyHash, type OperationalStore, type StoredTarget } from "@joko/store";
import { isPersonalDevelopmentTarget } from "./personal-development-purpose.js";
import { policySnapshotFor } from "./policy-settings.js";

export function projectMemoryPolicy(store: OperationalStore, target: TargetDescriptor, toolProviderId: string, toolName: string) {
  return evaluateOrderedPolicyRules(policySnapshotFor(store, target), {
    subjectKind: "mcp", risk: policyRiskForToolRisk("ambiguous"), toolProviderId, toolName
  })?.action;
}

export function ordinaryMemoryTarget(target: StoredTarget): boolean {
  const meta = target.metadata && typeof target.metadata === "object" ? target.metadata as Record<string, unknown> : {};
  return target.descriptor.trusted && !target.descriptor.remoteWorkspace && !isTargetDeleted(target)
    && !isPersonalDevelopmentTarget(target) && meta.state !== "archived" && meta.state !== "deleting"
    && meta.partnerId == null && !(typeof meta.kind === "string" && /^(?:partner|plugin|extension)(?:_|$)/.test(meta.kind));
}

export function savedMemoryProjects(store: OperationalStore) {
  const counts = store.curatedMemoryTargetCounts();
  return store.listTargets().filter(target => counts.has(target.descriptor.id) && ordinaryMemoryTarget(target))
    .map(target => ({ target, count: counts.get(target.descriptor.id)!,
      key: operationBodyHash([target.descriptor.id, target.revision.toString()]) }));
}
