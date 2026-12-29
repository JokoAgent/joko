import { create, fromBinary, isMessage, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import type { DevicePeerNativeAgentPort } from "@joko/device-peer";
import { isTargetDeleted, type ConnectionRecord } from "@joko/store";
import { fromProtoRouteIdentity, toProtoPeer } from "./device-peer-connect-service.js";
import type { DevicePeerOwner } from "./device-peer-owner.js";
import type { HostedAgentSettings } from "./hosted-agent-settings.js";
import { toProtoCollaborationPartner } from "./collaboration-partners.js";
import { reviewPairedWorkerDirectory } from "./collaboration-worker-workspace.js";
import { pairedWorkerActivityQuery, pairedWorkerBoundProfileQuery, pairedWorkerCommand, pairedWorkerDirectory, pairedWorkerInterruptQuery, pairedWorkerOpenProfileQuery, pairedWorkerProject, pairedWorkerReceiptQuery, pairedWorkerSettlementQuery, type PairedWorkerExecution } from "./paired-worker-execution.js";

const required = ["collaboration_workers", "native_agents", "files", "process"] as const;
const catalogBytes = 2 * 1024 * 1024;
const directoryBytes = 24 * 1024;

/** Project metadata belongs to the executing service. Native Provider and model
 * visibility comes from its normal authenticated owner catalog. */
export function withCollaborationWorkerCatalog(base: DevicePeerNativeAgentPort, nodeId: string, settings: HostedAgentSettings,
  execution?: { owner: PairedWorkerExecution; controllerServerId: string;
    desktop?: { deviceId: string; capture(controllerDeviceId: string): () => void } }): DevicePeerNativeAgentPort {
  const lifetime = new AbortController();
  return {
    supportsExtensionSync: base.supportsExtensionSync, supportsCollaborationWorkers: true, supportsHistoryRead: base.supportsHistoryRead,
    supportsProviderScriptRead: base.supportsProviderScriptRead,
    supportsProviderShareManage: base.supportsProviderShareManage,
    supportsProviderSettingsManage: base.supportsProviderSettingsManage,
    async invoke(method, request, signal, principal) {
      if (method === contract.HostedAgentPeerMethod.WORKER_COMMAND || method === contract.HostedAgentPeerMethod.WORKER_SETTLEMENT) {
        if (!execution || request.byteLength > 192_000) throw new Error("Paired Worker commands are unavailable.");
        const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(request));
        const desktop = execution.desktop?.capture(principal.controllerDeviceId);
        const assertRoute = () => { lifetime.signal.throwIfAborted(); signal.throwIfAborted(); desktop?.(); };
        assertRoute();
        const owner = [execution.controllerServerId, principal.controllerDeviceId] as const;
        const observe = method === contract.HostedAgentPeerMethod.WORKER_SETTLEMENT;
        let receipt;
        if (observe && input && typeof input === "object" && "kind" in input && input.kind === "turn_activity") {
          receipt = await execution.owner.turnActivity(...owner, pairedWorkerActivityQuery.parse(input), signal, execution.desktop?.deviceId);
        } else if (observe && input && typeof input === "object" && "kind" in input && input.kind === "interrupt_target") {
          receipt = execution.owner.interruptPlan(...owner, pairedWorkerInterruptQuery.parse(input), execution.desktop?.deviceId);
        } else if (observe && input && typeof input === "object" && "kind" in input && input.kind === "open_profile") {
          receipt = execution.owner.openProfile(...owner, pairedWorkerOpenProfileQuery.parse(input).command, execution.desktop?.deviceId);
        } else if (observe && input && typeof input === "object" && "kind" in input && input.kind === "bound_profile") {
          receipt = execution.owner.boundProfile(...owner, pairedWorkerBoundProfileQuery.parse(input), execution.desktop?.deviceId);
        } else if (observe && input && typeof input === "object" && "kind" in input && input.kind === "command_receipt") {
          receipt = { receipt: execution.owner.commandReceipt(...owner, pairedWorkerReceiptQuery.parse(input).command, execution.desktop?.deviceId) };
        } else if (observe) {
          receipt = execution.owner.settlement(...owner, pairedWorkerSettlementQuery.parse(input), execution.desktop?.deviceId);
        } else {
          receipt = await execution.owner.execute(...owner, pairedWorkerCommand.parse(input), assertRoute, execution.desktop?.deviceId, principal.workerSource);
        }
        assertRoute(); return new TextEncoder().encode(JSON.stringify(receipt));
      }
      if (method !== contract.HostedAgentPeerMethod.WORKER_CATALOG) return base.invoke(method, request, signal, principal);
      if (request.byteLength > directoryBytes) throw new Error("The Worker directory query exceeds the request limit.");
      const directory = request.byteLength ? fromBinary(contract.PreviewPairedWorkerDirectorySchema, request) : undefined;
      const current = AbortSignal.any([signal, lifetime.signal]); current.throwIfAborted();
      const desktop = execution?.desktop?.capture(principal.controllerDeviceId);
      desktop?.();
      const before = settings.snapshot();
      if (!before.value.remoteControlEnabled) throw new Error("Remote execution is disabled on this computer.");
      const response = await base.invoke(contract.HostedAgentPeerMethod.GET_CATALOG,
        toBinary(contract.GetHostedAgentCatalogRequestSchema, create(contract.GetHostedAgentCatalogRequestSchema, { format: 1 })), current, principal);
      current.throwIfAborted();
      desktop?.();
      const native = fromBinary(contract.GetHostedAgentCatalogResponseSchema, response);
      if (!native.remoteControlEnabled || settings.snapshot().revision !== before.revision) throw new Error("Remote execution permission changed.");
      const targets: contract.CollaborationExecutionTarget[] = [];
      let bytes = 0;
      for (const backend of native.backends) {
        if (backend.nodeId !== nodeId) continue;
        const instance = settings.store.getBackend(backend.backendId).descriptor;
        if (instance.health === "unavailable" || BigInt(instance.instanceGeneration) !== backend.instanceGeneration) continue;
        const effort = instance.capabilities.get("model.effort")?.supported === true;
        const speed = instance.capabilities.get("model.fast_mode")?.supported === true;
        const modes = instance.capabilities.get("permission.modes");
        const permissionModes = modes?.supported ? Object.entries(contract.pairedWorkerPermissionModes)
          .filter(([name]) => modes.options?.includes(name)).map(([, value]) => value) : [];
        const models = backend.providers.filter(provider => provider.connected && provider.remoteInvocationEnabled)
          .flatMap(provider => provider.models.flatMap(model => model.available && model.key?.modelId && model.key.providerId === provider.providerId
            && contract.allowsConversationOutput(model.outputModalities.includes(contract.ModelOutputModality.TEXT), model.declaredModalities?.output?.values)
            ? [{ providerId: provider.providerId, modelId: model.key.modelId, displayName: model.displayName,
              effortIds: effort ? model.effortLevels.map(level => level.effortId) : [],
              supportsFastMode: speed && model.supportsFastMode, supportsUltrafastMode: speed && model.supportsUltrafastMode }] : []));
        if (!models.length) continue;
        for (const target of settings.store.listTargets(backend.backendId)) {
          if (!target.descriptor.trusted || target.descriptor.remoteWorkspace || isTargetDeleted(target)
            || execution?.owner.partners?.isPartnerHomeTarget(target.descriptor.id)) continue;
          const entry = create(contract.CollaborationExecutionTargetSchema, { targetId: target.descriptor.id, displayName: target.descriptor.displayName,
            revision: { value: target.revision }, backendId: backend.backendId, backendGeneration: backend.instanceGeneration, models, permissionModes });
          bytes += toBinary(contract.CollaborationExecutionTargetSchema, entry).byteLength + 5;
          if (bytes > catalogBytes) throw new Error("The execution computer's Worker catalog exceeds the response limit.");
          targets.push(entry);
        }
      }
      const supportsWorkerDirectory = execution?.owner.host.supportsLocalWorkerWorkspace?.() === true;
      let directoryFingerprint: string | undefined;
      if (directory) {
        const check = () => {
          current.throwIfAborted(); desktop?.();
          if (settings.snapshot().revision !== before.revision) throw new Error("Remote execution permission changed.");
        };
        check();
        const project = directory.project;
        const target = project && targets.find(item => item.targetId === project.targetId && item.revision?.value === project.targetRevision?.value
          && item.backendId === project.backendId && item.backendGeneration === project.backendGeneration);
        if (supportsWorkerDirectory && project?.serverId === nodeId && target
          && target.models.some(model => model.providerId === project.providerId && model.modelId === project.modelId)) {
          try {
            const selection = pairedWorkerProject.parse({ serverId: nodeId, targetId: target.targetId, targetRevision: target.revision?.value.toString(),
              backendId: target.backendId, backendGeneration: Number(target.backendGeneration), providerId: project.providerId, modelId: project.modelId });
            directoryFingerprint = (await reviewPairedWorkerDirectory(settings.store, selection,
              pairedWorkerDirectory.parse(directory.workingDirectory), check)).fingerprint;
          } catch {
            // Return the ordinary catalog without a confirmation. This gives
            // every unavailable or unauthorized path the same public refusal.
          }
        }
        check();
      }
      const partners = (execution?.owner.partners?.listForExecution() ?? []).map(toProtoCollaborationPartner);
      const result = toBinary(contract.CollaborationExecutionCatalogSchema, create(contract.CollaborationExecutionCatalogSchema, {
        serverId: nodeId, targets, partners, supportsWorkerCommands: execution !== undefined,
        supportsWorkerDirectory, directoryFingerprint
      }));
      if (result.byteLength > catalogBytes) throw new Error("The execution computer's Worker catalog exceeds the response limit.");
      return result;
    },
    retire() { lifetime.abort(); return base.retire(); }
  };
}

