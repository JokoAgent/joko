import { Code, ConnectError, createClient, type Transport } from "@connectrpc/connect";
import { TargetBranchCheckoutStrategy as Strategy, WorktreeService,
  type TargetBranchCheckoutOperation, type TargetBranchCheckoutReview } from "@joko/contracts";

export type CheckoutReview = TargetBranchCheckoutReview & { status: NonNullable<TargetBranchCheckoutReview["status"]> };
export type CheckoutReceipt =
  | { readonly operationId: string; readonly state: "pending" | "unknown" }
  | { readonly operationId: string; readonly state: "complete"; readonly review: CheckoutReview; readonly ok: boolean;
      readonly conflictCode: string; readonly previousBranch: string; readonly stashCommit: string; readonly fetchedCommits: number; readonly undoApplied: boolean };
export type CheckoutChoice = { readonly kind: "clean" | "carry" | "stash" }
  | { readonly kind: "undo"; readonly operationId: string } | { readonly kind: "restore"; readonly stash: string };
export interface ProjectCheckout {
  readonly ownerKey: string;
  review(sourceRef: string, signal: AbortSignal): Promise<CheckoutReview>;
  resume(signal: AbortSignal): Promise<CheckoutReceipt | undefined>;
  acknowledgeUnknown(operationId: string, current: CheckoutReview, signal: AbortSignal): Promise<void>;
  apply(review: CheckoutReview, choice: CheckoutChoice, signal: AbortSignal): Promise<CheckoutReceipt>;
}

interface Storage {
  getItem(key: string): Promise<string | null> | string | null;
  setItem(key: string, value: string): Promise<void> | void;
  removeItem(key: string): Promise<void> | void;
}

const rejected = new Set([Code.InvalidArgument, Code.Aborted, Code.ResourceExhausted, Code.FailedPrecondition,
  Code.PermissionDenied, Code.Unauthenticated, Code.NotFound, Code.Unimplemented]);
const validId = /^[a-zA-Z0-9_-]{8,128}$/u;
const writing = new Set<string>();
const invalid = () => new Error("Review the original project checkout before continuing.");

/** Persist only the original operation ID. Neither client reconstructs a Git
 * command after transport loss, or accepts an undo destination from storage. */
