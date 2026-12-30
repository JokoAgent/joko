import { relative, resolve } from "node:path";
import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { isTargetDeleted, operationBodyHash, type OperationalStore, type StoredTarget } from "@joko/store";
import { isPersonalDevelopmentTarget } from "./personal-development-purpose.js";
import { toProtoTarget } from "./proto-mapper.js";

export const sourceKey = "new-task-worktree-source";
export function canRememberSource(target: StoredTarget) {
  return target.descriptor.trusted && !target.descriptor.remoteWorkspace && !target.descriptor.managed
    && !isPersonalDevelopmentTarget(target) && !isTargetDeleted(target) && toProtoTarget(target).state === contract.TargetState.ACTIVE;
}

// The original service owns a single preference for the repository. No path
// or setting key supplied by a client participates in this lookup.
export function repositoryPreference(store: OperationalStore, target: StoredTarget, root: string) {
  const path = resolve(root);
  const scope = "worktree-source:" + operationBodyHash(process.platform === "win32" ? path.toLowerCase() : path);
  const record = store.findSetting<{ sourceRef?: string }>("service", scope, sourceKey);
  const targetId = target.descriptor.id;
  const projectBinding = operationBodyHash([scope, targetId, target.revision.toString()]).slice("sha256:".length);
  const sequence = record?.revision ?? 0n;
  const revision = operationBodyHash([projectBinding, sequence.toString()]).slice("sha256:".length);
  return { scope, preference: create(contract.TargetWorktreeSourcePreferenceSchema,
    { targetId, revision, projectBinding, sequence, sourceRef: record?.value.sourceRef }) };
}

const checkoutScope = "new-task";
const checkoutKey = "checkout-default";

export function checkoutDefault(store: OperationalStore, target: StoredTarget, root: string, projectBinding: string) {
  const record = store.findSetting<{ mode: contract.NewTaskCheckoutMode }>("service", checkoutScope, checkoutKey);
  const sequence = record?.revision ?? 0n;
  const mode = record?.value.mode ?? contract.NewTaskCheckoutMode.ON_DEMAND;
  const atRepositoryRoot = relative(root, target.descriptor.workspaceRoot) === "";
  const revision = operationBodyHash([checkoutKey, projectBinding, sequence.toString(), mode, atRepositoryRoot]).slice("sha256:".length);
  return create(contract.NewTaskCheckoutDefaultSchema, {
    targetId: target.descriptor.id, projectBinding, sequence, revision, mode, atRepositoryRoot
  });
}

export function storeCheckoutDefault(store: OperationalStore, mode: contract.NewTaskCheckoutMode) {
  store.setSetting("service", checkoutScope, checkoutKey, { mode });
}
