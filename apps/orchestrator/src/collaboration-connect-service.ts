import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { WorkerHardLimitError } from "@joko/runtime-governance";
import { CollaborationWorkerLabelConflictError, PartnerStoreError } from "@joko/store";
import { toProtoCollaborationPartner, type AssignedPartner } from "./collaboration-partners.js";
import type {
  CollaborationDispatchRecord,
  CollaborationDispatchStatus,
  CollaborationGoalRecord,
  CollaborationGoalStatus,
  CollaborationWorkerStatus
} from "@joko/store";
import {
  AuthorizationError,
  InvalidStateTransitionError,
  NotFoundError,
  OperationConflictError,
  OperationInProgressError,
  OperationPreviouslyFailedError,
  RevisionConflictError,
  StaleGenerationError,
  StoreError
} from "@joko/store";

import {
  CollaborationGoalManager,
  CollaborationGoalManagerError,
  type CollaborationGoalTreeView,
  type CollaborationWorkerProjection,
  type CollaborationInterruptStopOutcome
} from "./collaboration-goal-manager.js";
import {
  fromProtoRevision,
  toProtoErrorInfo,
  toProtoQueueItem,
  toProtoRevision,
  toProtoTimestamp
} from "./proto-mapper.js";

export function createCollaborationConnectService<Actor>(
  manager: CollaborationGoalManager | undefined,
  authenticate: (context: HandlerContext) => Actor,
  executionTargets?: (actor: Actor, request: contract.ListCollaborationExecutionTargetsRequest, signal: AbortSignal,
    assertLead: () => void) => Promise<contract.ListCollaborationExecutionTargetsResponse>,
  paired?: {
    authenticateAgent: (context: HandlerContext) => Actor;
    readGoal?: (actor: Actor, goalId: string, viewerSessionId: string, signal: AbortSignal) => Promise<CollaborationGoalTreeView>;
    manage?: (actor: Actor, request: contract.ManagePairedWorkerRequest, signal: AbortSignal, assertCaller: () => void) => Promise<contract.ManagePairedWorkerResponse>;
    readOperation?: (actor: Actor, request: contract.GetPairedWorkerOperationRequest) => contract.GetPairedWorkerOperationResponse;
    forward?: (actor: Actor, request: contract.ForwardPairedWorkerToolRequest, signal: AbortSignal) => contract.ForwardPairedWorkerToolResponse | Promise<contract.ForwardPairedWorkerToolResponse>;
    retireGoal?: (actor: Actor, input: {
      readonly operationId: string;
      readonly goalId: string;
      readonly callerLeadSessionId: string;
      readonly stopBeforeArchive: boolean;
      readonly signal?: AbortSignal;
    }, assertCaller?: () => void) => Promise<void>;
  },
  callerAuthority?: {
    readonly assertCurrent: (actor: Actor) => void;
    readonly onRevoked: (actor: Actor, listener: () => void) => () => void;
  }
): ServiceImpl<typeof contract.CollaborationService> {
  const owner = (): CollaborationGoalManager => {
    if (manager === undefined) {
      throw new ConnectError("Collaboration Goals are unavailable.", Code.Unimplemented);
    }
    return manager;
  };

  const withCaller = async <T>(context: HandlerContext, effect: (actor: Actor, assertCaller: () => void, signal: AbortSignal) => Promise<T>): Promise<T> => {
    const actor = authenticate(context), revoked = new AbortController();
    const signal = AbortSignal.any([context.signal, revoked.signal]);
    const stop = callerAuthority?.onRevoked(actor, () => revoked.abort());
    const assertCaller = () => {
      if (revoked.signal.aborted) throw new ConnectError("The original collaboration connection was revoked.", Code.Unauthenticated);
      if (signal.aborted) throw new ConnectError("The collaboration request was canceled.", Code.Canceled);
      if (callerAuthority) callerAuthority.assertCurrent(actor);
      else authenticate(context);
    };
    try {
      assertCaller();
      const result = await effect(actor, assertCaller, signal);
      assertCaller();
      return result;
    } catch (error) {
      if (signal.aborted) assertCaller();
      throw error;
    } finally { stop?.(); }
  };

  return {
    managePairedWorker: (request, context) => {
      const manage = paired?.manage;
      if (!manage) { authenticate(context); throw new ConnectError("Paired Workers are unavailable.", Code.Unimplemented); }
      return collaborationRpc(() => withCaller(context, (actor, assertCaller, signal) => manage(actor, request, signal, assertCaller)));
    },
    getPairedWorkerOperation: (request, context) => {
      const actor = authenticate(context);
      if (!paired?.readOperation) throw new ConnectError("Paired Worker receipts are unavailable.", Code.Unimplemented);
      return collaborationRpc(() => paired.readOperation!(actor, request));
    },
    forwardPairedWorkerTool: (request, context) => {
      if (!paired) throw new ConnectError("The executing device's private route authorization is required.", Code.Unauthenticated);
      let actor: Actor;
      try { actor = paired.authenticateAgent(context); }
      catch { throw new ConnectError("The executing device's private route authorization is required.", Code.Unauthenticated); }
      const forward = paired.forward;
      if (!forward) throw new ConnectError("Paired Workers are unavailable.", Code.Unimplemented);
      return collaborationRpc(() => forward(actor, request, context.signal));
    },
    previewCollaborationWorkerProject: (request, context) => collaborationRpc(() => withCaller(context, async (_actor, _check, signal) => {
      if (!request.lead || !request.targetId) throw new ConnectError("Choose a Lead and Worker project.", Code.InvalidArgument);
      const review = await owner().previewWorkerProject(request.lead, request.targetId, request.workspace ?? { createWorktree: false }, signal);
      return create(contract.PreviewCollaborationWorkerProjectResponseSchema, {
        ...review, sourceKind: toWorkerSourceKind(review.sourceKind), targetRevision: toProtoRevision(BigInt(review.targetRevision)), backendGeneration: BigInt(review.backendGeneration),
        defaultPermissionMode: toProtoPermissionMode(review.defaultPermissionMode)
      });
    })),
    listCollaborationExecutionTargets: (request, context) => {
      if (!executionTargets) { authenticate(context); throw new ConnectError("Execution computer discovery is unavailable.", Code.Unimplemented); }
      return collaborationRpc(() => withCaller(context, (actor, assertCaller, signal) => {
        if (request.draftLead && (request.goalId || request.callerLeadSessionId)) throw new ConnectError("Select a draft or an existing Goal.", Code.InvalidArgument);
        const assertLead = request.draftLead ? owner().captureDraftLeadForExecutionDevice(request.draftLead)
          : owner().captureLeadForExecutionDevice(request.goalId, request.callerLeadSessionId);
        return executionTargets(actor, request, signal, () => { assertCaller(); assertLead(); });
      }));
    },
    listCollaborationPartners: (request, context) => {
      authenticate(context);
      return collaborationRpc(() => {
        const { draftLead, draftWorkerTargetId, leadSessionId, expectedSessionGeneration } = request;
        if (draftLead ? !draftWorkerTargetId || draftLead.sessionId !== undefined || leadSessionId || expectedSessionGeneration : draftWorkerTargetId) {
          throw new ConnectError("Choose the original Lead or a new team draft.", Code.InvalidArgument);
        }
        const manager = owner();
        if (draftLead) manager.captureDraftLeadForExecutionDevice(draftLead);
        const available = draftLead ? manager.partners?.listForDraft(draftLead.targetId, draftWorkerTargetId)
          : manager.partners?.list(leadSessionId, safeNumber(expectedSessionGeneration, "expected_session_generation"));
        return create(contract.ListCollaborationPartnersResponseSchema, { partners: (available ?? []).map(toProtoCollaborationPartner) });
      });
    },
    listCollaborationGoals: (request, context) => {
      authenticate(context);
      return collaborationRpc(() => {
        const access = owner().listGoalAccessForSession({
          sessionId: request.sessionId,
          includeArchived: request.includeArchived
        });
        return create(contract.ListCollaborationGoalsResponseSchema, {
          access: access.map((entry) => create(contract.CollaborationGoalAccessSchema, {
            goal: toProtoGoal(entry.goal),
            role: entry.role === "lead" ? contract.CollaborationSessionRole.LEAD : contract.CollaborationSessionRole.WORKER,
            ...(entry.workerId === undefined ? {} : { workerId: entry.workerId })
          })),
          dispatchReceipts: request.dispatchRunIds.length
            ? owner().workerDispatches(request.sessionId, request.expectedLeadGeneration, request.dispatchRunIds, access) : []
        });
      });
    },
    getCollaborationGoal: (request, context) => {
      const response = (tree: CollaborationGoalTreeView) => create(contract.GetCollaborationGoalResponseSchema, { tree: toProtoTree(tree) });
      const read = paired?.readGoal;
      if (!read) {
        authenticate(context);
        return collaborationRpc(() => response(owner().getTreeForSession(request.goalId, request.viewerSessionId)));
      }
      return collaborationRpc(() => withCaller(context, async (actor, _assertCaller, signal) =>
        response(await read(actor, request.goalId, request.viewerSessionId, signal))));
    },
    createCollaborationGoal: (request, context) => {
      authenticate(context);
      return collaborationRpc(() => create(contract.CreateCollaborationGoalResponseSchema, {
        tree: toProtoTree(owner().createGoal({
          ...(request.leadPartner && { leadPartner: partnerSelection(request.leadPartner) }),
          operationId: request.operationId,
          leadSessionId: request.leadSessionId,
          expectedSessionGeneration: safeNumber(
            request.expectedSessionGeneration,
            "expected_session_generation"
          ),
          title: request.title,
          objective: request.objective,
          ...(request.maximumWorkers === undefined ? {} : { maximumWorkers: request.maximumWorkers })
        }))
      }));
    },
    setCollaborationGoalStatus: async (request, context) => {
      return collaborationRpc(() => withCaller(context, async (actor, assertCaller, signal) => create(contract.SetCollaborationGoalStatusResponseSchema, {
        tree: toProtoTree(await owner().setGoalStatus({
          operationId: request.operationId,
          goalId: request.goalId,
          callerLeadSessionId: request.callerLeadSessionId,
          expectedRevision: fromProtoRevision(request.expectedRevision, "expected_revision"),
          status: fromProtoGoalTerminalStatus(request.status),
          signal,
          ...(paired?.retireGoal === undefined ? {} : {
            retirePairedWorkers: (options, checkCaller) => paired.retireGoal!(actor, options, checkCaller)
          })
        }, assertCaller))
      })));
    },
    createCollaborationWorker: async (request, context) => {
      return collaborationRpc(() => withCaller(context, async (_actor, assertCaller, signal) => {
        const result = await owner().createWorker({
          ...(request.expectedProjectFingerprint !== undefined && { expectedProjectFingerprint: request.expectedProjectFingerprint }),
          ...(request.partner && { partner: partnerSelection(request.partner),
            ...(request.fastMode === undefined && !request.ultrafastMode && { inheritPartnerSpeed: true as const }) }),
          operationId: request.operationId,
          goalId: request.goalId,
          callerLeadSessionId: request.callerLeadSessionId,
          expectedGoalRevision: fromProtoRevision(request.expectedGoalRevision, "expected_goal_revision"),
          ...(request.parentWorkerId === undefined ? {} : { parentWorkerId: request.parentWorkerId }),
          label: request.label,
          role: request.role,
          assignment: request.assignment,
          ...(request.taskModelGroupId === undefined ? {} : { taskModelGroupId: request.taskModelGroupId }),
          signal,
          ...(request.workspace === undefined ? {} : { workspace: {
            ...(request.workspace.workingDirectory === undefined ? {} : { workingDirectory: request.workspace.workingDirectory }),
            createWorktree: request.workspace.createWorktree,
            ...(request.workspace.sourceRef === undefined ? {} : { sourceRef: request.workspace.sourceRef })
          } }),
          route: {
            targetId: request.targetId,
            ...(request.providerId === undefined ? {} : { providerId: request.providerId }),
            ...(request.modelId === undefined ? {} : { modelId: request.modelId }),
            ...(request.effort === undefined ? {} : { effort: request.effort }),
            fastMode: contract.decodeModelSpeed(request),
            ...(request.permissionMode === contract.PermissionMode.UNSPECIFIED ? {} : { permissionMode: fromProtoPermissionMode(request.permissionMode) }),
            planMode: request.planMode
          }
        }, assertCaller);
        return create(contract.CreateCollaborationWorkerResponseSchema, {
          tree: toProtoTree(result.tree),
          worker: toProtoWorker(owner().projectWorker(result.worker))
        });
      }));
    },
    updateCollaborationWorker: (request, context) => {
      authenticate(context);
      return collaborationRpc(() => {
        const result = owner().updateWorker({
          operationId: request.operationId,
          workerId: request.workerId,
          callerLeadSessionId: request.callerLeadSessionId,
          expectedRevision: fromProtoRevision(request.expectedRevision, "expected_revision"),
          ...(request.label === undefined ? {} : { label: request.label }),
          ...(request.role === undefined ? {} : { role: request.role }),
          ...(request.assignment === undefined ? {} : { assignment: request.assignment })
        });
        return create(contract.UpdateCollaborationWorkerResponseSchema, {
          tree: toProtoTree(result.tree),
          worker: toProtoWorker(owner().projectWorker(result.worker))
        });
      });
    },
    focusCollaborationWorker: (request, context) => {
      authenticate(context);
      return collaborationRpc(() => create(contract.FocusCollaborationWorkerResponseSchema, {
        tree: toProtoTree(owner().focusWorker({
          operationId: request.operationId,
          goalId: request.goalId,
          callerLeadSessionId: request.callerLeadSessionId,
          ...(request.workerId === undefined ? {} : { workerId: request.workerId }),
          ...(request.expectedWorkerRevision === undefined
            ? {}
            : {
                expectedWorkerRevision: fromProtoRevision(
                  request.expectedWorkerRevision,
                  "expected_worker_revision"
                )
              })
        }))
      }));
    },
    wakeCollaborationWorker: async (request, context) => {
      return collaborationRpc(() => withCaller(context, async (_actor, assertCaller) => {
        const result = await owner().wakeWorker({
          operationId: request.operationId,
          workerId: request.workerId,
          callerLeadSessionId: request.callerLeadSessionId,
          expectedRevision: fromProtoRevision(request.expectedRevision, "expected_revision"),
          expectedSessionGeneration: safeNumber(
            request.expectedSessionGeneration,
            "expected_session_generation"
          )
        }, assertCaller);
        return create(contract.WakeCollaborationWorkerResponseSchema, {
          tree: toProtoTree(result.tree),
          worker: toProtoWorker(owner().projectWorker(result.worker))
        });
      }));
    },
    stopCollaborationWorker: async (request, context) => {
      return collaborationRpc(() => withCaller(context, async (_actor, assertCaller) => {
        const result = await owner().stopWorker({
          operationId: request.operationId,
          workerId: request.workerId,
          callerLeadSessionId: request.callerLeadSessionId,
          expectedRevision: fromProtoRevision(request.expectedRevision, "expected_revision"),
          ...(request.expectedSessionGeneration === undefined
            ? {}
            : {
                expectedSessionGeneration: safeNumber(
                  request.expectedSessionGeneration,
                  "expected_session_generation"
                )
              })
        }, assertCaller);
        return create(contract.StopCollaborationWorkerResponseSchema, {
          tree: toProtoTree(result.tree),
          worker: toProtoWorker(owner().projectWorker(result.worker))
        });
      }));
    },
    releaseCollaborationWorker: async (request, context) => {
      return collaborationRpc(() => withCaller(context, async (_actor, assertCaller) => {
        const result = await owner().releaseWorker({
          operationId: request.operationId,
          workerId: request.workerId,
          callerLeadSessionId: request.callerLeadSessionId,
          expectedRevision: fromProtoRevision(request.expectedRevision, "expected_revision"),
          expectedSessionGeneration: safeNumber(
            request.expectedSessionGeneration,
            "expected_session_generation"
          )
        }, assertCaller);
        return create(contract.ReleaseCollaborationWorkerResponseSchema, {
          tree: toProtoTree(result.tree),
          worker: toProtoWorker(owner().projectWorker(result.worker))
        });
      }));
    },
    archiveCollaborationWorker: async (request, context) => {
      return collaborationRpc(() => withCaller(context, async (_actor, assertCaller) => {
        const result = await owner().archiveWorker({
          operationId: request.operationId,
          workerId: request.workerId,
          callerLeadSessionId: request.callerLeadSessionId,
          expectedRevision: fromProtoRevision(request.expectedRevision, "expected_revision")
        }, assertCaller);
        return create(contract.ArchiveCollaborationWorkerResponseSchema, {
          tree: toProtoTree(result.tree),
          worker: toProtoWorker(owner().projectWorker(result.worker))
        });
      }));
    },
    sendCollaborationWorkerMessage: async (request, context) => {
      return collaborationRpc(() => withCaller(context, async (_actor, assertCaller) => {
        const result = await owner().sendMessage({
          operationId: request.operationId,
          goalId: request.goalId,
          workerId: request.workerId,
          callerLeadSessionId: request.callerLeadSessionId,
          expectedWorkerRevision: fromProtoRevision(
            request.expectedWorkerRevision,
            "expected_worker_revision"
          ),
          expectedSessionGeneration: safeNumber(
            request.expectedSessionGeneration,
            "expected_session_generation"
          ),
          assertCurrent: assertCaller,
          message: request.message
        });
        return create(contract.SendCollaborationWorkerMessageResponseSchema, {
          tree: toProtoTree(result.tree),
          dispatch: toProtoDispatch(result.dispatch)
        });
      }));
    },
    interruptCollaborationWorker: async (request, context) => {
      return collaborationRpc(() => withCaller(context, async (_actor, assertCaller) => {
        const result = await owner().interruptWorker({
          operationId: request.operationId,
          goalId: request.goalId,
          workerId: request.workerId,
          callerLeadSessionId: request.callerLeadSessionId,
          expectedWorkerRevision: fromProtoRevision(
            request.expectedWorkerRevision,
            "expected_worker_revision"
          ),
          expectedSessionGeneration: safeNumber(
            request.expectedSessionGeneration,
            "expected_session_generation"
          ),
          message: request.message
        }, assertCaller);
        return create(contract.InterruptCollaborationWorkerResponseSchema, {
          tree: toProtoTree(result.tree),
          dispatch: toProtoDispatch(result.dispatch),
          stopOutcome: toProtoInterruptStopOutcome(result.stopOutcome)
        });
      }));
    },
    editCollaborationDispatch: (request, context) => {
      authenticate(context);
      return collaborationRpc(() => {
        const result = owner().editDispatch({
          operationId: request.operationId,
          dispatchId: request.dispatchId,
          callerLeadSessionId: request.callerLeadSessionId,
          expectedDispatchRevision: fromProtoRevision(
            request.expectedDispatchRevision,
            "expected_dispatch_revision"
          ),
          expectedQueueRevision: fromProtoRevision(
            request.expectedQueueRevision,
            "expected_queue_revision"
          ),
          message: request.message
        });
        return create(contract.EditCollaborationDispatchResponseSchema, {
          tree: toProtoTree(result.tree),
          dispatch: toProtoDispatch(result.dispatch)
        });
      });
    },
    cancelCollaborationDispatch: (request, context) => {
      authenticate(context);
      return collaborationRpc(() => {
        const result = owner().cancelDispatch({
          operationId: request.operationId,
          dispatchId: request.dispatchId,
          callerLeadSessionId: request.callerLeadSessionId,
          expectedDispatchRevision: fromProtoRevision(
            request.expectedDispatchRevision,
            "expected_dispatch_revision"
          ),
          expectedQueueRevision: fromProtoRevision(
            request.expectedQueueRevision,
            "expected_queue_revision"
          )
        });
        return create(contract.CancelCollaborationDispatchResponseSchema, {
          tree: toProtoTree(result.tree),
          dispatch: toProtoDispatch(result.dispatch)
        });
      });
    },
    mergeCollaborationDispatches: (request, context) => {
      authenticate(context);
      return collaborationRpc(() => {
        const result = owner().mergeDispatches({
          operationId: request.operationId,
          goalId: request.goalId,
          workerId: request.workerId,
          callerLeadSessionId: request.callerLeadSessionId,
          dispatches: request.dispatches.map((candidate, index) => ({
            dispatchId: candidate.dispatchId,
            expectedDispatchRevision: fromProtoRevision(
              candidate.expectedDispatchRevision,
              `dispatches[${index}].expected_dispatch_revision`
            ),
            expectedQueueRevision: fromProtoRevision(
              candidate.expectedQueueRevision,
              `dispatches[${index}].expected_queue_revision`
            )
          }))
        });
        return create(contract.MergeCollaborationDispatchesResponseSchema, {
          tree: toProtoTree(result.tree),
          dispatches: result.dispatches.map(toProtoDispatch)
        });
      });
    }
  };
}

