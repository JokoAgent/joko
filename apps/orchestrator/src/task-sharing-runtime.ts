import { create, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { JokoError } from "@joko/core";
import { TaskShareStore, type OperationalStore } from "@joko/store";
import { fromProtoInputContent } from "./proto-mapper.js";
import { coreTurnOverrides, interactionDecisionSubmission, outcomeFromRecord, toProtoOperation,
  validatePreconditions, QUEUE_LOCK_TTL_MS, wakeQueueAfterLockExpiry, type ConnectServiceDependencies } from "./connect-services.js";
import type { PreparedTaskShareOperation, TaskShareLease, TaskSharingRuntimePort } from "./task-sharing-host-types.js";
import { minimizeSharedTaskOperation } from "./task-sharing-projection.js";
import { isSharedInteractionVisible, isSharedRunVisible, isSharedTaskInputAllowed } from "./task-sharing-visibility.js";

type Outcome = { readonly accepted: boolean; readonly resultCase?: "queueItem" | "queueControl" | "session" | "interaction";
  readonly entityId?: string };

/** Internal composition with the original task runtime. Public guest dispatch
 * cannot reach the ordinary node mutation dispatcher or manufacture a Connection. */
export function createTaskSharingRuntime(
  dependencies: ConnectServiceDependencies,
  reads: Pick<TaskSharingRuntimePort, "snapshot" | "read" | "projectEvent">
): TaskSharingRuntimePort {
  const { store, sessionHost: host } = dependencies;
  return {
    snapshot: (lease, signal) => reads.snapshot(lease, signal),
    read: (lease, method, requestBytes, signal) => reads.read(lease, method, requestBytes, signal),
    projectEvent: (lease, event) => reads.projectEvent(lease, event),
    canShare: sessionId => {
      const session = store.getSession(sessionId).descriptor;
      return !session.archived && session.deletedAt === undefined
        && host.canShareSession(sessionId)
        && dependencies.partnerGroupRuntime?.isGroupSession(sessionId) !== true;
    },
    prepareOperation: (lease, request, inputTraceparent) => {
      const mutation = request.mutation;
      if (!mutation?.payload.case || !request.operationId || request.connectionId) throw denied();
      // A collision with an ordinary/service operation is never adopted as a guest receipt.
      if (store.findOperation(request.operationId)) throw denied();
      const sessionId = lease.scope.sessionId;
      const currentBackendId = store.getSession(sessionId).descriptor.backendId;
      if (mutation.payload.case === "setSessionRuntime" && (mutation.payload.value.workerTarget
        || mutation.payload.value.withdrawFailedModelSwitchToken !== undefined
        || mutation.payload.value.backendId !== undefined && mutation.payload.value.backendId !== currentBackendId)) throw denied();
      const backend = store.getBackend(currentBackendId).descriptor;
      if (["sendInput", "setSessionRuntime", "resumeQueue", "resumeSession", "editQueueItem", "setSessionModel", "resolveInteraction"].includes(mutation.payload.case)
        && (backend.adapterKind === "plugin-acp" || backend.capabilities.get("model.remote_execution")?.supported === true)) throw denied();
      const assertCurrent = () => {
        lease.assertCurrent();
        validatePreconditions(store, mutation);
      };
      assertCurrent();
      const response = () => toBinary(contract.SubmitOperationResponseSchema, create(contract.SubmitOperationResponseSchema, {
        operation: minimizeSharedTaskOperation(toProtoOperation(dependencies, store.getOperation(request.operationId), mutation,
          outcomeFromRecord(store.getOperation(request.operationId)), Date.now()), lease,
          () => BigInt(store.countQueueItems({ sessionId, states: ["accepted"], publicTaskOnly: true })))
      }));
      const transactional = (commit: (transaction: OperationalStore) => Outcome,
        afterCommit?: () => void): PreparedTaskShareOperation => ({ kind: "transactional",
        commit: transaction => {
          assertCurrent();
          transaction.runOperation({ id: request.operationId, kind: mutation.payload.case!, body: mutation }, target => {
            assertCurrent(); return commit(target);
          });
          return response();
        }, ...(afterCommit === undefined ? {} : { afterCommit }) });
      const effect = (execute: (signal: AbortSignal, complete: () => Uint8Array) => Promise<Uint8Array>,
        outcome: Outcome): PreparedTaskShareOperation => {
        const claim = store.claimDeferredEffectOperation<Outcome>({ id: request.operationId, kind: mutation.payload.case!, body: mutation }, assertCurrent);
        if (!claim.claimed) throw denied();
        return { kind: "effect", execute: async (_author, signal) => {
          let admitted = false;
          try {
            signal.throwIfAborted(); lease.assertCurrent();
            admitted = true;
            return await execute(signal, () => {
              lease.assertCurrent(); signal.throwIfAborted();
              store.completeDeferredEffectOperation(request.operationId, claim.operation.bodyHash, () => outcome);
              return response();
            });
          } catch (error) {
            if (store.findOperation(request.operationId)?.status === "started") {
              store.failEffectOperation(request.operationId, claim.operation.bodyHash, new JokoError({
                code: admitted ? "DISPATCH_UNKNOWN" : "ABORTED",
                message: admitted ? "The effect of the shared task operation could not be confirmed." : "The shared task operation ended before dispatch.",
                phase: "dispatch", retryable: false, stateMayHaveChanged: admitted,
                recovery: "Inspect the original task and operation before taking another action."
              }));
            }
            throw error;
          }
        } };
      };
      const payload = mutation.payload;
      switch (payload.case) {
        case "sendInput": {
          if (payload.value.partnerStarterEventId !== undefined || payload.value.providerGroupRebalance !== undefined) throw denied();
          const generation = mutation.preconditions.find(item => item.entity?.kind === contract.EntityKind.SESSION
            && item.entity.id === sessionId)?.expectedGeneration;
          if (!generation || generation < 1n || generation > BigInt(Number.MAX_SAFE_INTEGER)) throw new ConnectError("The source task generation is required.", Code.InvalidArgument);
          const prompt = fromProtoInputContent(payload.value.input, disposition(payload.value.deliveryMode));
          if (!isSharedTaskInputAllowed(prompt)) throw denied();
          const overrides = coreTurnOverrides(payload.value.overrides);
          if (overrides?.modelId !== undefined && !host.sharedTaskModelOptions(store.getSession(sessionId)).some(model =>
            model.providerId === overrides.providerId && model.modelId === overrides.modelId)) throw denied();
          return transactional(transaction => {
            const queued = host.commitQueuedInput(transaction, { operationId: request.operationId, sessionId,
              prompt, ...(overrides === undefined ? {} : { overrides }) });
            return { accepted: true, resultCase: "queueItem", entityId: queued.queueItemId,
              ...(inputTraceparent === undefined ? {} : { inputTraceparent }) };
          }, () => host.drainQueuedInput(sessionId));
        }
        case "resumeQueue":
          requireRevision(mutation, contract.EntityKind.QUEUE_CONTROL, sessionId);
          return transactional(transaction => {
            transaction.setQueuePaused({ sessionId, paused: false, traceId: `operation:${request.operationId}` });
            return { accepted: true, resultCase: "queueControl", entityId: sessionId };
          }, () => host.requestQueueDrain(sessionId));
        case "cancelQueueItem": {
          if (payload.value.discardFailedInput) throw new ConnectError("Only the task owner can withdraw a failed input.", Code.PermissionDenied);
          const queueItemId = payload.value.queueItemId;
          requireRevision(mutation, contract.EntityKind.QUEUE_ITEM, queueItemId);
          return transactional(transaction => {
            transaction.cancelQueueItem({ queueItemId, taskShare: lease.proof, traceId: `operation:${request.operationId}` });
            return { accepted: true, resultCase: "queueItem", entityId: queueItemId };
          }, () => host.requestQueueDrain(sessionId));
        }
        case "setQueueItemEditLock": {
          if (payload.value.recoverFailedInput) throw new ConnectError("Only the task owner can recover a failed input.", Code.PermissionDenied);
          const { queueItemId, lockToken, locked } = payload.value;
          if (locked) requireRevision(mutation, contract.EntityKind.QUEUE_ITEM, queueItemId);
          return transactional(transaction => {
            transaction.setTaskShareQueueItemEditLock({ proof: lease.proof, queueItemId, lockToken, locked,
              ttlMs: QUEUE_LOCK_TTL_MS, traceId: `operation:${request.operationId}:queue-edit-lock` });
            return { accepted: true, resultCase: "queueItem", entityId: queueItemId };
          }, () => {
            if (!locked) host.requestQueueDrain(sessionId);
            else wakeQueueAfterLockExpiry(host, sessionId, () => {
              store.expireQueueLocks({ sessionId, traceId: `queue:${sessionId}:lock-expiry` });
            });
          });
        }
        case "editQueueItem": {
          if (payload.value.recoverFailedInput) throw new ConnectError("Only the task owner can recover a failed input.", Code.PermissionDenied);
          const { queueItemId, lockToken, input, deliveryMode, textSplices } = payload.value;
          requireRevision(mutation, contract.EntityKind.QUEUE_ITEM, queueItemId);
          return transactional(transaction => {
            new TaskShareStore(transaction).assertOwnPending(lease.proof, queueItemId);
            const current = transaction.getQueueItem(queueItemId);
            const proposed = fromProtoInputContent(input, deliveryMode === undefined ? current.disposition : disposition(deliveryMode));
            if (!isSharedTaskInputAllowed(proposed)) throw denied();
            const prompt = host.canonicalQueueItemEdit(current, proposed,
              textSplices.map(splice => ({ start: splice.start, end: splice.end, replacementText: splice.replacementText })));
            if (!isSharedTaskInputAllowed(prompt)) throw denied();
            host.assertInputCapabilities(sessionId, prompt);
            const updated = transaction.editQueueItem({ queueItemId, body: prompt, taskShare: lease.proof,
              lockToken, traceId: `operation:${request.operationId}` });
            if (prompt.disposition === "steer") transaction.reorderQueueItem({ queueItemId,
              taskShare: lease.proof, editLockToken: lockToken, placement: { edge: "first" },
              expectedRevision: updated.revision, traceId: `operation:${request.operationId}:steer` });
            return { accepted: true, resultCase: "queueItem", entityId: queueItemId };
          });
        }
        case "resolveInteraction": {
          if (!payload.value.resolution) throw denied();
          const decision = interactionDecisionSubmission(payload.value.resolution);
          const current = store.getInteraction(payload.value.interactionId);
          if (decision.kind !== "decision"
            || !(current.kind === "permission" && decision.value.kind === "permission"
              || current.kind === "question" && decision.value.kind === "question"
              || current.kind === "plan_review" && decision.value.kind === "plan_review")) throw denied();
          return transactional(() => {
            if (!isSharedInteractionVisible(store, lease.author, current)) throw denied();
            host.resolveInteraction(current.id, Number(payload.value.interactionGeneration), decision.value,
              `operation:${request.operationId}`, request.operationId);
            return { accepted: true, resultCase: "interaction", entityId: current.id };
          });
        }
        case "abortRun": {
          const run = store.getRun(payload.value.runId);
          if (run.descriptor.sessionId !== sessionId || !isSharedRunVisible(store, sessionId, run.descriptor.id)) throw denied();
          const attemptId = run.descriptor.activeAttemptId;
          return effect(async (signal, complete) => {
            await host.abort(sessionId, run.descriptor.id, () => {
              lease.assertCurrent(); signal.throwIfAborted();
              if (store.getRun(run.descriptor.id).descriptor.activeAttemptId !== attemptId) {
                throw new ConnectError("The shared Run changed before it could be stopped.", Code.Aborted);
              }
            }, { beforeAbort: () => {
              assertCurrent(); signal.throwIfAborted();
              if (store.getQueueControl(sessionId).paused) return;
              const next = store.listQueueItems({ sessionId, states: ["accepted"], limit: 1 })[0];
              if (next === undefined) return;
              const author = new TaskShareStore(store).getAuthorForOperation(next.operationId);
              if (author?.shareId === lease.author.shareId && author.shareGeneration === lease.author.shareGeneration
                && author.memberId === lease.author.memberId && author.memberGeneration === lease.author.memberGeneration) {
                store.setQueuePaused({ sessionId, paused: true, traceId: `operation:${request.operationId}:stop-queue` });
              }
            } });
            return complete();
          }, { accepted: true });
        }
        case "resumeSession":
          return effect(async (signal, complete) => {
            await host.resume(sessionId, () => {
              assertCurrent(); signal.throwIfAborted();
              if (store.getSession(sessionId).descriptor.backendId !== currentBackendId) throw denied();
            });
            return complete();
          }, { accepted: true, resultCase: "session", entityId: sessionId });
        case "setSessionModel": {
          const selection = payload.value.model, model = selection?.model;
          if (!selection || !model) throw new ConnectError("A model selection is required.", Code.InvalidArgument);
          if (!host.sharedTaskModelOptions(store.getSession(sessionId)).some(candidate =>
            candidate.providerId === model.providerId && candidate.modelId === model.modelId)) throw denied();
          return effect(async (signal, complete) => host.applyAuthorizedSessionModel({ sessionId,
            providerId: model.providerId, modelId: model.modelId,
            ...(selection.effortId ? { effort: selection.effortId } : {}), fastMode: contract.decodeModelSpeed(selection),
            assertCurrent: () => {
              lease.assertCurrent(); signal.throwIfAborted();
              if (store.getSession(sessionId).descriptor.backendId !== currentBackendId) throw denied();
            }, commit: () => complete()
          }), { accepted: true, resultCase: "session", entityId: sessionId });
        }
        case "setSessionRuntime": {
          const value = payload.value, expectedGeneration = Number(value.expectedRuntimeGeneration);
          if (value.taskModelGroup !== undefined || value.taskModelGroupSessionGeneration !== 0n || value.taskModelGroupSwitch !== undefined) throw denied();
          if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) throw new ConnectError("The runtime generation is invalid.", Code.InvalidArgument);
          if (host.getSessionRuntimeControl(sessionId).handoffState !== undefined) throw denied();
          if ((value.providerId !== undefined || value.modelId !== undefined) && !host.sharedTaskModelOptions(store.getSession(sessionId)).some(model =>
            (value.providerId === undefined || value.providerId === model.providerId) && (value.modelId === undefined || value.modelId === model.modelId))) throw denied();
          const patch = { ...(value.backendId === undefined ? {} : { backendId: value.backendId }),
            ...(value.providerId === undefined ? {} : { providerId: value.providerId }),
            ...(value.modelId === undefined ? {} : { modelId: value.modelId }),
            ...(value.effort === undefined ? {} : { effort: value.effort }),
            ...(value.fastMode === undefined && value.ultrafastMode === undefined ? {} : { fastMode: contract.decodeModelSpeed(value) }) };
          return effect(async (signal, complete) => {
            await host.setSessionRuntimeControl({ sessionId, expectedGeneration, patch, sharedTaskBackendId: currentBackendId,
              assertSharedMembership: lease.assertMembershipCurrent,
              assertAuthority: () => { lease.assertCurrent(); signal.throwIfAborted(); } });
            return complete();
          }, { accepted: true });
        }
        default: throw denied();
      }
    }
  };
}

function disposition(mode: contract.QueueDeliveryMode): "prompt" | "steer" | "follow_up" {
  if (mode === contract.QueueDeliveryMode.PROMPT) return "prompt";
  if (mode === contract.QueueDeliveryMode.STEER) return "steer";
  if (mode === contract.QueueDeliveryMode.FOLLOW_UP) return "follow_up";
  throw new ConnectError("The input delivery mode is invalid.", Code.InvalidArgument);
}
function requireRevision(mutation: contract.OperationMutation, kind: contract.EntityKind, id: string): void {
  if (!mutation.preconditions.some(item => item.entity?.kind === kind && item.entity.id === id && item.expectedRevision)) {
    throw new ConnectError("The current entity revision is required.", Code.InvalidArgument);
  }
}
function denied(): ConnectError { return new ConnectError("This action is not available to this task participant.", Code.PermissionDenied); }
