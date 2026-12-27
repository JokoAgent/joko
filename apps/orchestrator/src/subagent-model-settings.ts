import type { BackendDescriptor } from "@joko/core";
import { RevisionConflictError, type OperationalStore } from "@joko/store";

import { modelRoutingEnabled } from "./backend-model-access.js";
import type { TaskModelGroups } from "./task-model-groups.js";

export const SUBAGENT_DEFAULT_MODEL_CAPABILITY = "subagents.default_model";
export const SUBAGENT_SMART_ROUTING_CAPABILITY = "subagents.smart_routing";
const SETTING_PREFIX = "settings.subagent_model.";
const NATIVE_DEFAULT_FALLBACK = "New runtimes use the native subagent default when their parent route cannot use the selected model.";

export interface SubagentModelSelection {
  readonly providerId: string;
  readonly modelId: string;
}

export interface SubagentModelSettingsSnapshot {
  readonly backendId: string;
  readonly model?: SubagentModelSelection;
  readonly taskModelGroupId?: string;
  readonly groupRevision?: bigint;
  readonly groups?: readonly { readonly id: string; readonly name: string; readonly models: readonly SubagentModelSelection[] }[];
  readonly defaultModelSupported: boolean;
  readonly available: boolean;
  readonly unavailableReason: string;
  readonly smartRoutingSupported: boolean;
  readonly smartRoutingEnabled: boolean;
  readonly smartRoutingCustomized: boolean;
  readonly smartRoutingAvailable: boolean;
  readonly smartRoutingUnavailableReason: string;
  readonly smartRoutingApplied: boolean;
  readonly smartRoutingRestartPending: boolean;
  readonly runtimeGeneration?: number;
  readonly runtimeRevision: string;
  readonly revision: bigint;
}

export interface SubagentSmartRoutingRuntimeState {
  readonly applied: boolean;
  readonly restartPending: boolean;
  readonly unavailableReason: string;
  readonly runtimeRevision: string;
  readonly instanceGeneration?: number;
}

interface StoredSubagentModelSettings {
  readonly format: 1;
  readonly model: SubagentModelSelection | null;
  readonly taskModelGroupId?: string;
  readonly smartRoutingEnabled: boolean;
  readonly smartRoutingCustomized?: true;
}

type GroupReader = (accepts: Parameters<TaskModelGroups["localTextGroups"]>[0]) => ReturnType<TaskModelGroups["localTextGroups"]> | undefined;

export function subagentModelSettingKey(backendId: string): string {
  return `${SETTING_PREFIX}${requiredId(backendId, 128)}`;
}

/** Owns model choices only; the Adapter keeps ownership of the parent's credentials. */
export class SubagentModelSettings {
  readonly #store: OperationalStore;
  readonly #groups: GroupReader | undefined;
  readonly #smartRoutingState: ((backendId: string) => SubagentSmartRoutingRuntimeState | undefined) | undefined;

  constructor(options: {
    readonly store: OperationalStore;
    readonly groups?: GroupReader;
    readonly smartRoutingState?: (backendId: string) => SubagentSmartRoutingRuntimeState | undefined;
  }) {
    this.#store = options.store;
    this.#groups = options.groups;
    this.#smartRoutingState = options.smartRoutingState;
  }

