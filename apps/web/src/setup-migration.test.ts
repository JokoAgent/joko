import { create } from "@bufbuild/protobuf";
import { BackendMemoryKind, ManagedProcessPriority, SetupSettingsOverridesSchema } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { createSetupMigrationPlan, planSetupGroups } from "./setup-migration.js";

it("previews an explicit unlimited goal limit separately from an inherited or locally chosen limit", () => {
  const source = create(SetupSettingsOverridesSchema, { goal: {
    maximumTurns: {}, tokenBudget: { value: 500n }, noProgressTurnLimit: { value: 3n }
  } });
  const local = create(SetupSettingsOverridesSchema, { goal: { tokenBudget: {}, noProgressTurnLimit: { value: 3n } } });
  const goal = planSetupGroups(source, local)[0]!;
  expect(goal.fields.map(row => [row.status, row.incoming])).toEqual([["ready", "objective.unlimited"], ["keep", 500], ["same", 3]]);
  expect(goal.mutation).toMatchObject({ case: "goal", value: { maximumTurns: {} } });
  expect(goal.mutation.value).not.toHaveProperty("tokenBudget");
});

it("keeps local model access fields and the entire local price table while previewing membership on the selected Backend", () => {
  const provider = { backendId: "pi", providerId: "public" }, route = { ...provider, modelId: "chat" };
  const inherited = { agentResource: {}, gitSafety: {}, collaboration: {} };
  const source = create(SetupSettingsOverridesSchema, { ...inherited,
    modelVisibility: { disabledProviders: [provider], disabledModels: [route] },
    modelPriceOverrides: { entries: [{ route, values: { input: 0 }, clearCacheRead: true }] } });
  const local = create(SetupSettingsOverridesSchema, { ...inherited,
    modelVisibility: { disabledProviders: [{ ...provider, providerId: "other" }] }, modelPriceOverrides: {} });
  const catalog = { models: [], subagents: [], auxiliaryRoutes: [], accessProviders: [provider], accessModels: [route],
    priceModels: [{ ...route, backendId: "unrelated" }] };
  const first = planSetupGroups(source, local, catalog);
  expect(first.map(group => [group.id, group.fields.map(field => field.status)])).toEqual([
    ["modelVisibility", ["keep", "ready"]], ["modelPriceOverrides", ["unavailable"]]
  ]);
  expect(first[0]?.mutation).toMatchObject({ case: "modelVisibility", value: { disabledProviders: [], disabledModels: [route] } });
  expect(planSetupGroups(source, local, { ...catalog, priceModels: [route] })[1]?.fields[0]?.status).toBe("ready");
  local.modelPriceOverrides!.entries.push({ ...source.modelPriceOverrides!.entries[0]!, clearCacheRead: false });
  expect(planSetupGroups(source, local, catalog)[1]?.fields[0]?.status).toBe("keep");
  local.partial = true;
  expect(createSetupMigrationPlan({ sourceOwner: "paired", source, destination: local,
    assertCurrent() {}, readSource: async () => source, submit: async () => ({ state: "pending" }) }).partial).toBe(true);
});

it("binds a one-use settings preview to the original source values and keeps explicit local defaults", async () => {
  const source = create(SetupSettingsOverridesSchema, { agentResource: { maxConcurrentCommands: 4, capToolchainThreads: false,
    processPriority: ManagedProcessPriority.LOW }, gitSafety: {}, collaboration: {} });
  const destination = create(SetupSettingsOverridesSchema, { agentResource: { capToolchainThreads: false,
    processPriority: ManagedProcessPriority.NORMAL }, gitSafety: {}, collaboration: {} });
  const submit = vi.fn(async () => ({ state: "succeeded", appliedFields: 1, retainedFields: 0 } as const));
  const readSource = vi.fn(async () => source), assertCurrent = vi.fn(), progress = vi.fn(), signal = new AbortController().signal;
  const preview = () => createSetupMigrationPlan({ sourceOwner: "paired-source", source, destination, assertCurrent, readSource, submit });
  const plan = preview();
  expect(plan.groups[0]?.fields.map(row => row.status)).toEqual(["ready", "same", "keep"]);
  await plan.apply(["agentResource"], signal, progress);
  expect(submit.mock.calls).toHaveLength(1);
  expect(progress).toHaveBeenCalledWith("agentResource", { state: "succeeded", appliedFields: 1, retainedFields: 0 });
  await expect(plan.apply(["agentResource"], signal, progress)).rejects.toThrow("fresh");
  readSource.mockResolvedValueOnce(destination);
  await expect(preview().apply(["agentResource"], signal, progress)).rejects.toThrow("source settings changed");
  readSource.mockImplementationOnce(async () => { assertCurrent.mockImplementationOnce(() => { throw new Error("owner retired"); }); return source; });
  await expect(preview().apply(["agentResource"], signal, progress)).rejects.toThrow("owner retired");
  expect(submit).toHaveBeenCalledTimes(1);
});

