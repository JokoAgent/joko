import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { create } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import { OperationMutationSchema, OperationState } from "@joko/contracts";
import { SubagentModelSettings } from "@joko/orchestrator";
import { PI_LIKE_PROFILE } from "@joko/testkit";
import { afterEach, expect, it } from "vitest";

import { InstrumentedFakeAdapter, OrchestratorE2eFixture, type E2eClients, type FixtureOptions } from "./fixture.js";
import { submit } from "./operations.js";

let fixture: OrchestratorE2eFixture | undefined;
let rootDirectory: string | undefined;
afterEach(async () => {
  try { await fixture?.close(); }
  finally {
    fixture = undefined;
    if (rootDirectory !== undefined) await rm(rootDirectory, { recursive: true, force: true, maxRetries: 3 });
    rootDirectory = undefined;
  }
});

class SubagentSettingsAdapter extends InstrumentedFakeAdapter {
  override async describe() {
    const descriptor = await super.describe();
    return {
      ...descriptor,
      providers: [{
        providerId: "test", displayName: "Test Provider", api: "anthropic-messages", authenticationState: "not_required" as const,
        loginMethods: [], supportsLogin: false, supportsLogout: false, supportsRefresh: false, supportsModelRefresh: false
      }]
    };
  }
}

it("persists subagent defaults through authenticated clients, CAS, replay, reset and service restart", async () => {
  const profile = {
    ...PI_LIKE_PROFILE,
    capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "subagents.default_model", supported: true }]
  };
  const options: FixtureOptions = {
    profiles: [profile], createAdapter: (value) => new SubagentSettingsAdapter(value),
    createAuxiliaryServices: async (store) => ({ subagentModels: new SubagentModelSettings({ store }) })
  };
  fixture = await OrchestratorE2eFixture.start(options);
  rootDirectory = fixture.rootDirectory;
  const first = await fixture.pair("First subagent settings window");
  const second = await fixture.pair("Second subagent settings window");
  const read = async (clients: E2eClients) => (await clients.settings.getSettings({})).settings!.subagentModels
    .find((setting) => setting.backendId === profile.id)!;
  const mutation = (model: { providerId: string; modelId: string } | undefined, revision: bigint) => create(OperationMutationSchema, {
    payload: {
      case: "updateSubagentModelSettings",
      value: {
        backendId: profile.id,
        ...(model === undefined ? { clearDefaultModel: true } : { model }),
        expectedRevision: { value: revision }
      }
    }
  });
  expect(await read(first.clients)).toMatchObject({ available: true, revision: { value: 0n } });
  const model = { providerId: "test", modelId: "text" };
  const operationId = randomUUID();
  const saved = await submit(first.clients.operation, first.connectionId, mutation(model, 0n), operationId);
  expect(saved.state).toBe(OperationState.SUCCEEDED);
  const current = await read(second.clients);
  expect(current.model).toMatchObject(model);
  const revision = current.revision!.value;
  await expect(submit(second.clients.operation, second.connectionId, mutation(undefined, 0n)))
    .rejects.toMatchObject({ code: Code.Aborted });
  await submit(first.clients.operation, first.connectionId, mutation(model, 0n), operationId);
  expect((await read(first.clients)).revision!.value).toBe(revision);

  await fixture.close({ removeRoot: false });
  fixture = await OrchestratorE2eFixture.start({ ...options, rootDirectory });
  const firstReconnected = fixture.clients(first.authKey);
  const secondReconnected = fixture.clients(second.authKey);
  expect(await read(secondReconnected)).toMatchObject({ available: true, model, revision: { value: revision } });
  await submit(firstReconnected.operation, first.connectionId, mutation(model, 0n), operationId);
  expect((await read(secondReconnected)).revision!.value).toBe(revision);

  await submit(secondReconnected.operation, second.connectionId, mutation(undefined, revision));
  const reset = await read(firstReconnected);
  expect(reset.model).toBeUndefined();
  expect(reset.revision!.value).toBeGreaterThan(revision);
  await expect(submit(firstReconnected.operation, first.connectionId, mutation(model, revision)))
    .rejects.toMatchObject({ code: Code.Aborted });
  await expect(submit(firstReconnected.operation, first.connectionId, mutation(model, 0n)))
    .rejects.toMatchObject({ code: Code.Aborted });
});