export function toProtoCollaborationGoalTree(view: CollaborationGoalTreeView): contract.CollaborationGoalTree {
  return toProtoTree(view);
}

function toProtoTree(view: CollaborationGoalTreeView): contract.CollaborationGoalTree {
  const workers = new Map(view.workers.map((worker) => [worker.id, worker]));
  return create(contract.CollaborationGoalTreeSchema, {
    goal: toProtoGoal(view.goal),
    workers: view.workers.map(toProtoWorker),
    pairedWorkers: [...(view.pairedWorkers ?? [])],
    queue: view.queue.map((entry, index) => {
      const worker = workers.get(entry.dispatch.workerId);
      return create(contract.CollaborationQueueEntrySchema, {
        dispatch: toProtoDispatch(entry.dispatch),
        ...(entry.queueItem === undefined || worker?.sessionGeneration === undefined
          ? {}
          : {
              queueItem: toProtoQueueItem(entry.queueItem, {
                backendId: worker.backendId,
                targetId: worker.targetId,
                source: "system",
                generation: worker.sessionGeneration
              }, BigInt(index))
            })
      });
    }),
    ...(view.focusedWorkerId === undefined ? {} : { focusedWorkerId: view.focusedWorkerId })
  });
}

function partnerSelection(value: contract.CollaborationPartner) {
  return { id: value.id, profileVersion: safeNumber(value.profileVersion, "profile_version") };
}