it("previews supported recovery switches and binds each memory change to the receiving Backend", () => {
  const native = BackendMemoryKind.NATIVE_AUTO_MEMORY, digest = BackendMemoryKind.COMPACTION_DIGEST;
  const base = { agentResource: {}, gitSafety: {}, collaboration: {} };
  const source = create(SetupSettingsOverridesSchema, { ...base,
    silentEncryptedRetry: { enabled: false }, sessionRuntimeFallback: { enabled: false },
    memory: { makerEnabled: false, codex: { backendId: "source-codex", kind: native, enabled: true },
      pi: { backendId: "pi", kind: digest, enabled: false } }
  });
  const local = create(SetupSettingsOverridesSchema, { ...base, sessionRuntimeFallback: { enabled: false },
    memory: { codex: { backendId: "receiver-codex", kind: native } } });
  const groups = planSetupGroups(source, local);
  expect(groups.map(group => [group.id, group.fields.map(field => field.status)])).toEqual([
    ["silentEncryptedRetry", ["unavailable"]], ["sessionRuntimeFallback", ["same"]], ["memory", ["ready", "unavailable", "ready"]]
  ]);
  expect(groups[2]?.mutation).toMatchObject({ case: "memory", value: { makerEnabled: false,
    codex: { backendId: "receiver-codex", enabled: true } } });
  local.memory!.makerEnabled = true;
  const memory = planSetupGroups(source, local).find(group => group.id === "memory")!;
  expect(memory.fields.map(field => field.status)).toEqual(["keep", "unavailable", "unavailable"]);
  expect(memory.fields[2]?.reason).toBe("settings.memory.nativeBlocked");
});

it("keeps local model selections and offers the source's ordered routes only on eligible destination runtimes", () => {
  const base = { agentResource: {}, gitSafety: {}, collaboration: {} };
  const model = { providerId: "provider", modelId: "first" }, primary = { backendId: "pi", ...model };
  const fallback = { ...primary, modelId: "second" };
  const source = create(SetupSettingsOverridesSchema, { ...base, auxiliaryModels: { values: [primary, fallback] }, subagentModels: {
    claudeBackendId: "source-claude", claudeModel: model, codexBackendId: "source-codex", codexSmartRoutingEnabled: true
  } });
  const local = create(SetupSettingsOverridesSchema, { ...base, auxiliaryModels: {}, subagentModels: {
    claudeBackendId: "local-claude", codexBackendId: "local-codex"
  } });
  const catalog = { models: [{ ...model, backendId: "local-claude" }], auxiliaryRoutes: [fallback, primary], subagents: [
    { backendId: "local-codex", available: false, smartRoutingAvailable: true },
    { backendId: "local-claude", available: true, smartRoutingAvailable: false }
  ] };
  const ready = planSetupGroups(source, local, catalog);
  expect(ready.map(group => group.fields.map(field => field.status))).toEqual([["ready"], ["ready", "ready"]]);
  expect(ready[0]?.mutation).toMatchObject({ case: "auxiliaryModels", value: { values: [primary, fallback] } });
  expect(ready[1]?.mutation).toMatchObject({ case: "subagentModels", value: { claudeBackendId: "local-claude",
    claudeModel: model, codexBackendId: "local-codex", codexSmartRoutingEnabled: true } });
  local.subagentModels!.codexSmartRoutingEnabled = false;
  expect(planSetupGroups(source, local, { ...catalog, models: [], auxiliaryRoutes: [primary] })
    .map(group => group.fields.map(field => field.status))).toEqual([["unavailable"], ["unavailable", "keep"]]);
  local.auxiliaryModels!.values = [...source.auxiliaryModels!.values].reverse();
  expect(planSetupGroups(source, local, catalog)[0]?.fields[0]?.status).toBe("keep");
});