export function projectCheckout(input: {
  readonly transport: Transport; readonly targetId: string; readonly ownerKey: string; readonly storageKey: string;
  readonly storage: Storage; readonly current: () => boolean; readonly lifetime: AbortSignal; readonly newId: () => string;
}): ProjectCheckout {
  const { targetId, storage, storageKey: key } = input;
  const rpc = createClient(WorktreeService, input.transport);
  const check = (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!input.current()) throw invalid();
  };
  const reviewed = (value: TargetBranchCheckoutReview | undefined, sourceRef?: string): CheckoutReview => {
    if (!value?.status || value.targetId !== targetId || sourceRef !== undefined && value.sourceRef !== sourceRef
      || !/^[a-f0-9]{64}$/u.test(value.revision) || !value.blocked && (!value.status.headCommit || value.sourceRef && !value.destination)) throw invalid();
    return { ...value, status: value.status };
  };
  const receipt = (id: string, value: TargetBranchCheckoutOperation | undefined): CheckoutReceipt => {
    if (!value || id !== value.operationId || value.targetId !== targetId || value.pending && value.unknown) throw invalid();
    if (value.pending || value.unknown) return { operationId: id, state: value.pending ? "pending" : "unknown" };
    return { operationId: id, state: "complete", review: reviewed(value.review, value.ok ? "" : undefined), ok: value.ok,
      conflictCode: value.conflictCode, previousBranch: value.previousBranch, stashCommit: value.stashCommit, fetchedCommits: value.fetchedCommits, undoApplied: value.undoApplied };
  };
  const observe = async (id: string, signal: AbortSignal): Promise<CheckoutReceipt> => {
    check(signal);
    if (!validId.test(id)) throw invalid();
    try {
      const result = await rpc.getTargetBranchCheckoutOperation({ targetId, operationId: id }, { signal });
      check(signal);
      return receipt(id, result.operation);
    } catch (error) {
      check(signal);
      if (ConnectError.from(error).code === Code.PermissionDenied || ConnectError.from(error).code === Code.Unauthenticated) throw error;
      return { operationId: id, state: "unknown" };
    }
  };
  return {
    ownerKey: input.ownerKey,
    async review(sourceRef, caller) {
      const signal = AbortSignal.any([input.lifetime, caller]);
      check(signal);
      const result = await rpc.reviewTargetBranchCheckout({ targetId, sourceRef }, { signal });
      check(signal);
      return reviewed(result.review, sourceRef);
    },
    async resume(caller) {
      const signal = AbortSignal.any([input.lifetime, caller]);
      check(signal);
      const id = await storage.getItem(key);
      check(signal);
      return id === null ? undefined : observe(id, signal);
    },
    async acknowledgeUnknown(operationId, current, caller) {
      const signal = AbortSignal.any([input.lifetime, caller]);
      check(signal);
      if (writing.has(key) || !validId.test(operationId) || reviewed(current, "").blocked) throw invalid();
      writing.add(key);
      try {
        if (await storage.getItem(key) !== operationId) throw invalid();
        check(signal);
        // Only a definitive missing/unknown receipt may be acknowledged.
        // Another disconnect, a wrong reply or a running operation cannot clear it.
        try {
          const result = await rpc.getTargetBranchCheckoutOperation({ targetId, operationId }, { signal });
          if (receipt(operationId, result.operation).state !== "unknown") throw invalid();
        } catch (error) {
          if (!(error instanceof ConnectError) || error.code !== Code.NotFound) throw error;
        }
        check(signal);
        const live = await rpc.reviewTargetBranchCheckout({ targetId, sourceRef: "" }, { signal });
        check(signal);
        if (reviewed(live.review, "").revision !== current.revision || await storage.getItem(key) !== operationId) throw invalid();
        check(signal);
        await storage.removeItem(key);
      } finally { writing.delete(key); }
    },
    async apply(review, choice, caller) {
      const signal = AbortSignal.any([input.lifetime, caller]);
      check(signal);
      const { sourceRef, revision, status, blocked } = reviewed(review);
      const id = input.newId();
      if (writing.has(key) || !validId.test(id) || blocked || status.busy || status.gitOperation || status.conflicts
        || status.sessions.some(row => row.running) || choice.kind === "carry" && !review.carryAllowed
        || choice.kind === "clean" && status.dirtyFiles || (choice.kind === "undo" || choice.kind === "restore") !== !sourceRef) throw invalid();
      const action = choice.kind === "restore" ? { case: "restoreStash" as const, value: choice.stash }
        : choice.kind === "undo" ? { case: "undoOperationId" as const, value: choice.operationId }
        : { case: "switchBranch" as const, value: { sourceRef, strategy: choice.kind === "clean" ? Strategy.CLEAN
          : choice.kind === "carry" ? Strategy.CARRY : Strategy.STASH } };
      writing.add(key);
      try {
        const previous = await storage.getItem(key);
        if (previous !== null && (await observe(previous, signal)).state !== "complete") throw invalid();
        if (choice.kind === "undo" && previous !== choice.operationId) throw invalid();
        check(signal);
        if (await storage.getItem(key) !== previous) throw invalid();
        const rollback = async () => {
          if (await storage.getItem(key) === id) {
            if (previous === null) await storage.removeItem(key);
            else await storage.setItem(key, previous);
          }
        };
        try {
          check(signal);
          await storage.setItem(key, id);
          if (await storage.getItem(key) !== id) throw invalid();
          check(signal);
        } catch (error) { await rollback(); throw error; }
        try {
          const result = await rpc.applyTargetBranchCheckout({ targetId, operationId: id, expectedRevision: revision, action }, { signal });
          check(signal);
          const completed = receipt(id, result.operation);
          if (completed.state === "complete" && completed.ok && sourceRef && completed.review.status.branch !== review.destination) throw invalid();
          return completed;
        } catch (error) {
          if (rejected.has(ConnectError.from(error).code)) { await rollback(); throw error; }
          check(signal);
          return { state: "unknown", operationId: id };
        }
      } finally { writing.delete(key); }
    }
  };
}