function toProtoGoal(goal: CollaborationGoalRecord & { readonly leadPartner?: AssignedPartner }): contract.CollaborationGoal {
  return create(contract.CollaborationGoalSchema, {
    ...(goal.leadPartner && { leadPartner: toProtoCollaborationPartner(goal.leadPartner) }),
    goalId: goal.id,
    leadId: goal.leadId,
    leadSessionId: goal.leadSessionId,
    backendId: goal.backendId,
    targetId: goal.targetId,
    sessionGeneration: BigInt(goal.sessionGeneration),
    backendInstanceGeneration: BigInt(goal.backendInstanceGeneration),
    title: goal.title,
    objective: goal.objective,
    ...(goal.maximumWorkers === undefined ? {} : { maximumWorkers: goal.maximumWorkers }),
    status: toProtoGoalStatus(goal.status),
    ...(goal.lastError === undefined ? {} : { error: toProtoErrorInfo(goal.lastError) }),
    createdAt: toProtoTimestamp(goal.createdAt),
    updatedAt: toProtoTimestamp(goal.updatedAt),
    ...(goal.completedAt === undefined ? {} : { completedAt: toProtoTimestamp(goal.completedAt) }),
    revision: toProtoRevision(goal.revision)
  });
}

function toProtoWorker(worker: CollaborationWorkerProjection): contract.CollaborationWorker {
  return create(contract.CollaborationWorkerSchema, {
    ...(worker.partner && { partner: toProtoCollaborationPartner(worker.partner) }),
    workerId: worker.id,
    goalId: worker.goalId,
    ...(worker.parentWorkerId === undefined ? {} : { parentWorkerId: worker.parentWorkerId }),
    ...(worker.sessionId === undefined ? {} : { sessionId: worker.sessionId }),
    ...(worker.workspace === undefined ? {} : { workspace: { ...worker.workspace, sourceKind: toWorkerSourceKind(worker.workspace.sourceKind) } }),
    route: create(contract.CollaborationWorkerRouteSchema, {
      backendId: worker.backendId,
      targetId: worker.targetId,
      ...(worker.taskModelGroupId === undefined ? {} : { taskModelGroupId: worker.taskModelGroupId }),
      ...(worker.providerId === undefined ? {} : { providerId: worker.providerId }),
      ...(worker.modelId === undefined ? {} : { modelId: worker.modelId }),
      ...(worker.effort === undefined ? {} : { effort: worker.effort }),
      ...contract.encodeModelSpeed(worker.fastMode),
      permissionMode: toProtoPermissionMode(worker.permissionMode),
      planMode: worker.planMode
    }),
    ...(worker.sessionGeneration === undefined
      ? {}
      : { sessionGeneration: BigInt(worker.sessionGeneration) }),
    ...(worker.backendInstanceGeneration === undefined
      ? {}
      : { backendInstanceGeneration: BigInt(worker.backendInstanceGeneration) }),
    label: worker.label,
    role: worker.role,
    assignment: worker.assignment,
    status: toProtoWorkerStatus(worker.status),
    focused: worker.focused,
    runtimeReleased: worker.runtimeReleased,
    softLimitWarning: worker.softLimitWarning,
    ...(worker.idleSince === undefined ? {} : { idleSince: toProtoTimestamp(worker.idleSince) }),
    ...(worker.lastError === undefined ? {} : { error: toProtoErrorInfo(worker.lastError) }),
    createdAt: toProtoTimestamp(worker.createdAt),
    updatedAt: toProtoTimestamp(worker.updatedAt),
    revision: toProtoRevision(worker.revision)
  });
}

