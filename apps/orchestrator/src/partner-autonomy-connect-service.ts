import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { toProtoRevision, toProtoTimestamp } from "./proto-mapper.js";
import type { PartnerAutonomyManager, PartnerObservedTask } from "./partner-autonomy.js";
import type { PartnerWorkbenchManager } from "./partner-workbench-manager.js";
import { toProtoGlanceWorkspace } from "./partner-workbench-connect-service.js";

export function createPartnerAutonomyConnectMethods(manager: PartnerAutonomyManager | undefined,
  authenticate: (context: HandlerContext) => unknown, workbench?: Pick<PartnerWorkbenchManager, "readGlance">): Pick<ServiceImpl<typeof contract.PartnerService>,
    "getPartnerAutonomySettings" | "updatePartnerAutonomySettings" | "getPartnerGlance" | "readPartnerChannel" | "setPartnerChannelPinned"> {
  const owner = () => { if (!manager) throw new ConnectError("Partner task observation is unavailable.", Code.Unimplemented); return manager; };
  const current = (context: HandlerContext) => { context.signal.throwIfAborted(); return authenticate(context); };
  const retired = (_request: unknown, context: HandlerContext): never => {
    current(context);
    throw new ConnectError("Automatic Partner follow-up has been retired.", Code.Unimplemented);
  };
  return {
    getPartnerAutonomySettings: retired,
    updatePartnerAutonomySettings: retired,
    readPartnerChannel: (request, context) => {
      current(context);
      const observer = owner(), selected = selection(request.selection);
      let page;
      try { page = observer.readChannel(selected, request.beforeCursor); }
      catch { throw new ConnectError("The original channel is unavailable.", Code.FailedPrecondition); }
      current(context);
      return create(contract.ReadPartnerChannelResponseSchema, { selection: request.selection, nextBeforeCursor: page.nextBeforeCursor,
        messages: page.messages.map(message => ({ ...message, sentAt: toProtoTimestamp(message.sentAt) })) });
    },
    setPartnerChannelPinned: (request, context) => {
      const connection = current(context) as { id?: string } | undefined;
      const observer = owner(), selected = selection(request.selection);
      if (!connection?.id) throw new ConnectError("The original connection is unavailable.", Code.Unauthenticated);
      if (!request.operationId.trim() || request.operationId.length > 256 || !request.expectedSessionRevision?.value) {
        throw new ConnectError("The original task revision and operation are required.", Code.InvalidArgument);
      }
      try { observer.pinChannel(selected, request.operationId, connection.id, request.expectedSessionRevision.value, request.pinned); }
      catch { throw new ConnectError("The original channel or task changed.", Code.FailedPrecondition); }
      current(context);
      return create(contract.SetPartnerChannelPinnedResponseSchema, { selection: request.selection });
    },
    getPartnerGlance: async (request, context) => {
      current(context);
      const observer = owner();
      if (request.assistantGroup && (request.partnerId || request.includeWorkspace)) {
        throw new ConnectError("Choose one task owner.", Code.InvalidArgument);
      }
      const include = request.includeWorkspace && !request.offset && !request.snapshotToken;
      const workspace = include && workbench
        ? await workbench.readGlance(request.partnerId).then(toProtoGlanceWorkspace).catch(() => undefined) : undefined;
      current(context);
      const result = request.assistantGroup
        ? await observer.assistantGlance(request.assistantGroup, request.snapshotToken, request.offset, context.signal, () => current(context))
          .catch(() => { current(context); throw new ConnectError("The original group task source changed.", Code.FailedPrecondition); })
        : observer.glance(request.partnerId, request.snapshotToken, request.offset);
      current(context);
      return create(contract.GetPartnerGlanceResponseSchema, { partnerId: result.partnerId,
        partnerRevision: result.partnerRevision === undefined ? undefined : toProtoRevision(result.partnerRevision),
        assistantGroup: result.assistantGroup && { ...result.assistantGroup, accessRevision: BigInt(result.assistantGroup.accessRevision) },
        workspace, workspaceUnavailable: include && !workspace,
        snapshotToken: result.snapshotToken, nextOffset: result.nextOffset, waitingCount: result.waitingCount, workingCount: result.workingCount,
        observedAt: toProtoTimestamp(result.observedAt), rows: result.rows.map(row => ({ sessionId: row.sessionId,
          generation: BigInt(row.generation), targetId: row.targetId, title: row.title, phase: phase(row.phase),
          phaseSince: toProtoTimestamp(row.phaseSince), ...(row.startedAt === undefined ? {} : { startedAt: toProtoTimestamp(row.startedAt) }),
          question: row.question, creatorPartnerId: row.creatorPartnerId,
          channel: row.channel && { ...row.channel, sessionRevision: toProtoRevision(BigInt(row.channel.sessionRevision)),
            activityAt: toProtoTimestamp(row.channel.activityAt) },
          group: row.group && { ...row.group, accessRevision: BigInt(row.group.accessRevision) },
          interactionId: row.interactionId, readOnly: row.readOnly, deviceId: row.deviceId, deviceName: row.deviceName, online: row.online })) });
    }
  };
}
function selection(value: contract.PartnerChannelSelection | undefined) {
  if (!value?.partnerId || !value.partnerRevision?.value || !value.sessionId || !value.targetId || !value.generation || !value.bindingKey) {
    throw new ConnectError("Select an observed Partner channel.", Code.InvalidArgument);
  }
  const { partnerId, partnerRevision, sessionId, targetId, generation, bindingKey } = value;
  return { partnerId, partnerRevision: partnerRevision.value, sessionId, targetId, generation, bindingKey };
}
function phase(value: PartnerObservedTask["phase"]): contract.PartnerGlancePhase {
  switch (value) {
    case "running": return contract.PartnerGlancePhase.RUNNING;
    case "waiting-permission": return contract.PartnerGlancePhase.WAITING_PERMISSION;
    case "waiting-answer": return contract.PartnerGlancePhase.WAITING_ANSWER;
    case "errored": return contract.PartnerGlancePhase.ERRORED;
    case "usage-limit": return contract.PartnerGlancePhase.USAGE_LIMIT;
    case "idle": return contract.PartnerGlancePhase.UNSPECIFIED;
  }
}
