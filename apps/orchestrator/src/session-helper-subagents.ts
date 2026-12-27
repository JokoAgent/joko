import { createHash } from "node:crypto";
import { containsRecognizedCredential, type BackendDescriptor } from "@joko/core";
import type { OperationalStore } from "@joko/store";
import { z } from "zod";
import { backendModelAccessSettingKey } from "./backend-model-access.js";
import { SessionHelperError } from "./session-helper-error.js";
import { helperModelLabel, usableModelKey, type HelperModelCatalog } from "./session-helper-models.js";
import type { SubagentModelSettings } from "./subagent-model-settings.js";

const model = z.string().trim().min(1).max(256).nullable();
export const subagentPatch = z.strictObject({
  claudeCode: model, claudeCodeProviderId: model, codexSmartSubagentRouting: z.boolean()
}).partial();
type SubagentPatch = z.infer<typeof subagentPatch>;

export interface HelperSubagents {
  owner: SubagentModelSettings;
  claudeCode?: BackendDescriptor;
  codex?: BackendDescriptor;
  providerGeneration: number;
  localModels: () => HelperModelCatalog | undefined;
  hold: (backendId: string) => void;
  refresh: (backendId: string) => Promise<void>;
}

const unavailable = () => new SessionHelperError("HOST_NOT_READY", "The requested subagent settings are unavailable.");
const changed = () => new SessionHelperError("PRECONDITION_FAILED", "Subagent settings changed. Read the section again.");

export function hasSubagentSettings(target?: HelperSubagents) {
  return !!(target?.claudeCode?.capabilities.get("subagents.default_model")?.supported
    || target?.codex?.capabilities.get("subagents.smart_routing")?.supported);
}

function activeRows(target: HelperSubagents) {
  const rows = target.owner.snapshot();
  return {
    claude: rows.find(row => row.backendId === target.claudeCode?.id && row.defaultModelSupported),
    codex: rows.find(row => row.backendId === target.codex?.id && row.smartRoutingSupported)
  };
}

function publicChoice(providerId: string, modelId: string) {
  return usableModelKey(providerId) && usableModelKey(modelId, true)
    && !containsRecognizedCredential(providerId) && !containsRecognizedCredential(modelId);
}

const groupPrefix = "route:";
const safeGroupId = (id: string) => usableModelKey(id) && !containsRecognizedCredential(id);

export function readSubagentPreferences(store: OperationalStore, target?: HelperSubagents) {
  if (!target || !hasSubagentSettings(target)) throw unavailable();
  const { claude, codex } = activeRows(target);
  if (!claude && !codex) throw unavailable();
  const defaults: SubagentPatch = {
    ...(claude && { claudeCode: null, claudeCodeProviderId: null }),
    ...(codex && { codexSmartSubagentRouting: false })
  };
  const overrides: SubagentPatch = {
    ...(claude?.model && publicChoice(claude.model.providerId, claude.model.modelId)
      && { claudeCode: claude.model.modelId, claudeCodeProviderId: claude.model.providerId }),
    ...(claude?.taskModelGroupId && safeGroupId(claude.taskModelGroupId)
      && { claudeCode: groupPrefix + claude.taskModelGroupId, claudeCodeProviderId: null }),
    ...(codex?.smartRoutingCustomized && { codexSmartSubagentRouting: codex.smartRoutingEnabled })
  };
  const origins = [target.claudeCode, target.codex].map(backend => backend && [
    backend.id, backend.instanceGeneration, backend.authenticationState, backend.health,
    String(store.findSetting("service", "orchestrator", "settings.backend." + backend.id)?.revision ?? 0n),
    String(store.findSetting("service", "orchestrator", backendModelAccessSettingKey(backend.id))?.revision ?? 0n)
  ]);
  const runtime = {
    ...(claude && { claudeCodeAvailable: claude.available }),
    ...(claude?.groups && { claudeCodeGroups: claude.groups.filter(group => safeGroupId(group.id)).map(group => ({
      claudeCode: groupPrefix + group.id,
      ...(!containsRecognizedCredential(group.name) && { name: helperModelLabel(group.name) })
    })) }),
    ...(codex && { codexSmartRoutingAvailable: codex.smartRoutingAvailable, codexSmartRoutingApplied: codex.smartRoutingApplied,
      codexRestartDeferred: codex.smartRoutingRestartPending })
  };
  const revision = createHash("sha256").update(JSON.stringify([origins, target.providerGeneration, runtime, defaults,
    String(claude?.groupRevision), claude?.groups,
    String(claude?.revision), String(codex?.revision), codex?.runtimeRevision])).digest("hex");
  return { defaults, overrides, value: { ...defaults, ...overrides }, runtime, revision };
}