function toProtoDispatch(dispatch: CollaborationDispatchRecord): contract.CollaborationDispatch {
  return create(contract.CollaborationDispatchSchema, {
    dispatchId: dispatch.id,
    goalId: dispatch.goalId,
    workerId: dispatch.workerId,
    callerLeadSessionId: dispatch.callerLeadSessionId,
    operationId: dispatch.operationId,
    ...(dispatch.queueItemId === undefined ? {} : { queueItemId: dispatch.queueItemId }),
    message: dispatch.message,
    status: toProtoDispatchStatus(dispatch.status),
    ...(dispatch.mergedIntoDispatchId === undefined
      ? {}
      : { mergedIntoDispatchId: dispatch.mergedIntoDispatchId }),
    createdAt: toProtoTimestamp(dispatch.createdAt),
    updatedAt: toProtoTimestamp(dispatch.updatedAt),
    revision: toProtoRevision(dispatch.revision)
  });
}

function toWorkerSourceKind(kind: import("./collaboration-worker-workspace.js").WorkerSourceKind | undefined) {
  const values = contract.CollaborationWorkerSourceKind;
  return kind ? { current: values.CURRENT, explicit: values.EXPLICIT, remembered: values.REMEMBERED,
    noPreference: values.NO_PREFERENCE, unavailablePreference: values.UNAVAILABLE_PREFERENCE }[kind] : values.UNSPECIFIED;
}

