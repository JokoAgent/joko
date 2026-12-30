import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { isTargetDeleted, operationBodyHash, type OperationalStore, type StoredTarget } from "@joko/store";
import type { BranchCheckoutAction } from "@joko/worktree";
import type { SessionWorktreeCoordinator } from "./session-worktree-coordinator.js";
import type { TargetCheckoutResult, TargetCheckoutReview } from "./session-worktree-cleanup.js";
import { toProtoTarget } from "./proto-mapper.js";

export type CheckoutMethods = Pick<ServiceImpl<typeof contract.WorktreeService>,
  "reviewTargetBranchCheckout" | "applyTargetBranchCheckout" | "getTargetBranchCheckoutOperation">;

interface Scope {
  readonly owner: { readonly connectionId: string; readonly authKeyDigest: string };
  readonly target: StoredTarget;
  readonly assertCurrent: () => void;
  readonly coordinator: SessionWorktreeCoordinator;
}

interface Receipt {
  readonly targetId: string;
  readonly targetRevision: string;
  readonly operationId: string;
  readonly result: TargetCheckoutResult;
}
const kind = "worktree.branch.checkout";
const invalid = () => new ConnectError("Review this checkout and select a valid action.", Code.InvalidArgument);
const changed = () => new ConnectError("The reviewed project checkout changed.", Code.Aborted);
const missing = () => new ConnectError("The original branch checkout is unavailable.", Code.NotFound);
const key = (operationId: string) => {
  if (!/^[A-Za-z0-9_-]{8,128}$/u.test(operationId)) throw invalid();
  return "worktree-checkout:" + operationId;
};

export function createWorktreeCheckoutService(store: OperationalStore, authorize: (targetId: string, context: HandlerContext) => Scope,
  invoke: <T>(work: () => Promise<T>) => Promise<T>): CheckoutMethods {
  const active = new Map<string, string>();
  const scope = (targetId: string, context: HandlerContext) => {
    const current = authorize(targetId, context);
    if (isTargetDeleted(current.target) || toProtoTarget(current.target).state !== contract.TargetState.ACTIVE) {
      throw new ConnectError("Select an active project.", Code.FailedPrecondition);
    }
    const targetRevision = current.target.revision.toString();
    const { owner } = current;
    const revision = (value: TargetCheckoutReview) =>
      operationBodyHash([owner.connectionId, targetId, targetRevision, value.revision]).slice("sha256:".length);
    const review = (value: TargetCheckoutReview) => create(contract.TargetBranchCheckoutReviewSchema, {
      ...value, revision: revision(value), targetId, files: [...value.files], stashes: [...value.stashes],
      ignoredCollisions: [...value.ignoredCollisions], status: { ...value.status, sessions: [...value.status.sessions] }
    });
    const read = (operationId: string, body?: unknown) => {
      const id = key(operationId);
      const record = store.findOperation<Receipt>(id);
      if (!record || record.kind !== kind || record.connectionId !== owner.connectionId) throw missing();
      if (body && record.bodyHash !== operationBodyHash(body)) {
        throw new ConnectError("This operation ID names another checkout.", Code.AlreadyExists);
      }
      const receipt = record.response;
      if (receipt && (receipt.targetId !== targetId || receipt.targetRevision !== targetRevision)) throw missing();
      if (!receipt && active.has(id) && active.get(id) !== targetId) throw missing();
      return receipt?.result;
    };
    const operation = (operationId: string, body?: unknown) => {
      const result = read(operationId, body);
      const pending = !result && active.has(key(operationId));
      return create(contract.TargetBranchCheckoutOperationSchema, { targetId, operationId, pending, unknown: !result && !pending,
        ...(result && { ok: result.ok, review: review(result.review), conflictCode: result.conflictCode,
          previousBranch: result.previousBranch, stashCommit: result.stashCommit, undoApplied: result.undoApplied, fetchedCommits: result.fetchedCommits }) });
    };
    return { ...current, targetRevision, review, revision, read, operation };
  };
  return {
    reviewTargetBranchCheckout: (request, context) => invoke(async () => {
      const current = scope(request.targetId, context);
      const result = await current.coordinator.reviewTargetBranchCheckout(current.target.descriptor, request.sourceRef,
        current.assertCurrent, context.signal);
      current.assertCurrent();
      return create(contract.ReviewTargetBranchCheckoutResponseSchema, { review: current.review(result) });
    }),
    getTargetBranchCheckoutOperation: (request, context) => invoke(async () => {
      const current = scope(request.targetId, context);
      return create(contract.GetTargetBranchCheckoutOperationResponseSchema, { operation: current.operation(request.operationId) });
    }),
    applyTargetBranchCheckout: (request, context) => invoke(async () => {
      const { operationId, targetId, expectedRevision } = request;
      const current = scope(targetId, context);
      const { owner, target, targetRevision, assertCurrent, coordinator } = current;
      const id = key(operationId);
      if (!/^[a-f0-9]{64}$/u.test(expectedRevision) || !request.action.case) throw invalid();
      const body = { targetId, expectedRevision, action: request.action };
      const response = () => create(contract.ApplyTargetBranchCheckoutResponseSchema, {
        operation: current.operation(operationId, body)
      });
      if (store.findOperation(id)) return response();
      let action: BranchCheckoutAction;
      switch (request.action.case) {
        case "switchBranch": {
          const { sourceRef, strategy } = request.action.value;
          const choices = contract.TargetBranchCheckoutStrategy;
          if (!sourceRef || sourceRef.length > 1024 || ![choices.CLEAN, choices.CARRY, choices.STASH].includes(strategy)) throw invalid();
          action = { kind: "switch", sourceRef, strategy: strategy === choices.STASH ? "stash" : strategy === choices.CARRY ? "carry" : "clean" };
          break;
        }
        case "undoOperationId": {
          const receipt = current.read(request.action.value);
          if (!receipt?.ok || !receipt.previousBranch || !receipt.previousHead || current.revision(receipt.review) !== expectedRevision) throw changed();
          action = { kind: "undo", previousBranch: receipt.previousBranch, previousHead: receipt.previousHead,
            ...(receipt.stashCommit && { stashCommit: receipt.stashCommit }) };
          break;
        }
        case "restoreStash":
          if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(request.action.value)) throw invalid();
          action = { kind: "restore", stashCommit: request.action.value };
          break;
      }
      const before = await coordinator.reviewTargetBranchCheckout(target.descriptor,
        action.kind === "switch" ? action.sourceRef : "", assertCurrent, context.signal);
      assertCurrent();
      if (store.findOperation(id)) return response();
      context.signal.throwIfAborted();
      if (current.revision(before) !== expectedRevision) throw changed();
      if (active.size >= 32) throw new ConnectError("Too many checkout operations are active.", Code.ResourceExhausted);
      const claim = store.claimAuthorizedDeferredEffectOperation<Receipt>(owner.connectionId, owner.authKeyDigest,
        { id, kind, body }, assertCurrent);
      if (claim.replayed) return response();
      active.set(id, targetId);
      try {
        // The authorized operation owns the write after claim. Transport loss
        // does not cancel it. A restarted service never reissues a Git command.
        const result = await coordinator.applyTargetBranchCheckout(target.descriptor, action, before.revision, assertCurrent);
        store.completeAuthorizedDeferredEffectOperation<Receipt>(owner.connectionId, owner.authKeyDigest,
          id, claim.operation.bodyHash, () => {
            assertCurrent();
            return { targetId, targetRevision, operationId, result };
          });
      } catch {
        // Keep the started record. Consumers must read the original receipt.
        assertCurrent();
      } finally { active.delete(id); }
      return response();
    })
  };
}