it("keeps local Claude groups bound to the reviewed catalog and original provider across two authenticated clients and restart", async () => {
  const profile = { ...PI_LIKE_PROFILE,
    capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "subagents.default_model", supported: true }] };
  let groupRevision = 42n;
  const groupId = "local-task", model = { providerId: "test", modelId: "text" };
  let owner: SubagentModelSettings;
  const options: FixtureOptions = {
    profiles: [], backendFactories: [{ instanceId: profile.id, displayName: "Local Claude", adapterKind: "claude-agent-sdk-stdio",
      create: () => new SubagentSettingsAdapter(profile) }],
    createAuxiliaryServices: async store => {
      owner = new SubagentModelSettings({ store, groups: accepts => ({ revision: groupRevision, groups: [{
        groupId, name: "Quick answers", effectiveGroupId: groupId, models: [{ ...model, backendId: profile.id }].filter(accepts)
      }] }) });
      return { subagentModels: owner };
    }
  };
  fixture = await OrchestratorE2eFixture.start(options);
  rootDirectory = fixture.rootDirectory;
  const first = await fixture.pair("Group owner");
  const second = await fixture.pair("Group observer");
  const read = async (clients: E2eClients) => (await clients.settings.getSettings({})).settings!.subagentModels.find(row => row.backendId === profile.id)!;
  const initial = await read(first.clients);
  expect(initial).toMatchObject({ groupRevision: { value: groupRevision }, availableGroups: [{ groupId, name: "Quick answers" }] });
  const mutation = (expectedRevision: bigint, extra = {}) => create(OperationMutationSchema, {
    payload: { case: "updateSubagentModelSettings", value: { backendId: profile.id, expectedRevision: initial.revision,
      taskModelGroup: { groupId, expectedRevision }, ...extra } }
  });
  for (const extra of [{ model }, { clearDefaultModel: true }, { smartRoutingEnabled: false }]) {
    await expect(submit(first.clients.operation, first.connectionId, mutation(groupRevision, extra))).rejects.toMatchObject({ code: Code.InvalidArgument });
  }
  groupRevision++;
  await expect(submit(first.clients.operation, first.connectionId, mutation(initial.groupRevision!.value))).rejects.toMatchObject({ code: Code.Aborted });
  const id = randomUUID();
  await submit(first.clients.operation, first.connectionId, mutation(groupRevision), id);
  const saved = await read(second.clients);
  expect(saved).toMatchObject({ taskModelGroupId: groupId, available: true });
  expect(saved.model).toBeUndefined();
  await fixture.close({ removeRoot: false });
  fixture = await OrchestratorE2eFixture.start({ ...options, rootDirectory });
  const reconnected = fixture.clients(first.authKey);
  await submit(reconnected.operation, first.connectionId, mutation(groupRevision), id);
  expect(await read(fixture.clients(second.authKey))).toEqual(saved);
  expect(owner!.resolve(profile.id, model.providerId)).toBe(model.modelId);
  expect(owner!.resolve(profile.id, "another")).toBeUndefined();
});

it("commits smart routing through the typed operation and replaces the idle Backend generation", async () => {
  const profile = {
    ...PI_LIKE_PROFILE,
    capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "subagents.smart_routing", supported: true }]
  };
  let owner: SubagentModelSettings;
  const options: FixtureOptions = {
    profiles: [profile],
    createAdapter: (value) => new SubagentSettingsAdapter(value),
    createAuxiliaryServices: async (store) => {
      owner = new SubagentModelSettings({
        store,
        smartRoutingState: (backendId) => {
          const generation = store.getBackend(backendId).descriptor.instanceGeneration;
          return {
            applied: owner.smartRoutingEnabled(backendId),
            restartPending: false,
            unavailableReason: "",
            runtimeRevision: `fixture-${generation}`,
            instanceGeneration: generation
          };
        }
      });
      return { subagentModels: owner };
    }
  };
  fixture = await OrchestratorE2eFixture.start(options);
  rootDirectory = fixture.rootDirectory;
  const paired = await fixture.pair("Smart subagent settings window");
  const read = async () => (await paired.clients.settings.getSettings({})).settings!.subagentModels
    .find((setting) => setting.backendId === profile.id)!;
  const mutate = (enabled: boolean, revision: bigint) => create(OperationMutationSchema, {
    payload: {
      case: "updateSubagentModelSettings",
      value: { backendId: profile.id, smartRoutingEnabled: enabled, expectedRevision: { value: revision } }
    }
  });

  const initialGeneration = fixture.application.store.getBackend(profile.id).descriptor.instanceGeneration;
  expect(await read()).toMatchObject({
    smartRoutingSupported: true,
    smartRoutingEnabled: false,
    smartRoutingApplied: false,
    smartRoutingRestartPending: false,
    runtimeGeneration: BigInt(initialGeneration),
    revision: { value: 0n }
  });

  await submit(paired.clients.operation, paired.connectionId, mutate(true, 0n));
  const enabled = await read();
  const enabledGeneration = fixture.application.store.getBackend(profile.id).descriptor.instanceGeneration;
  expect(enabledGeneration).toBeGreaterThan(initialGeneration);
  expect(enabled).toMatchObject({
    smartRoutingEnabled: true,
    smartRoutingApplied: true,
    smartRoutingRestartPending: false,
    runtimeGeneration: BigInt(enabledGeneration)
  });

  const enabledRevision = enabled.revision!.value;
  await fixture.close({ removeRoot: false });
  fixture = await OrchestratorE2eFixture.start({ ...options, rootDirectory });
  const reconnected = fixture.clients(paired.authKey);
  const restored = (await reconnected.settings.getSettings({})).settings!.subagentModels
    .find((setting) => setting.backendId === profile.id)!;
  expect(restored).toMatchObject({
    smartRoutingEnabled: true,
    smartRoutingApplied: true,
    smartRoutingRestartPending: false,
    revision: { value: enabledRevision }
  });
});