function toProtoGoalStatus(status: CollaborationGoalStatus): contract.CollaborationGoalStatus {
  if (status === "active") return contract.CollaborationGoalStatus.ACTIVE;
  if (status === "completed") return contract.CollaborationGoalStatus.COMPLETED;
  if (status === "stopped") return contract.CollaborationGoalStatus.STOPPED;
  if (status === "failed") return contract.CollaborationGoalStatus.FAILED;
  return contract.CollaborationGoalStatus.ARCHIVED;
}

function fromProtoGoalTerminalStatus(
  status: contract.CollaborationGoalStatus
): Exclude<CollaborationGoalStatus, "active"> {
  if (status === contract.CollaborationGoalStatus.COMPLETED) return "completed";
  if (status === contract.CollaborationGoalStatus.STOPPED) return "stopped";
  if (status === contract.CollaborationGoalStatus.FAILED) return "failed";
  if (status === contract.CollaborationGoalStatus.ARCHIVED) return "archived";
  throw new ConnectError("A terminal collaboration Goal status is required.", Code.InvalidArgument);
}

function toProtoWorkerStatus(status: CollaborationWorkerStatus): contract.CollaborationWorkerStatus {
  if (status === "provisioning") return contract.CollaborationWorkerStatus.PROVISIONING;
  if (status === "idle") return contract.CollaborationWorkerStatus.IDLE;
  if (status === "queued") return contract.CollaborationWorkerStatus.QUEUED;
  if (status === "running") return contract.CollaborationWorkerStatus.RUNNING;
  if (status === "completed") return contract.CollaborationWorkerStatus.COMPLETED;
  if (status === "failed") return contract.CollaborationWorkerStatus.FAILED;
  if (status === "stopping") return contract.CollaborationWorkerStatus.STOPPING;
  if (status === "stopped") return contract.CollaborationWorkerStatus.STOPPED;
  if (status === "dispatch_unknown") return contract.CollaborationWorkerStatus.DISPATCH_UNKNOWN;
  return contract.CollaborationWorkerStatus.ARCHIVED;
}