export function planSubagentChange(store: OperationalStore, target: HelperSubagents | undefined, patch?: SubagentPatch) {
  if (!target) throw unavailable();
  const { owner, claudeCode } = target;
  const { claude, codex } = activeRows(target);
  const snapshot = readSubagentPreferences(store, target);
  if (patch && Object.keys(patch).some(key => !Object.hasOwn(snapshot.value, key))) throw unavailable();
  const next = patch ? { ...snapshot.value, ...patch } : snapshot.defaults;
  const changeModel = !!claude && (!patch || patch.claudeCode !== undefined || patch.claudeCodeProviderId !== undefined);
  const changeRouting = !!codex && (!patch || patch.codexSmartSubagentRouting !== undefined);
  if (changeRouting && next.codexSmartSubagentRouting && !codex?.smartRoutingAvailable) throw unavailable();
  let group: { taskModelGroupId: string; groupRevision: bigint } | undefined;
  if (changeModel && claudeCode) {
    if (!next.claudeCode) next.claudeCodeProviderId = null;
    else if (next.claudeCode.startsWith(groupPrefix)) {
      const taskModelGroupId = next.claudeCode.slice(groupPrefix.length);
      if (patch?.claudeCodeProviderId || claude?.groupRevision === undefined || !safeGroupId(taskModelGroupId)
        || !claude.groups?.some(row => row.id === taskModelGroupId)) {
        throw new SessionHelperError("INVALID_ARGS", "Choose an available local Claude Code group without a provider override.");
      }
      next.claudeCodeProviderId = null;
      group = { taskModelGroupId, groupRevision: claude.groupRevision };
    }
    else {
      // The provider identifies the choice. Claude still uses the parent's
      // credentials and falls back natively if the model is missing there.
      const selected = target.localModels()?.choices.flatMap(({ select }) => {
        if (!("model" in select) || select.agent_kind !== claudeCode.id || select.provider_device_id !== "local"
          || select.model !== next.claudeCode || (next.claudeCodeProviderId && next.claudeCodeProviderId !== select.provider_id)
          || !publicChoice(select.provider_id, select.model)) return [];
        const choice = { providerId: select.provider_id, modelId: select.model };
        return owner.canSelect(claudeCode, choice) ? [choice] : [];
      }) ?? [];
      if (selected.length !== 1) throw new SessionHelperError("INVALID_ARGS", "Choose one available local Claude Code model and provider from list_available_models.");
      next.claudeCodeProviderId = selected[0]!.providerId;
    }
  }
  return {
    next,
    commit() {
      if (claude && changeModel) owner.replace(claude.backendId, group ?? (next.claudeCode
        ? { providerId: next.claudeCodeProviderId!, modelId: next.claudeCode } : undefined), claude.revision);
      if (!codex || !changeRouting) return;
      if (patch) owner.replaceSmartRouting(codex.backendId, next.codexSmartSubagentRouting!, codex.revision);
      else owner.resetSmartRouting(codex.backendId, codex.revision);
      if (next.codexSmartSubagentRouting === codex.smartRoutingEnabled) return;
      const saved = activeRows(target).codex?.revision;
      return async (assertCurrent: () => void): Promise<"applied" | "partial" | "deferred"> => {
        assertCurrent();
        try {
          target.hold(codex.backendId);
          await target.refresh(codex.backendId);
        } catch { return "partial"; }
        assertCurrent();
        const current = activeRows(target).codex;
        if (!current || current.revision !== saved) throw changed();
        if (current.smartRoutingRestartPending) return "deferred";
        return current.smartRoutingApplied === next.codexSmartSubagentRouting ? "applied" : "partial";
      };
    }
  };
}
