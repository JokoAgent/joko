import { create } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { inferenceConcurrencyState, setInferenceConcurrency } from "./extension-inference-concurrency.js";
import type { ConnectionManager } from "./connection-manager.js";
import {
  ExtensionTaskFailure,
  type ExtensionTaskFailureCode,
  type ExtensionTaskPermissionMode,
  type ExtensionTaskWorkerPermissionMode,
  type ExtensionTasks
} from "./extension-tasks.js";

function toProtoPermissionMode(mode: ExtensionTaskPermissionMode): contract.PermissionMode {
  if (mode === "bypassPermissions") return contract.PermissionMode.BYPASS_PERMISSIONS;
  if (mode === "auto") return contract.PermissionMode.AUTO;
  if (mode === "acceptEdits") return contract.PermissionMode.ACCEPT_EDITS;
  return contract.PermissionMode.ASK;
}

function fromProtoPermissionMode(mode: contract.PermissionMode): ExtensionTaskPermissionMode | undefined {
  if (mode === contract.PermissionMode.BYPASS_PERMISSIONS) return "bypassPermissions";
  if (mode === contract.PermissionMode.AUTO) return "auto";
  if (mode === contract.PermissionMode.ACCEPT_EDITS) return "acceptEdits";
  if (mode === contract.PermissionMode.ASK) return "ask";
  return undefined;
}

function fromProtoWorkerPermissionMode(mode: contract.PermissionMode): ExtensionTaskWorkerPermissionMode | undefined {
  if (mode === contract.PermissionMode.BYPASS_PERMISSIONS) return "bypassPermissions";
  if (mode === contract.PermissionMode.AUTO) return "auto";
  return undefined;
}

const taskFailureCodes: Readonly<Record<ExtensionTaskFailureCode, Code>> = {
  HOST_NOT_READY: Code.Unavailable, IDEMPOTENCY_CONFLICT: Code.AlreadyExists, INVALID_REQUEST: Code.InvalidArgument,
  PERMISSION_DENIED: Code.PermissionDenied, RECONCILING: Code.Unavailable, ROUTE_UNAVAILABLE: Code.FailedPrecondition,
  RUN_NOT_FOUND: Code.NotFound, STALE_REVISION: Code.Aborted, TASK_BUSY: Code.FailedPrecondition, TASK_NOT_FOUND: Code.NotFound,
  UNSUPPORTED_PERMISSION_MODE: Code.FailedPrecondition, CONFIRMATION_REQUIRED: Code.PermissionDenied,
  INVALID_INVOCATION: Code.FailedPrecondition
};