function toProtoDispatchStatus(status: CollaborationDispatchStatus): contract.CollaborationDispatchStatus {
  if (status === "preparing") return contract.CollaborationDispatchStatus.PREPARING;
  if (status === "queued") return contract.CollaborationDispatchStatus.QUEUED;
  if (status === "merged") return contract.CollaborationDispatchStatus.MERGED;
  if (status === "cancelled") return contract.CollaborationDispatchStatus.CANCELLED;
  return contract.CollaborationDispatchStatus.DISPATCH_UNKNOWN;
}

function toProtoInterruptStopOutcome(
  outcome: CollaborationInterruptStopOutcome
): contract.CollaborationInterruptStopOutcome {
  switch (outcome) {
    case "stopped": return contract.CollaborationInterruptStopOutcome.STOPPED;
    case "not_running": return contract.CollaborationInterruptStopOutcome.NOT_RUNNING;
    case "unconfirmed": return contract.CollaborationInterruptStopOutcome.UNCONFIRMED;
    case "requested": return contract.CollaborationInterruptStopOutcome.REQUESTED;
    case "already_queued": return contract.CollaborationInterruptStopOutcome.ALREADY_QUEUED;
  }
}

function fromProtoPermissionMode(value: contract.PermissionMode): "ask" | "acceptEdits" | "auto" | "bypassPermissions" {
  if (value === contract.PermissionMode.ASK) return "ask";
  if (value === contract.PermissionMode.AUTO) return "auto";
  if (value === contract.PermissionMode.ACCEPT_EDITS) return "acceptEdits";
  if (value === contract.PermissionMode.BYPASS_PERMISSIONS) return "bypassPermissions";
  throw new ConnectError("Unknown collaboration worker permission mode.", Code.InvalidArgument);
}

