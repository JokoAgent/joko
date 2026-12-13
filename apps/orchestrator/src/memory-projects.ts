import { evaluateOrderedPolicyRules, policyRiskForToolRisk, type TargetDescriptor } from "@joko/core";
import { isTargetDeleted, operationBodyHash, type OperationalStore, type StoredTarget } from "@joko/store";
import { isPersonalDevelopmentTarget } from "./personal-development-purpose.js";
import { policySnapshotFor } from "./policy-settings.js";
import { mapWithConcurrency } from "@joko/worktree";
import { captureMemoryRepository } from "./memory-repository.js";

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

export interface RepositoryMemoryScope {
  key?: string;
  peers: readonly string[];
  /** Verify existing notes only. A local grant cannot publish a new note to peer worktrees. */
  readonly targetOnly?: true;
  assertCurrent(): void;
}

export async function resolveRepositoryMemory(store: OperationalStore, targetId: string, providerId: string, tool: string,
  enabled: (target: StoredTarget) => boolean, includePeers: boolean, signal?: AbortSignal,
  capture = captureMemoryRepository): Promise<RepositoryMemoryScope | undefined> {
  const source = store.getTarget(targetId);
  if (!ordinaryMemoryTarget(source) || !enabled(source)) return;
  const repository = await capture(source.descriptor.workspaceRoot, signal);
  const eligible = (target: StoredTarget) => ordinaryMemoryTarget(target) && enabled(target);
  const peerAllowed = (target: StoredTarget) => {
    const policy = projectMemoryPolicy(store, target.descriptor, providerId, tool);
    // Targets that require confirmation are available via the explicit project selector.
    return policy !== "deny" && policy !== "ask";
  };
  const memberIds = () => includePeers && repository ? store.memoryRepositoryTargets(repository.key).filter(id => id !== targetId).sort() : [];
  const candidates = memberIds();
  const matches = await mapWithConcurrency(candidates, 4, async id => {
    const target = store.findTarget(id);
    if (!target || !eligible(target) || !peerAllowed(target)) return;
    const proof = await capture(target.descriptor.workspaceRoot, signal);
    if (proof && proof.key === repository?.key) return { target, proof };
  });
  const peers = matches.filter(item => item !== undefined);
  const assertCurrent = () => {
    signal?.throwIfAborted();
    const unchanged = (target: StoredTarget) => {
      const current = store.findTarget(target.descriptor.id);
      return current !== undefined && current.revision === target.revision && eligible(current);
    };
    if (repository && !repository.current() || !unchanged(source) || memberIds().join("\0") !== candidates.join("\0") || peers.some(({ target, proof }) =>
      !unchanged(target) || !peerAllowed(target) || !proof.current())) throw new Error("The project memory repository or its permissions changed.");
  };
  assertCurrent();
  return { key: repository?.key, peers: peers.map(({ target }) => target.descriptor.id), assertCurrent };
}