/** Host settings and user takeover only; the author runtime cannot call this service. */
export function createExtensionTaskConnectService(tasks: ExtensionTasks | undefined, connections: ConnectionManager, reconcile: () => void): ServiceImpl<typeof contract.ExtensionTaskService> {
  const owner = (context: HandlerContext) => {
    const connection = connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
    if (!tasks) throw new ConnectError("Plugin task management is unavailable.", Code.Unavailable);
    const assertCurrent = () => { context.signal.throwIfAborted(); connections.fence(connection); reconcile(); };
    assertCurrent(); return { tasks, connectionId: connection.id, deviceId: connection.deviceId, assertCurrent };
  };
  const withOwner = async <T>(context: HandlerContext, call: (owned: ReturnType<typeof owner>) => T | Promise<T>): Promise<T> => {
    try { return await call(owner(context)); }
    catch (error) {
      if (error instanceof ExtensionTaskFailure) throw new ConnectError(error.message, taskFailureCodes[error.code]);
      throw error;
    }
  };
  const state = (id: string, value: ReturnType<ExtensionTasks["preferences"]>, connectionId: string) => {
    const review = tasks?.imProjects.pending(id, connectionId);
    return create(contract.ExtensionTaskPreferencesSchema, {
    concurrency: tasks && inferenceConcurrencyState(tasks.options.store, tasks.options.catalog.get(id)),
    imPermissionReview: review && { ...review, projectPermission: toProtoPermissionMode(review.projectPermission),
      requestedPermission: toProtoPermissionMode(review.requestedPermission) },
    extensionId: id, revision: { value: value.revision }, model: value.config.model && { ...value.config.model, ...contract.encodeModelSpeed(value.config.model.fastMode) }, targetId: value.config.targetId,
    permissionMode: toProtoPermissionMode(value.config.permissionMode), im: tasks?.imSettings(id),
    ...(value.config.workerPermissionMode === undefined ? {} : { workerPermissionMode: toProtoPermissionMode(value.config.workerPermissionMode) }),
    showPreferences: value.show, tasksAvailable: value.tasks, models: value.models.map(model => ({ ...model, route: { ...model.route, ...contract.encodeModelSpeed(model.route.fastMode) }, efforts: [...model.efforts] })),
    directories: value.targets.map(target => ({ targetId: target.id, name: target.displayName, backendId: target.backendId })),
    writeRequests: value.writeRequests.map(request => ({ ...request, mode: toProtoPermissionMode(request.mode) }))
    });
  };
  return {
    getPreferences: (request, context) => withOwner(context, owned => ({ preferences: state(request.extensionId, owned.tasks.preferences(request.extensionId, owned.deviceId), owned.connectionId) })),
    reviewImPermission: (request, context) => withOwner(context, owned => {
      if (!request.reviewId || !request.expectedExtensionRevision || !request.expectedPreferencesRevision || request.allow === undefined)
        throw new ConnectError("An explicit decision on the original project review is required.", Code.InvalidArgument);
      owned.assertCurrent();
      owned.tasks.imProjects.decide(request.extensionId, owned.connectionId, request.reviewId, request.expectedExtensionRevision.value,
        request.expectedPreferencesRevision.value, request.allow);
      return { preferences: state(request.extensionId, owned.tasks.preferences(request.extensionId, owned.deviceId), owned.connectionId) };
    }),
    setInferenceConcurrency: (request, context) => withOwner(context, owned => {
      if (!request.expectedExtensionRevision || !request.expectedRevision) {
        throw new ConnectError("Review the current plugin and concurrency limit.", Code.InvalidArgument);
      }
      owned.assertCurrent();
      const { store, catalog } = owned.tasks.options;
      const extension = catalog.get(request.extensionId);
      return { concurrency: setInferenceConcurrency(store, extension,
        request.expectedExtensionRevision.value, request.expectedRevision.value, request.limit) };
    }),
    setImBinding: (request, context) => withOwner(context, owned => {
      if (!request.expectedExtensionRevision || !request.expectedPartnerRevision || !request.expectedBindingRevision || !request.partnerId)
        throw new ConnectError("Current plugin, Partner and IM binding revisions are required.", Code.InvalidArgument);
      owned.tasks.configureImBinding(request.extensionId, request.expectedExtensionRevision.value, {
        partnerId: request.partnerId, partnerRevision: request.expectedPartnerRevision.value, bindingRevision: request.expectedBindingRevision.value,
        enabled: request.enabled, ownerCandidateId: request.ownerCandidateId
      }, owned.assertCurrent);
      return { preferences: state(request.extensionId, owned.tasks.preferences(request.extensionId, owned.deviceId), owned.connectionId) };
    }),
    updatePreferences: (request, context) => withOwner(context, owned => {
      const permissionMode = fromProtoPermissionMode(request.permissionMode);
      if (!request.expectedRevision || permissionMode === undefined) throw new ConnectError("A settings revision and supported permission mode are required.", Code.InvalidArgument);
      let workerPermissionMode: ExtensionTaskWorkerPermissionMode | undefined;
      if (request.workerPermissionMode !== undefined && request.workerPermissionMode !== contract.PermissionMode.UNSPECIFIED) {
        workerPermissionMode = fromProtoWorkerPermissionMode(request.workerPermissionMode);
        if (workerPermissionMode === undefined) throw new ConnectError("Worker permission mode must be Auto or Full access.", Code.InvalidArgument);
      }
      const result = owned.tasks.updatePreferences(request.extensionId, request.expectedRevision.value, {
        ...(request.model ? { model: { backendId: request.model.backendId, providerId: request.model.providerId, modelId: request.model.modelId,
          ...(request.model.agentDeviceId === undefined ? {} : { agentDeviceId: request.model.agentDeviceId }),
          ...(request.model.modelGroup === undefined ? {} : { modelGroup: request.model.modelGroup }),
          ...(request.model.selectionKey === undefined ? {} : { selectionKey: request.model.selectionKey }),
          ...(request.model.effort === undefined ? {} : { effort: request.model.effort }), fastMode: contract.decodeModelSpeed(request.model) } } : {}), ...(request.targetId === undefined ? {} : { targetId: request.targetId }),
        permissionMode,
        ...(workerPermissionMode === undefined ? {} : { workerPermissionMode })
      }, owned.assertCurrent, owned.deviceId, request.supportsModelSources);
      return { preferences: state(request.extensionId, result, owned.connectionId) };
    }),
    listBackgroundTasks: (request, context) => withOwner(context, owned => ({
      tasks: owned.tasks.backgroundTasks(request.extensionId).map(task => ({ ...task, updatedAt: timestampFromMs(task.updatedAt) }))
    })),
    revealTask: (request, context) => withOwner(context, owned => { owned.tasks.reveal(request.extensionId, request.taskId, owned.assertCurrent); return { taskId: request.taskId }; }),
    retryWriteAccess: (request, context) => withOwner(context, async owned => {
      const result = await owned.tasks.retryWriteAccess(request.extensionId, request.taskId, context.signal, owned.assertCurrent);
      owned.assertCurrent(); return { granted: result.granted, preferences: state(request.extensionId, owned.tasks.preferences(request.extensionId, owned.deviceId), owned.connectionId) };
    })
  };
}