export async function listCollaborationExecutionTargets(peers: DevicePeerOwner, actor: ConnectionRecord,
  request: contract.ListCollaborationExecutionTargetsRequest, signal: AbortSignal, assertLead: () => void) {
  assertLead(); signal.throwIfAborted();
  const requestBytes = request.directory && toBinary(contract.PreviewPairedWorkerDirectorySchema, request.directory, { writeUnknownFields: false });
  if (request.directory && (!request.device || !request.directory.project || !request.directory.workingDirectory
    || !requestBytes?.length || requestBytes.length > directoryBytes)) {
    throw new ConnectError("Choose the execution computer, project and Worker directory.", Code.InvalidArgument);
  }
  if (!request.device) return create(contract.ListCollaborationExecutionTargetsResponseSchema, {
    devices: peers.listForCapabilities(actor, required).map(toProtoPeer)
  });
  const authority = peers.capture(actor, fromProtoRouteIdentity(request.device), required);
  const current = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const response = await peers.dispatch(authority, { capability: "collaboration_workers", effectKind: "read_only", action: "invokeHostedAgent", signal: current,
    payload: create(contract.DevicePeerCommandSchema, { capability: contract.DevicePeerCapabilityKind.COLLABORATION_WORKERS,
      effect: contract.DevicePeerEffectKind.READ_ONLY, action: { case: "invokeHostedAgent", value: { method: contract.HostedAgentPeerMethod.WORKER_CATALOG, requestBytes } } }) });
  assertLead(); authority.assertCurrent(required); current.throwIfAborted();
  if (response.outcome !== "completed") throw new ConnectError("The selected execution computer could not confirm its Worker catalog.", Code.Unavailable);
  const payload = response.value as { case?: unknown; value?: unknown } | undefined;
  if (payload?.case !== "hostedAgent" || !isMessage(payload.value, contract.DevicePeerHostedAgentResultSchema)
    || payload.value.responseBytes.byteLength > catalogBytes) throw new ConnectError("Invalid Worker catalog response.", Code.DataLoss);
  const catalog = fromBinary(contract.CollaborationExecutionCatalogSchema, payload.value.responseBytes);
  if (request.directory && (!catalog.supportsWorkerCommands || !catalog.supportsWorkerDirectory
    || catalog.serverId !== request.directory.project?.serverId || !/^sha256:[a-f0-9]{64}$/u.test(catalog.directoryFingerprint ?? ""))) {
    throw new ConnectError("The execution computer did not confirm the selected Worker directory.", Code.FailedPrecondition);
  }
  const partnerIds = new Set(catalog.partners.map(partner => partner.id));
  if (!catalog.serverId || catalog.serverId.length > 256 || !catalog.targets.every(target => target.targetId && target.backendId
    && target.revision && target.revision.value > 0n && target.models.length && target.models.every(model => model.modelId && model.providerId))
    || partnerIds.size !== catalog.partners.length
    || !catalog.partners.every(partner => partner.id && partner.id.length <= 256 && partner.profileVersion > 0n && partner.displayName.trim().length > 0)) {
    throw new ConnectError("Invalid Worker catalog identities.", Code.DataLoss);
  }
  return create(contract.ListCollaborationExecutionTargetsResponseSchema, { catalog, supportsWorkerDirectory: catalog.supportsWorkerCommands && catalog.supportsWorkerDirectory });
}