function toProtoPermissionMode(value: "ask" | "acceptEdits" | "auto" | "bypassPermissions"): contract.PermissionMode {
  if (value === "ask") return contract.PermissionMode.ASK;
  if (value === "auto") return contract.PermissionMode.AUTO;
  if (value === "acceptEdits") return contract.PermissionMode.ACCEPT_EDITS;
  return contract.PermissionMode.BYPASS_PERMISSIONS;
}

async function collaborationRpc<T>(effect: () => Promise<T>): Promise<T>;
function collaborationRpc<T>(effect: () => T): T;
function collaborationRpc<T>(effect: () => T | Promise<T>): T | Promise<T> {
  try {
    const result = effect();
    return result instanceof Promise
      ? result.catch((error: unknown) => { throw collaborationConnectError(error); })
      : result;
  } catch (error) {
    throw collaborationConnectError(error);
  }
}

function collaborationConnectError(error: unknown): unknown {
  if (error instanceof ConnectError) return error;
  if (error instanceof CollaborationWorkerLabelConflictError) {
    const creating = error.reason === "creating";
    return new ConnectError(error.message, creating ? Code.Aborted : Code.AlreadyExists, undefined, [{
      desc: contract.ErrorInfoSchema, value: create(contract.ErrorInfoSchema, { code: creating
        ? contract.COLLABORATION_WORKER_CREATING_LABEL_CODE : contract.COLLABORATION_WORKER_DUPLICATE_LABEL_CODE })
    }]);
  }
  if (error instanceof WorkerHardLimitError) {
    return new ConnectError(error.message, Code.ResourceExhausted, undefined, [{
      desc: contract.ErrorInfoSchema,
      value: create(contract.ErrorInfoSchema, { code: contract.COLLABORATION_WORKER_HARD_LIMIT_CODE })
    }]);
  }
  if (error instanceof CollaborationGoalManagerError && error.code === "DEVICE_LINK_ACCESS_REVOKED") {
    return new ConnectError(error.message, Code.PermissionDenied, undefined, [{
      desc: contract.ErrorInfoSchema, value: create(contract.ErrorInfoSchema, { code: "DEVICE_LINK_ACCESS_REVOKED" })
    }]);
  }
  if (error instanceof CollaborationGoalManagerError && error.code === contract.PAIRED_WORKER_SELECTION_CHANGED_CODE
    || error instanceof RevisionConflictError && (error.resource === "Paired Worker" || error.resource === "Paired Worker Goal")) {
    return new ConnectError(error.message, Code.Aborted, undefined, [{
      desc: contract.ErrorInfoSchema, value: create(contract.ErrorInfoSchema, { code: contract.PAIRED_WORKER_SELECTION_CHANGED_CODE })
    }]);
  }
  if (error instanceof CollaborationGoalManagerError) {
    return new ConnectError(
      error.message,
      error.code === "COLLABORATION_WORKER_ROUTE_UNAVAILABLE"
        ? Code.FailedPrecondition
        : Code.Aborted
    );
  }
  if (error instanceof NotFoundError) return new ConnectError(error.message, Code.NotFound);
  if (error instanceof PartnerStoreError) return new ConnectError(error.message, error.code === "PARTNER_NOT_FOUND" ? Code.NotFound : Code.FailedPrecondition);
  if (error instanceof OperationConflictError) return new ConnectError(error.message, Code.AlreadyExists);
  if (error instanceof OperationPreviouslyFailedError || error instanceof InvalidStateTransitionError) {
    return new ConnectError(error.message, Code.FailedPrecondition);
  }
  if (error instanceof OperationInProgressError || error instanceof RevisionConflictError
    || error instanceof StaleGenerationError) {
    return new ConnectError(error.message, Code.Aborted);
  }
  if (error instanceof AuthorizationError) return new ConnectError(error.message, Code.Unauthenticated);
  if (error instanceof StoreError) return new ConnectError(error.message, Code.InvalidArgument);
  return error;
}

function safeNumber(value: bigint, field: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ConnectError(`${field} is outside the supported range.`, Code.InvalidArgument);
  }
  return Number(value);
}