  #localGroups(backend: BackendDescriptor | undefined) {
    if (!backend || backend.adapterKind !== "claude-agent-sdk-stdio" || !this.#groups) return undefined;
    const catalog = this.#groups(route => route.backendId === backend.id && this.canSelect(backend, {
      providerId: route.providerId, modelId: route.modelId
    }));
    return catalog && { groupRevision: catalog.revision, groups: catalog.groups.flatMap(group => {
      const members = group.models.filter(route => route.backendId === backend.id).map(({ providerId, modelId }) => ({ providerId, modelId }));
      return members.length ? [{ id: group.groupId, name: group.name, models: members }] : [];
    }) };
  }

  snapshot(): readonly SubagentModelSettingsSnapshot[] {
    const backends = new Map(this.#store.listBackends().map(({ descriptor }) => [descriptor.id, descriptor]));
    const ids = new Set([...backends.values()]
      .filter((backend) => backend.capabilities.get(SUBAGENT_DEFAULT_MODEL_CAPABILITY)?.supported === true
        || backend.capabilities.get(SUBAGENT_SMART_ROUTING_CAPABILITY)?.supported === true)
      .map((backend) => backend.id));
    for (const setting of this.#store.listSettings("service", "orchestrator")) {
      if (setting.key.startsWith(SETTING_PREFIX)) ids.add(requiredId(setting.key.slice(SETTING_PREFIX.length), 128));
    }
    return [...ids].sort((left, right) => left.localeCompare(right, "en")).map((backendId) => {
      const stored = this.#store.findSetting<unknown>("service", "orchestrator", subagentModelSettingKey(backendId));
      const decoded: StoredSubagentModelSettings | undefined = stored === undefined
        ? { format: 1 as const, model: null, smartRoutingEnabled: false }
        : readStored(stored.value);
      const model = decoded?.model ?? undefined;
      const taskModelGroupId = decoded?.taskModelGroupId;
      const backend = backends.get(backendId);
      const defaultModelSupported = backend?.capabilities.get(SUBAGENT_DEFAULT_MODEL_CAPABILITY)?.supported === true;
      const groups = defaultModelSupported ? this.#localGroups(backend) : undefined;
      const smartRoutingSupported = backend?.capabilities.get(SUBAGENT_SMART_ROUTING_CAPABILITY)?.supported === true;
      const defaultReason = decoded === undefined ? "Subagent model settings are invalid."
        : !defaultModelSupported ? "Backend does not support a subagent default model."
        : this.#backendUnavailableReason(backendId, backend, SUBAGENT_DEFAULT_MODEL_CAPABILITY)
          || (taskModelGroupId && !groups?.groups.some(group => group.id === taskModelGroupId)
            ? "Model group has no available local Claude Code models."
            : model === undefined ? "" : this.#modelUnavailableReason(backend!, model));
      const runtime = this.#smartRoutingState?.(backendId);
      const smartReason = decoded === undefined ? "Subagent model settings are invalid."
        : !smartRoutingSupported ? "Backend does not support smart subagent routing."
        : this.#backendUnavailableReason(backendId, backend, SUBAGENT_SMART_ROUTING_CAPABILITY)
          || runtime?.unavailableReason
          || "";
      const defaultRecoveryVisible = defaultModelSupported || model !== undefined || taskModelGroupId !== undefined || decoded === undefined;
      const smartRecoveryVisible = smartRoutingSupported || decoded?.smartRoutingEnabled === true || decoded === undefined;
      return {
        backendId,
        ...(model === undefined ? {} : { model }),
        ...(taskModelGroupId && { taskModelGroupId }),
        ...groups,
        defaultModelSupported,
        available: defaultModelSupported && defaultReason === "",
        unavailableReason: defaultRecoveryVisible && defaultReason !== ""
          ? `${defaultReason} ${NATIVE_DEFAULT_FALLBACK}`
          : "",
        smartRoutingSupported,
        smartRoutingEnabled: decoded?.smartRoutingEnabled === true,
        smartRoutingCustomized: decoded?.smartRoutingCustomized === true || decoded?.smartRoutingEnabled === true,
        smartRoutingAvailable: smartRoutingSupported && smartReason === "",
        smartRoutingUnavailableReason: smartRecoveryVisible ? smartReason : "",
        smartRoutingApplied: runtime?.applied === true,
        smartRoutingRestartPending: runtime?.restartPending === true,
        ...(runtime?.instanceGeneration === undefined ? {} : { runtimeGeneration: runtime.instanceGeneration }),
        runtimeRevision: runtime?.runtimeRevision ?? "",
        revision: stored?.revision ?? 0n
      };
    });
  }

  /** Run synchronously inside the authenticated operation's Store transaction. */
  replace(backendId: string, model: SubagentModelSelection | { taskModelGroupId: string; groupRevision: bigint } | undefined, expectedRevision: bigint): void {
    const key = subagentModelSettingKey(backendId);
    const stored = this.#store.findSetting<unknown>("service", "orchestrator", key);
    const revision = stored?.revision ?? 0n;
    if (expectedRevision !== revision) {
      throw new RevisionConflictError("Subagent model settings", key, expectedRevision, revision);
    }
    const group = model && typeof model === "object" && "taskModelGroupId" in model ? model : undefined;
    if (group && (!validGroupId(group.taskModelGroupId) || typeof group.groupRevision !== "bigint" || Object.keys(group).length !== 2)) {
      throw new RangeError("Subagent group choice is invalid.");
    }
    const nextModel = model === undefined || group ? null : readSelection(model);
    if (nextModel === undefined) throw new RangeError("Subagent model choice is invalid.");
    const backend = this.#store.listBackends().find(({ descriptor }) => descriptor.id === backendId)?.descriptor;
    if (group) {
      const catalog = this.#localGroups(backend);
      if (!catalog?.groups.some(item => item.id === group.taskModelGroupId)) throw new RangeError("The local Claude group is unavailable.");
      if (catalog.groupRevision !== group.groupRevision) {
        throw new RevisionConflictError("Subagent model group", group.taskModelGroupId, group.groupRevision, catalog.groupRevision);
      }
    } else if (nextModel !== null) {
      const reason = this.#backendUnavailableReason(backendId, backend, SUBAGENT_DEFAULT_MODEL_CAPABILITY)
        || this.#modelUnavailableReason(backend!, nextModel);
      if (reason !== "") throw new RangeError(reason);
    } else if (stored === undefined && backend?.capabilities.get(SUBAGENT_DEFAULT_MODEL_CAPABILITY)?.supported !== true) {
      throw new RangeError("Backend does not support a subagent default model.");
    }
    const current = stored === undefined ? undefined : readStored(stored.value);
    // A durable null retains the revision after reset and prevents revision-zero ABA.
    this.#store.setSetting("service", "orchestrator", key, {
      format: 1,
      model: nextModel,
      ...(group && { taskModelGroupId: group.taskModelGroupId }),
      smartRoutingEnabled: current?.smartRoutingEnabled ?? false,
      ...(current?.smartRoutingCustomized && !current.smartRoutingEnabled ? { smartRoutingCustomized: true } : {})
    } satisfies StoredSubagentModelSettings);
  }

  /** Run synchronously inside the authenticated operation's Store transaction. */
  replaceSmartRouting(backendId: string, enabled: boolean, expectedRevision: bigint): void {
    this.#saveSmartRouting(backendId, enabled, expectedRevision, true);
  }

  /** Clear just the override while preserving the durable review revision. */
  resetSmartRouting(backendId: string, expectedRevision: bigint): void {
    this.#saveSmartRouting(backendId, false, expectedRevision, false);
  }

  #saveSmartRouting(backendId: string, enabled: boolean, expectedRevision: bigint, customized: boolean): void {
    const key = subagentModelSettingKey(backendId);
    const stored = this.#store.findSetting<unknown>("service", "orchestrator", key);
    const revision = stored?.revision ?? 0n;
    if (expectedRevision !== revision) {
      throw new RevisionConflictError("Subagent model settings", key, expectedRevision, revision);
    }
    if (typeof enabled !== "boolean") throw new RangeError("Smart subagent routing setting is invalid.");
    const backend = this.#store.listBackends().find(({ descriptor }) => descriptor.id === backendId)?.descriptor;
    const current = stored === undefined ? undefined : readStored(stored.value);
    if (stored !== undefined && current === undefined) {
      throw new RangeError("Subagent model settings are invalid.");
    }
    if (enabled) {
      const reason = this.#backendUnavailableReason(backendId, backend, SUBAGENT_SMART_ROUTING_CAPABILITY);
      if (reason !== "") throw new RangeError(reason);
    } else if (stored === undefined && backend?.capabilities.get(SUBAGENT_SMART_ROUTING_CAPABILITY)?.supported !== true) {
      throw new RangeError("Backend does not support smart subagent routing.");
    }
    this.#store.setSetting("service", "orchestrator", key, {
      format: 1,
      model: current?.model ?? null,
      ...(current?.taskModelGroupId && { taskModelGroupId: current.taskModelGroupId }),
      smartRoutingEnabled: enabled,
      ...(customized && !enabled ? { smartRoutingCustomized: true } : {})
    } satisfies StoredSubagentModelSettings);
  }

  /** Durable desired state only; runtime applicability is resolved by the Adapter generation. */
  smartRoutingEnabled(backendId: string): boolean {
    const stored = this.#store.findSetting<unknown>("service", "orchestrator", subagentModelSettingKey(backendId));
    return stored !== undefined && readStored(stored.value)?.smartRoutingEnabled === true;
  }

  canSelect(backend: BackendDescriptor, model: SubagentModelSelection): boolean {
    return !!readSelection(model)
      && !this.#backendUnavailableReason(backend.id, backend, SUBAGENT_DEFAULT_MODEL_CAPABILITY)
      && !this.#modelUnavailableReason(backend, model);
  }

  /** Capture once when creating a Query; undefined delegates to the native default. */
  resolve(backendId: string, parentProviderId: string): string | undefined {
    const stored = this.#store.findSetting<unknown>("service", "orchestrator", subagentModelSettingKey(backendId));
    const saved = stored === undefined ? undefined : readStored(stored.value);
    if (!saved || !validId(parentProviderId, 128)) return undefined;
    const backend = this.#store.listBackends().find(({ descriptor }) => descriptor.id === backendId)?.descriptor;
    if (this.#backendUnavailableReason(backendId, backend, SUBAGENT_DEFAULT_MODEL_CAPABILITY) !== "") return undefined;
    if (saved.taskModelGroupId) {
      // Never resolve a different group's provider or activate another account.
      const group = this.#localGroups(backend)?.groups.find(item => item.id === saved.taskModelGroupId);
      return group?.models.find(member => member.providerId === parentProviderId && this.canSelect(backend!, member))?.modelId;
    }
    const model = saved.model;
    if (!model) return undefined;
    // The saved Provider identifies the selection source, never the dispatch credential route.
    const parentCopy = { providerId: parentProviderId, modelId: model.modelId };
    return this.#modelUnavailableReason(backend!, parentCopy) === "" ? model.modelId : undefined;
  }

  #backendUnavailableReason(backendId: string, backend: BackendDescriptor | undefined, capability: string): string {
    if (backend === undefined) return "Backend is no longer available.";
    if (backend.capabilities.get(capability)?.supported !== true) return capability === SUBAGENT_SMART_ROUTING_CAPABILITY
      ? "Backend does not support smart subagent routing."
      : "Backend does not support a subagent default model.";
    if (this.#store.findSetting<{ readonly enabled?: boolean }>(
      "service", "orchestrator", `settings.backend.${backendId}`
    )?.value.enabled === false) return "Backend is disabled.";
    if (backend.health === "unavailable"
      || (backend.installationState !== "installed" && backend.installationState !== "update_available")) {
      return "Backend runtime is unavailable.";
    }
    if (capability !== SUBAGENT_SMART_ROUTING_CAPABILITY
      && backend.authenticationState !== "authenticated" && backend.authenticationState !== "not_required") {
      return "Backend authentication is unavailable.";
    }
    return "";
  }

  #modelUnavailableReason(backend: BackendDescriptor, model: SubagentModelSelection): string {
    const candidates = backend.models.filter((candidate) => candidate.providerId === model.providerId && candidate.modelId === model.modelId);
    if (candidates.length !== 1) return "Model is no longer uniquely available in the Backend catalog.";
    const providers = backend.providers?.filter((provider) => provider.providerId === model.providerId);
    if (providers !== undefined && providers.length !== 1) return "Model Provider is no longer uniquely available.";
    const authenticationState = providers?.[0]?.authenticationState ?? backend.authenticationState;
    if (authenticationState !== "authenticated" && authenticationState !== "not_required") {
      return "Model Provider authentication is unavailable.";
    }
    if (!modelRoutingEnabled(this.#store, backend.id, model.providerId, model.modelId)) return "Model route is disabled.";
    return "";
  }
}

