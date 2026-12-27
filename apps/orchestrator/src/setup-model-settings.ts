import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { SetupSubagentSettingsSchema, type ModelRouteRefList, type SetupSubagentSettings } from "@joko/contracts";
import type { BackendDescriptor } from "@joko/core";
import type { AuxiliaryTextRouting } from "./auxiliary-text-routing.js";
import type { SubagentModelSettings, SubagentModelSettingsSnapshot } from "./subagent-model-settings.js";

export function setupSubagentTargets(rows: readonly SubagentModelSettingsSnapshot[], backends: readonly BackendDescriptor[]) {
  const kinds = new Map(backends.map(backend => [backend.id, backend.adapterKind]));
  const claude = rows.filter(row => row.defaultModelSupported && kinds.get(row.backendId) === "claude-agent-sdk-stdio");
  const codex = rows.filter(row => row.smartRoutingSupported && kinds.get(row.backendId) === "codex");
  return { claude: claude.length === 1 ? claude[0] : undefined, codex: codex.length === 1 ? codex[0] : undefined };
}

export function setupSubagentOverrides({ claude, codex }: ReturnType<typeof setupSubagentTargets>) {
  return create(SetupSubagentSettingsSchema, {
    claudeBackendId: claude?.backendId, claudeModel: claude?.model,
    codexBackendId: codex?.backendId, codexSmartRoutingEnabled: codex?.smartRoutingCustomized ? codex.smartRoutingEnabled : undefined
  });
}

export function applySetupSubagentSettings(owner: SubagentModelSettings, backends: readonly BackendDescriptor[], group: SetupSubagentSettings) {
  const { claude, codex } = setupSubagentTargets(owner.snapshot(), backends);
  const hasModel = group.claudeModel !== undefined, hasSmartRouting = group.codexSmartRoutingEnabled !== undefined;
  if ((!hasModel && !hasSmartRouting) || hasModel !== Boolean(group.claudeBackendId) || hasSmartRouting !== Boolean(group.codexBackendId)) {
    throw new ConnectError("Choose a subagent preference and its destination Backend.", Code.InvalidArgument);
  }
  let appliedFields = 0, retainedFields = 0, smartRoutingBackendId: string | undefined;
  if (group.claudeModel) {
    if (!claude || group.claudeBackendId !== claude.backendId) throw new ConnectError("The destination subagent Backend changed.", Code.FailedPrecondition);
    if (claude.model || claude.taskModelGroupId) retainedFields++;
    else {
      if (!claude.available) throw new ConnectError("The destination subagent model is unavailable.", Code.FailedPrecondition);
      owner.replace(claude.backendId, { providerId: group.claudeModel.providerId, modelId: group.claudeModel.modelId }, claude.revision);
      appliedFields++;
    }
  }
  if (group.codexSmartRoutingEnabled !== undefined) {
    if (!codex || group.codexBackendId !== codex.backendId) throw new ConnectError("The destination smart routing Backend changed.", Code.FailedPrecondition);
    if (codex.smartRoutingCustomized) retainedFields++;
    else {
      if (group.codexSmartRoutingEnabled && !codex.smartRoutingAvailable) throw new ConnectError("Smart subagent routing is unavailable.", Code.FailedPrecondition);
      owner.replaceSmartRouting(codex.backendId, group.codexSmartRoutingEnabled, codex.revision);
      smartRoutingBackendId = codex.backendId;
      appliedFields++;
    }
  }
  return { appliedFields, retainedFields, ...(smartRoutingBackendId ? { smartRoutingBackendId } : {}) };
}

export function applySetupAuxiliaryModels(routing: AuxiliaryTextRouting, selection: ModelRouteRefList) {
  if (selection.values.length < 1 || selection.values.length > 3) throw new ConnectError("Choose one to three auxiliary models.", Code.InvalidArgument);
  const current = routing.configuredModels();
  if (!current.models) throw new ConnectError("The destination auxiliary model settings could not be read.", Code.FailedPrecondition);
  if (current.models.length) return { appliedFields: 0, retainedFields: 1 };
  const available = routing.snapshot().options.filter(option => option.available && !option.route.nativeAccount && !option.route.taskModelGroupId);
  for (const model of selection.values) {
    if (model.auxiliarySource || !available.some(({ route }) => route.backendId === model.backendId && route.providerId === model.providerId && route.modelId === model.modelId)) {
      throw new ConnectError("The auxiliary model route is unavailable on this node.", Code.FailedPrecondition);
    }
  }
  routing.replace(selection.values, current.revision);
  return { appliedFields: 1, retainedFields: 0 };
}
