import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { create } from "@bufbuild/protobuf";
import { BackendModelAccessUpdateSchema, SetupSubagentSettingsSchema, TaskModelGroupSchema, TaskModelGroupStrategy } from "@joko/contracts";
import type { BackendDescriptor } from "@joko/core";
import { OperationalStore, RevisionConflictError } from "@joko/store";
import { afterEach, describe, expect, it } from "vitest";

import { writeBackendModelAccess } from "./backend-model-access.js";
import { ProviderGroupDirectory } from "./provider-group-directory.js";
import { ProviderGroupQuotaReader } from "./provider-group-quota.js";
import { applySetupSubagentSettings } from "./setup-model-settings.js";
import { TaskModelGroups } from "./task-model-groups.js";
import {
  SUBAGENT_DEFAULT_MODEL_CAPABILITY,
  SUBAGENT_SMART_ROUTING_CAPABILITY,
  SubagentModelSettings,
  subagentModelSettingKey,
  type SubagentModelSelection
} from "./subagent-model-settings.js";

const stores: OperationalStore[] = [];
const directories: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("SubagentModelSettings", () => {
  it("uses only the first enabled local group member offered by the original Claude parent and preserves the group on import", () => {
    const store = new OperationalStore(":memory:");
    stores.push(store);
    const claude = backend({ adapterKind: "claude-agent-sdk-stdio" });
    store.upsertBackend(claude);
    const ownerGeneration = () => "one";
    const directory = new ProviderGroupDirectory({ ownerGeneration, running: () => 0,
      quotas: new ProviderGroupQuotaReader({ readLocal: async () => undefined, readRemote: async () => undefined }),
      sources: () => ["provider-a", "provider-b"].map(providerId => ({
        backendId: claude.id, nativeBackendId: claude.id, providerId, providerName: "Provider", key: providerId,
        models: claude.models.filter(model => model.providerId === providerId), displayName: "Local",
        agentKind: claude.adapterKind, kind: "local", nodeId: "home", available: true, remotelyEnabled: true, assertCurrent: () => {}
      })) });
    const groups = new TaskModelGroups({ store, directory, ownerGeneration, now: Date.now, ownerId: "home", modelEnabled: () => true });
    const slot = (providerId: string, modelId: string) => ({ source: { sourceKey: providerId, backendId: claude.id, providerId, modelId } });
    const groupId = "Local team";
    const saved = groups.save(0n, [create(TaskModelGroupSchema, { groupId, name: "Local team", strategy: TaskModelGroupStrategy.ORDERED,
      candidates: [slot("provider-b", "model-a"), slot("provider-a", "model-b"), slot("provider-a", "model-a")] })]);
    const owner = new SubagentModelSettings({ store, groups: accepts => groups.localTextGroups(accepts) });
    const choice = { taskModelGroupId: groupId, groupRevision: saved.revision };
    expect(() => owner.replace(claude.id, { ...choice, groupRevision: 0n }, 0n)).toThrow(RevisionConflictError);
    expect(() => owner.replace(claude.id, { ...choice, taskModelGroupId: "missing" }, 0n)).toThrow(/unavailable/u);
    owner.replace(claude.id, choice, 0n);
    expect(owner.resolve(claude.id, "provider-a")).toBe("model-b");
    expect(owner.resolve(claude.id, "provider-b")).toBe("model-a");
    expect(owner.resolve(claude.id, "unknown")).toBeUndefined();
    expect(applySetupSubagentSettings(owner, [claude], create(SetupSubagentSettingsSchema, {
      claudeBackendId: claude.id, claudeModel: selection()
    }))).toEqual({ appliedFields: 0, retainedFields: 1 });
    disable(store, "provider-a", "model-b");
    expect(owner.resolve(claude.id, "provider-a")).toBe("model-a");
    disable(store, "provider-a", "model-a");
    expect(owner.resolve(claude.id, "provider-a")).toBeUndefined();
    expect(owner.resolve(claude.id, "provider-b")).toBe("model-a");
    groups.save(saved.revision, []);
    expect(owner.snapshot()[0]).toMatchObject({ taskModelGroupId: groupId, available: false });
    expect(owner.resolve(claude.id, "provider-b")).toBeUndefined();
    owner.replace(claude.id, undefined, owner.snapshot()[0]!.revision);
    expect(owner.snapshot()[0]?.taskModelGroupId).toBeUndefined();
  });

  it("uses capability-owned rows and a native default without writing initial settings", () => {
    const { store, settings } = setup();
    store.upsertBackend(backend({ id: "backend-other", capabilities: new Map() }));
    expect(settings.snapshot()).toEqual([{
      backendId: "backend-a",
      defaultModelSupported: true,
      available: true,
      unavailableReason: "",
      smartRoutingSupported: false,
      smartRoutingEnabled: false,
      smartRoutingCustomized: false,
      smartRoutingAvailable: false,
      smartRoutingUnavailableReason: "",
      smartRoutingApplied: false,
      smartRoutingRestartPending: false,
      runtimeRevision: "",
      revision: 0n
    }]);
    expect(settings.resolve("backend-a", "provider-a")).toBeUndefined();
    expect(store.listSettings()).toEqual([]);
    expect(() => settings.replace("backend-other", selection(), 0n)).toThrow(RangeError);
    expect(() => settings.replace("missing", undefined, 0n)).toThrow(RangeError);
  });

  it("persists only the choice, rolls back with its operation, and keeps reset CAS after restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "joko-subagent-settings-"));
    directories.push(directory);
    const path = join(directory, "state.sqlite");
    const { store, settings } = setup(path);
    store.transaction(() => settings.replace("backend-a", selection(), 0n));
    const saved = settings.snapshot()[0]!;
    expect(store.getSetting("service", "orchestrator", subagentModelSettingKey("backend-a")).value)
      .toEqual({ format: 1, model: selection(), smartRoutingEnabled: false });
    expect(() => store.transaction(() => {
      settings.replace("backend-a", selection("model-b"), saved.revision);
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(settings.snapshot()[0]).toEqual(saved);
    store.transaction(() => settings.replace("backend-a", undefined, saved.revision));
    const reset = settings.snapshot()[0]!;
    expect(reset.model).toBeUndefined();
    expect(reset.revision).toBeGreaterThan(saved.revision);
    expect(store.getSetting("service", "orchestrator", subagentModelSettingKey("backend-a")).value)
      .toEqual({ format: 1, model: null, smartRoutingEnabled: false });
    store.close();
    const reopenedStore = new OperationalStore(path);
    stores.push(reopenedStore);
    const reopened = new SubagentModelSettings({ store: reopenedStore });
    expect(reopened.snapshot()[0]).toEqual(reset);
    expect(() => reopenedStore.transaction(() => reopened.replace("backend-a", selection(), 0n)))
      .toThrow(RevisionConflictError);
    expect(() => reopened.replace("backend-a", selection(), saved.revision)).toThrow(RevisionConflictError);
    reopenedStore.transaction(() => reopened.replace("backend-a", selection("model-b"), reset.revision));
    expect(reopened.resolve("backend-a", "provider-a")).toBe("model-b");
  });

  it("resolves each new runtime against the parent's current copy regardless of selection source", () => {
    const { store, settings } = setup();
    settings.replace("backend-a", selection(), 0n);
    expect(settings.resolve("backend-a", "provider-b")).toBe("model-a");
    const captured = settings.resolve("backend-a", "provider-b");
    disable(store, "provider-b", "model-a");
    expect(settings.resolve("backend-a", "provider-b")).toBeUndefined();
    expect(settings.resolve("backend-a", "provider-a")).toBe("model-a");
    expect(captured).toBe("model-a");
    disable(store, "provider-b", "model-a", true);
    disable(store, "provider-a");
    expect(settings.snapshot()[0]).toMatchObject({ model: selection(), available: false });
    expect(settings.resolve("backend-a", "provider-b")).toBe("model-a");
    expect(settings.resolve("backend-a", "provider-a")).toBeUndefined();
    expect(settings.resolve("backend-a", "unrelated-provider")).toBeUndefined();
    store.upsertBackend(backend({ models: backend().models.filter((model) => model.providerId === "provider-b") }));
    expect(settings.resolve("backend-a", "provider-b")).toBe("model-a");
    expect(settings.snapshot()[0]?.unavailableReason).toContain("native subagent default");
  });

  it.each([
    ["capability withdrawn", { capabilities: new Map() }],
    ["runtime unavailable", { health: "unavailable" }],
    ["runtime uninstalled", { installationState: "not_installed" }],
    ["backend signed out", { authenticationState: "signed_out" }],
    ["provider expired", { providers: backend().providers!.map((provider) => ({ ...provider, authenticationState: "expired" as const })) }],
    ["provider missing", { providers: [] }],
    ["models missing", { models: [] }],
    ["ambiguous model", { models: [...backend().models, backend().models[0]!] }]
  ] satisfies readonly (readonly [string, Partial<BackendDescriptor>])[])(
    "keeps saved identities visible and rejects dispatch and new selection when %s", (_name, patch) => {
      const { store, settings } = setup();
      settings.replace("backend-a", selection(), 0n);
      const revision = settings.snapshot()[0]!.revision;
      store.upsertBackend(backend(patch));
      expect(settings.snapshot()[0]).toMatchObject({ backendId: "backend-a", model: selection(), available: false, revision });
      expect(settings.snapshot()[0]?.unavailableReason).not.toBe("");
      expect(settings.resolve("backend-a", "provider-a")).toBeUndefined();
      expect(() => settings.replace("backend-a", selection(), revision)).toThrow(RangeError);
      settings.replace("backend-a", undefined, revision);
      expect(settings.snapshot()[0]?.model).toBeUndefined();
    }
  );

  it("checks current routing and backend enablement during save and resolve", () => {
    const { store, settings } = setup();
    disable(store, "provider-a", "model-a");
    expect(() => settings.replace("backend-a", selection(), 0n)).toThrow("disabled");
    settings.replace("backend-a", selection("model-b"), 0n);
    store.setSetting("service", "orchestrator", "settings.backend.backend-a", { enabled: false });
    const saved = settings.snapshot()[0]!;
    expect(saved).toMatchObject({ available: false, model: selection("model-b") });
    expect(settings.resolve("backend-a", "provider-a")).toBeUndefined();
    expect(() => settings.replace("backend-a", selection("model-b"), saved.revision)).toThrow("disabled");
    settings.replace("backend-a", undefined, saved.revision);
  });

  it("clears an explicit false smart-routing override without erasing a model or resetting its revision", () => {
    const { store, settings } = setup();
    store.upsertBackend(backend({ capabilities: new Map([
      [SUBAGENT_DEFAULT_MODEL_CAPABILITY, { key: SUBAGENT_DEFAULT_MODEL_CAPABILITY, supported: true }],
      [SUBAGENT_SMART_ROUTING_CAPABILITY, { key: SUBAGENT_SMART_ROUTING_CAPABILITY, supported: true }]
    ]) }));
    settings.replace("backend-a", selection(), 0n);
    settings.replaceSmartRouting("backend-a", false, settings.snapshot()[0]!.revision);
    const before = settings.snapshot()[0]!;
    expect(before).toMatchObject({ model: selection(), smartRoutingEnabled: false, smartRoutingCustomized: true });
    settings.resetSmartRouting("backend-a", before.revision);
    expect(settings.snapshot()[0]).toMatchObject({ model: selection(), smartRoutingEnabled: false, smartRoutingCustomized: false });
    expect(() => settings.resetSmartRouting("backend-a", before.revision)).toThrow(RevisionConflictError);
  });

  it("persists smart routing independently and projects exact runtime-generation state", () => {
    const store = new OperationalStore(":memory:");
    stores.push(store);
    store.upsertBackend(backend({ capabilities: new Map([
      [SUBAGENT_DEFAULT_MODEL_CAPABILITY, { key: SUBAGENT_DEFAULT_MODEL_CAPABILITY, supported: true }],
      [SUBAGENT_SMART_ROUTING_CAPABILITY, { key: SUBAGENT_SMART_ROUTING_CAPABILITY, supported: true }]
    ]) }));
    let runtime = {
      applied: false,
      restartPending: false,
      unavailableReason: "",
      runtimeRevision: "catalog-a",
      instanceGeneration: 3
    };
    const settings = new SubagentModelSettings({ store, smartRoutingState: () => runtime });
    settings.replace("backend-a", selection(), 0n);
    const modelRevision = settings.snapshot()[0]!.revision;
    store.upsertBackend(backend({
      authenticationState: "signed_out",
      capabilities: new Map([
        [SUBAGENT_DEFAULT_MODEL_CAPABILITY, { key: SUBAGENT_DEFAULT_MODEL_CAPABILITY, supported: true }],
        [SUBAGENT_SMART_ROUTING_CAPABILITY, { key: SUBAGENT_SMART_ROUTING_CAPABILITY, supported: true }]
      ])
    }));
    settings.replaceSmartRouting("backend-a", true, modelRevision);
    expect(settings.snapshot()[0]).toMatchObject({ available: false, smartRoutingAvailable: true });
    store.upsertBackend(backend({ capabilities: new Map([
      [SUBAGENT_DEFAULT_MODEL_CAPABILITY, { key: SUBAGENT_DEFAULT_MODEL_CAPABILITY, supported: true }],
      [SUBAGENT_SMART_ROUTING_CAPABILITY, { key: SUBAGENT_SMART_ROUTING_CAPABILITY, supported: true }]
    ]) }));
    expect(store.getSetting("service", "orchestrator", subagentModelSettingKey("backend-a")).value).toEqual({
      format: 1,
      model: selection(),
      smartRoutingEnabled: true
    });
    const saved = settings.snapshot()[0]!;
    expect(saved).toMatchObject({
      smartRoutingSupported: true,
      smartRoutingEnabled: true,
      smartRoutingAvailable: true,
      smartRoutingApplied: false,
      smartRoutingRestartPending: false,
      runtimeGeneration: 3,
      runtimeRevision: "catalog-a"
    });
    expect(() => settings.replaceSmartRouting("backend-a", false, modelRevision)).toThrow(RevisionConflictError);
    runtime = {
      applied: true,
      restartPending: true,
      unavailableReason: "catalog changed",
      runtimeRevision: "catalog-b",
      instanceGeneration: 4
    };
    expect(settings.snapshot()[0]).toMatchObject({
      smartRoutingAvailable: false,
      smartRoutingUnavailableReason: "catalog changed",
      smartRoutingApplied: true,
      smartRoutingRestartPending: true,
      runtimeGeneration: 4,
      runtimeRevision: "catalog-b"
    });
    store.upsertBackend(backend({ capabilities: new Map([
      [SUBAGENT_DEFAULT_MODEL_CAPABILITY, { key: SUBAGENT_DEFAULT_MODEL_CAPABILITY, supported: true }]
    ]) }));
    expect(settings.snapshot()[0]).toMatchObject({
      smartRoutingSupported: false,
      smartRoutingEnabled: true,
      smartRoutingAvailable: false,
      smartRoutingUnavailableReason: "Backend does not support smart subagent routing."
    });
    settings.replaceSmartRouting("backend-a", false, saved.revision);
    expect(settings.smartRoutingEnabled("backend-a")).toBe(false);
    expect(settings.resolve("backend-a", "provider-a")).toBe("model-a");
  });

  it("rejects malformed choices and does not expose or route partial malformed stored values", () => {
    const { store, settings } = setup();
    for (const model of [null, {}, { ...selection(), extra: true }, selection(" leading-space"), { ...selection(), providerId: "" }]) {
      expect(() => settings.replace("backend-a", model as SubagentModelSelection, 0n)).toThrow(RangeError);
    }
    expect(() => settings.replace(" backend-a", selection(), 0n)).toThrow(RangeError);
    for (const invalid of [
      { format: 1, model: { ...selection(), privateValue: "private-secret" }, smartRoutingEnabled: false },
      { format: 1, model: selection(), smartRoutingEnabled: false, privateValue: "private-secret" },
      { format: 1, model: selection(), smartRoutingEnabled: false, taskModelGroupId: "group" },
      { format: 1, model: null, smartRoutingEnabled: false, taskModelGroupId: "   " },
      { format: 1, model: { providerId: "provider-a" }, smartRoutingEnabled: false },
      { format: 1, model: selection() },
      { format: 1 }
    ]) {
      store.setSetting("service", "orchestrator", subagentModelSettingKey("backend-a"), invalid);
      const snapshot = settings.snapshot()[0]!;
      expect(snapshot).toMatchObject({ available: false });
      expect(snapshot.model).toBeUndefined();
      expect(snapshot.unavailableReason).toContain("settings are invalid");
      expect(settings.resolve("backend-a", "provider-a")).toBeUndefined();
      expect(JSON.stringify(snapshot, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value))
        .not.toContain("private-secret");
      expect(() => settings.replaceSmartRouting("backend-a", true, snapshot.revision))
        .toThrow("Subagent model settings are invalid.");
      expect(store.getSetting("service", "orchestrator", subagentModelSettingKey("backend-a")).value)
        .toEqual(invalid);
      settings.replace("backend-a", undefined, snapshot.revision);
      expect(settings.snapshot()[0]).toMatchObject({ available: true });
    }
  });

  it("retains a saved unavailable backend row until it can be explicitly reset", () => {
    const { store, settings } = setup();
    const record = store.setSetting("service", "orchestrator", subagentModelSettingKey("backend-absent"), {
      format: 1, model: selection(), smartRoutingEnabled: false
    });
    expect(settings.snapshot().find((row) => row.backendId === "backend-absent"))
      .toMatchObject({ model: selection(), available: false, revision: record.revision });
    expect(settings.resolve("backend-absent", "provider-a")).toBeUndefined();
    settings.replace("backend-absent", undefined, record.revision);
    expect(settings.snapshot().find((row) => row.backendId === "backend-absent"))
      .toMatchObject({ available: false });
  });
});

function setup(path = ":memory:") {
  const store = new OperationalStore(path);
  stores.push(store);
  store.upsertBackend(backend());
  return { store, settings: new SubagentModelSettings({ store }) };
}

function selection(modelId = "model-a"): SubagentModelSelection {
  return { providerId: "provider-a", modelId };
}

function backend(patch: Partial<BackendDescriptor> = {}): BackendDescriptor {
  return {
    id: "backend-a", adapterKind: "fixture", instanceGeneration: 1, displayName: "Backend A", version: "test",
    health: "healthy", installationState: "installed", authenticationState: "authenticated",
    capabilities: new Map([[SUBAGENT_DEFAULT_MODEL_CAPABILITY, { key: SUBAGENT_DEFAULT_MODEL_CAPABILITY, supported: true }]]),
    providers: ["provider-a", "provider-b"].map((providerId) => ({
      providerId, displayName: providerId, api: "anthropic-messages", authenticationState: "authenticated",
      loginMethods: [], supportsLogin: false, supportsLogout: false, supportsRefresh: false, supportsModelRefresh: false
    })),
    models: ["provider-a", "provider-b"].flatMap((providerId) => ["model-a", "model-b"].map((modelId) => ({
      providerId, modelId, displayName: modelId, api: "anthropic-messages", contextWindow: 8192,
      maxOutputTokens: 1024, supportsImages: false, thinkingLevels: [], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    }))),
    tools: [], diagnostics: [], ...patch
  };
}

function disable(store: OperationalStore, providerId: string, modelId?: string, enabled = false): void {
  writeBackendModelAccess(store, "backend-a", create(BackendModelAccessUpdateSchema, {
    providerId, ...(modelId === undefined ? {} : { modelId }), enabled
  }));
}