function readStored(value: unknown): StoredSubagentModelSettings | undefined {
  if (!isRecord(value) || Object.keys(value).some(key => !["format", "model", "taskModelGroupId", "smartRoutingEnabled", "smartRoutingCustomized"].includes(key))
    || value["format"] !== 1 || (value["smartRoutingCustomized"] !== undefined && value["smartRoutingCustomized"] !== true)
    || !("model" in value) || typeof value["smartRoutingEnabled"] !== "boolean") return undefined;
  const model = value["model"] === null ? null : readSelection(value["model"]);
  const taskModelGroupId = value["taskModelGroupId"];
  if (taskModelGroupId !== undefined && (model !== null || !validGroupId(taskModelGroupId))) return undefined;
  return model === undefined ? undefined : { format: 1, model, smartRoutingEnabled: value["smartRoutingEnabled"],
    ...(taskModelGroupId && { taskModelGroupId }),
    ...(value["smartRoutingCustomized"] === true || value["smartRoutingEnabled"] ? { smartRoutingCustomized: true } : {}) };
}

function validGroupId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 96 && value === value.trim()
    && !/[\p{Cc}\u2028\u2029]/u.test(value) && !["__proto__", "constructor", "prototype"].includes(value);
}

function readSelection(value: unknown): SubagentModelSelection | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 2
    || !validId(value["providerId"], 128) || !validId(value["modelId"], 256)) return undefined;
  return { providerId: value["providerId"], modelId: value["modelId"] };
}

function requiredId(value: unknown, maximum: number): string {
  if (!validId(value, maximum)) throw new RangeError("Subagent model identity is invalid.");
  return value;
}

function validId(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum && !/[\s\u0000-\u001f\u007f]/u.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
