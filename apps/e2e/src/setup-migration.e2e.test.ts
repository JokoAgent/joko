import { randomUUID } from "node:crypto";
import { create, fromBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import { BackendMemoryKind, GitSafetyMode, ManagedProcessPriority, ModelPriceCurrency, OperationMutationSchema, OperationState, SubmitOperationRequestSchema } from "@joko/contracts";
import { RuntimeGovernanceSettingsRepository, SubagentModelSettings } from "@joko/orchestrator";
import { PI_LIKE_PROFILE } from "@joko/testkit";
import { chromium, type Browser } from "playwright-core";
import { afterEach, expect, it } from "vitest";
import { InstrumentedFakeAdapter, OrchestratorE2eFixture, pairMountedNode, routeFixtureDiscovery, type PairedClient } from "./fixture.js";
import { createSessionMutation, pauseQueueMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

type Payload = NonNullable<MessageInitShape<typeof OperationMutationSchema>["payload"]>;
const fixtures: (RealPiSystemFixture | OrchestratorE2eFixture)[] = [];
const auxiliaryRoute = { backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID };
let browser: Browser | undefined;
afterEach(async () => {
  await browser?.close(); browser = undefined;
  await Promise.all(fixtures.splice(0).map(fixture => fixture.close({ removeRoot: true })));
});
const change = (actor: PairedClient, payload: Payload, id = randomUUID()) =>
  submit(actor.clients.operation, actor.connectionId, create(OperationMutationSchema, { payload }), id);

it("merges portable settings at admission, preserves explicit defaults, and recovers the original group counts", async () => {
  const node = await RealPiSystemFixture.start(); fixtures.push(node);
  const actor = await node.pair("Migration owner");
  await change(actor, { case: "updateAgentResourceSettings", value: { patch: { processPriority: ManagedProcessPriority.NORMAL } } });
  const group: Payload = { case: "applySetupSettingsGroup", value: { group: {
    case: "agentResource", value: { processPriority: ManagedProcessPriority.LOW, maxConcurrentCommands: 4, capToolchainThreads: false }
  } } };
  const id = randomUUID();
  await expect(node.anonymous.operation.submitOperation({ operationId: id, connectionId: actor.connectionId,
    mutation: create(OperationMutationSchema, { payload: group }) })).rejects.toMatchObject({ code: Code.Unauthenticated });
  const first = await change(actor, group, id);
  expect(first).toMatchObject({ state: OperationState.SUCCEEDED, result: { payload: { case: "setupSettingsGroup", value: { appliedFields: 2, retainedFields: 1 } } } });
  const settings = () => actor.clients.settings.getSettings({}).then(response => response.settings!);
  await expect(node.anonymous.settings.getSetupSettingsOverrides({})).rejects.toMatchObject({ code: Code.Unauthenticated });
  const portable = await actor.clients.settings.getSetupSettingsOverrides({});
  expect(portable.overrides).toEqual((await settings()).setupOverrides);
  expect(portable).not.toHaveProperty("settings");
  expect((await settings()).setupOverrides?.agentResource).toMatchObject({ maxConcurrentCommands: 4, processPriority: ManagedProcessPriority.NORMAL, capToolchainThreads: false });
  await change(actor, { case: "updateAgentResourceSettings", value: { patch: { maxConcurrentCommands: 7 } } });
  expect((await change(actor, group, id)).result).toEqual(first.result);
  expect((await actor.clients.operation.getOperation({ operationId: id })).operation?.result).toEqual(first.result);
  expect((await settings()).agentResource?.maxConcurrentCommands).toBe(7);
  await change(actor, { case: "updateAgentResourceSettings", value: { patch: { resetAll: true } } });
  expect((await settings()).setupOverrides?.agentResource?.processPriority).toBeUndefined();
  expect((await settings()).agentResource?.customized).toBe(false);
}, 90_000);

it("preserves explicit recovery and memory choices across a service restart and replay", async () => {
  const node = await RealPiSystemFixture.start(); fixtures.push(node);
  const actor = await node.pair("Portable memory and recovery owner");
  await change(actor, { case: "updateMemorySettings", value: { patch: { makerEnabled: true } } });
  const memory: Payload = { case: "applySetupSettingsGroup", value: { group: { case: "memory", value: { makerEnabled: false,
    pi: { backendId: "pi", kind: BackendMemoryKind.COMPACTION_DIGEST, enabled: false } } } } };
  const id = randomUUID(), first = await change(actor, memory, id);
  expect(first).toMatchObject({ state: OperationState.SUCCEEDED, result: { payload: { case: "setupSettingsGroup",
    value: { appliedFields: 1, retainedFields: 1 } } } });
  const wrong = randomUUID();
  await expect(change(actor, { case: "applySetupSettingsGroup", value: { group: { case: "memory",
    value: { pi: { backendId: "another-pi", kind: BackendMemoryKind.COMPACTION_DIGEST, enabled: true } } } } }, wrong))
    .rejects.toMatchObject({ code: Code.FailedPrecondition });
  expect((await actor.clients.operation.getOperation({ operationId: wrong })).operation?.state).toBe(OperationState.FAILED);
  await change(actor, { case: "applySetupSettingsGroup", value: { group: { case: "sessionRuntimeFallback", value: { enabled: false } } } });
  await change(actor, { case: "applySetupSettingsGroup", value: { group: { case: "silentEncryptedRetry", value: { enabled: false } } } });
  const auxiliary: Payload = { case: "applySetupSettingsGroup", value: { group: { case: "auxiliaryModels", value: { values: [auxiliaryRoute] } } } };
  await change(actor, { case: "updateBackendSettings", value: { patch: { backendId: "pi", modelAccessUpdate: {
    providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, enabled: false
  } } } });
  await expect(change(actor, auxiliary)).rejects.toMatchObject({ code: Code.FailedPrecondition });
  expect((await actor.clients.settings.getSettings({})).settings?.auxiliaryText?.models).toHaveLength(0);
  await node.close({ removeRoot: false });
  const reopened = await RealPiSystemFixture.start({ rootDirectory: node.rootDirectory }); fixtures.push(reopened);
  const recovered = { ...actor, clients: reopened.clients(actor.authKey) };
  const snapshot = (await recovered.clients.settings.getSettings({})).settings!;
  expect(snapshot.setupOverrides).toMatchObject({ sessionRuntimeFallback: { enabled: false }, silentEncryptedRetry: { enabled: false },
    memory: { makerEnabled: true, pi: { backendId: "pi", enabled: false } } });
  expect(snapshot.memory?.backends.find(backend => backend.backendId === "pi")?.enabled).toBe(false);
  expect(snapshot.personalization).toMatchObject({ silentEncryptedRetryEnabled: false, silentEncryptedRetryCustomized: true,
    sessionRuntimeFallbackEnabled: false, sessionRuntimeFallbackCustomized: true });
  await change(recovered, { case: "updateMemorySettings", value: { restoreDefaults: true } });
  expect((await change(recovered, memory, id)).result).toEqual(first.result);
  const reset = (await recovered.clients.settings.getSettings({})).settings!.setupOverrides!.memory!;
  expect(reset.makerEnabled).toBeUndefined(); expect(reset.pi?.enabled).toBeUndefined();
}, 120_000);

it("revalidates subagent selections, rolls back a stale second Backend and reconciles the accepted smart-routing generation once", async () => {
  class SubagentAdapter extends InstrumentedFakeAdapter {
    override async describe() {
      return { ...await super.describe(), providers: [{ providerId: "test", displayName: "Test", api: "anthropic-messages",
        authenticationState: "not_required" as const, loginMethods: [], supportsLogin: false, supportsLogout: false,
        supportsModelRefresh: false, supportsRefresh: false }] };
    }
  }
  const families = [["receiving-claude", "claude-agent-sdk-stdio", "subagents.default_model"],
    ["receiving-codex", "codex", "subagents.smart_routing"]] as const;
  const factories = families.map(([id, kind, key]) => {
    const profile = { ...PI_LIKE_PROFILE, id, capabilities: [...PI_LIKE_PROFILE.capabilities, { key, supported: true }] };
    return { instanceId: id, displayName: id, adapterKind: kind, create: () => new SubagentAdapter(profile) };
  });
  const receiver = await OrchestratorE2eFixture.start({ profiles: [], backendFactories: factories,
    createAuxiliaryServices: async store => ({ runtimeGovernance: new RuntimeGovernanceSettingsRepository({ store }),
      subagentModels: new SubagentModelSettings({ store }) }) });
  fixtures.push(receiver);
  const actor = await receiver.pair("Subagent migration owner"), store = receiver.application.store;
  const group = (codexBackendId: string): Payload => ({ case: "applySetupSettingsGroup", value: { group: { case: "subagentModels", value: {
    claudeBackendId: "receiving-claude", claudeModel: { providerId: "test", modelId: "text" },
    codexBackendId, codexSmartRoutingEnabled: true
  } } } });
  const overrides = () => actor.clients.settings.getSettings({}).then(result => result.settings!.setupOverrides!.subagentModels!);
  const generation = () => store.getBackend("receiving-codex").descriptor.instanceGeneration;
  const before = generation();
  await expect(change(actor, group("old-backend"))).rejects.toMatchObject({ code: Code.FailedPrecondition });
  expect((await overrides()).claudeModel).toBeUndefined(); expect(generation()).toBe(before);
  const id = randomUUID(), accepted = await change(actor, group("receiving-codex"), id);
  expect(accepted.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 2, retainedFields: 0 } });
  const after = generation(); expect(after).toBeGreaterThan(before);
  expect(await overrides()).toMatchObject({ claudeModel: { providerId: "test", modelId: "text" }, codexSmartRoutingEnabled: true });
  expect((await change(actor, group("receiving-codex"), id)).result).toEqual(accepted.result);
  expect((await change(actor, group("receiving-codex"))).result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 0, retainedFields: 2 } });
  expect(generation()).toBe(after);
}, 90_000);

const mounted = process.env.JOKO_BROWSER_EXECUTABLE && process.env.JOKO_MOUNTED_WEB_DIR ? it : it.skip;

it("applies explicit objective defaults at creation and retains each original objective and settings receipt", async () => {
  const node = await RealPiSystemFixture.start(); fixtures.push(node);
  const actor = await node.pair("Objective defaults owner");
  const native = () => actor.clients.settings.getSettings({}).then(response => response.settings!);
  const session = async () => {
    const id = sessionIdFrom(await submit(actor.clients.operation, actor.connectionId,
      createSessionMutation({ backendId: "pi", targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID })));
    const control = await actor.clients.queue.getQueueControl({ sessionId: id });
    await submit(actor.clients.operation, actor.connectionId, pauseQueueMutation(control.queueControl!, "Hold the objective while checking its limits"));
    return id;
  };
  await change(actor, { case: "updateGoalSettings", value: { patch: { noProgressTurnLimit: { value: 3n } } } });
  const group: Payload = { case: "applySetupSettingsGroup", value: { group: { case: "goal", value: {
    maximumTurns: { value: 5n }, tokenBudget: { value: 900n }, noProgressTurnLimit: {}
  } } } };
  const migrationId = randomUUID(), migrated = await change(actor, group, migrationId);
  expect(migrated.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 2, retainedFields: 1 } });
  expect((await native()).objectiveDefaults).toMatchObject({ maximumTurns: 5, tokenBudget: 900n, noProgressTurnLimit: 3 });
  const id = await session(), request = { sessionId: id, requestId: randomUUID(), text: "Check the active task." };
  const { objective } = await actor.clients.objective.setObjective(request);
  expect(objective).toMatchObject({ maximumTurns: 5, tokenBudget: 900n, noProgressTurnLimit: 3 });
  await change(actor, { case: "updateGoalSettings", value: { patch: { tokenBudget: {}, noProgressTurnLimit: {} } } });
  expect((await actor.clients.objective.setObjective(request)).objective).toMatchObject({ maximumTurns: 5, tokenBudget: 900n, noProgressTurnLimit: 3 });
  const another = await session();
  const unlimited = (await actor.clients.objective.setObjective({ sessionId: another, requestId: randomUUID(), text: "Check another task.", limits: {} })).objective!;
  expect(unlimited.maximumTurns).toBeUndefined(); expect(unlimited.tokenBudget).toBeUndefined(); expect(unlimited.noProgressTurnLimit).toBeUndefined();
  const customized = (await native()).setupOverrides!.goal!;
  expect(customized.tokenBudget).toBeDefined(); expect(customized.tokenBudget?.value).toBeUndefined();
  expect((await change(actor, group, migrationId)).result).toEqual(migrated.result);
  await change(actor, { case: "updateGoalSettings", value: { resetAll: true } });
  const reset = await native();
  expect(reset.setupOverrides?.goal?.maximumTurns).toBeUndefined(); expect(reset.objectiveDefaults?.noProgressTurnLimit).toBe(3);
}, 120_000);

it("copies native model access and owner prices across two services, preserves reference conflicts, and isolates an oversized price group", async () => {
  const backendId = "portable-models", providerId = "public-models";
  const route = { backendId, providerId, modelId: "chat" };
  const start = async (input: number) => {
    const cost = { input, output: 2, cacheRead: 0.12500012, cacheWrite1h: 3 };
    const tariff = { currencyCode: "USD", variant: "standard" as const, cost, effectiveFrom: "2020-01-01",
      sourceUrl: "https://prices.example/model?grant=private#old", verifiedAt: "2020-01-02" };
    const model = { ...PI_LIKE_PROFILE.models[0]!, providerId, modelId: route.modelId, cost,
      pricing: { source: "providerReference" as const, currencyCode: "USD", tariffs: [tariff] } };
    const profiles = [{ ...PI_LIKE_PROFILE, id: backendId, models: [model, { ...model, providerId: "other" },
      { ...model, modelId: "large", pricing: { ...model.pricing, tariffs: Array.from({ length: 420 }, (_, index) => ({
        ...tariff, minInputTokens: index * 1_000, maxInputTokens: (index + 1) * 1_000
      })) } }] }];
    const node = await OrchestratorE2eFixture.start({ profiles, createAuxiliaryServices: async store => ({
      runtimeGovernance: new RuntimeGovernanceSettingsRepository({ store }) }) });
    fixtures.push(node);
    return node.pair("Portable model owner");
  };
  const from = await start(1.123456789), to = await start(3.2);
  const disable = (actor: PairedClient, providerId: string, modelId?: string) => change(actor, { case: "updateBackendSettings",
    value: { patch: { backendId, modelAccessUpdate: { providerId, modelId, enabled: false } } } });
  const read = async (actor: PairedClient) => (await actor.clients.settings.getSetupSettingsOverrides({})).overrides!;
  await disable(from, providerId);
  await disable(from, providerId, route.modelId);
  await disable(to, "other");
  const desired = { currency: ModelPriceCurrency.USD, inputCostMicrosPerMillion: 0n, outputCostMicrosPerMillion: 2_000_000n };
  await from.clients.backend.setModelPriceOverride({ ...route, desired });
  const source = await read(from);
  expect(source.modelPriceOverrides?.entries).toHaveLength(1);
  const [entry] = source.modelPriceOverrides!.entries;
  expect(entry).toMatchObject({ values: { input: 0 }, clearCacheRead: true, baseReference: { cost: { input: 1.123456789 },
    pricing: { tariffs: { values: [{ sourceUrl: "https://prices.example/model", cost: { input: 1.123456789, cacheWrite1h: 3 } }] } } } });
  const access: Payload = { case: "applySetupSettingsGroup", value: { group: { case: "modelVisibility", value: source.modelVisibility! } } };
  expect((await change(to, access)).result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 1, retainedFields: 1 } });
  expect((await read(to)).modelVisibility).toMatchObject({ disabledProviders: [{ backendId, providerId: "other" }], disabledModels: [route] });
  expect((await change(to, access)).result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 0, retainedFields: 2 } });
  const chooseModel = (providerId: string, modelId: string) => change(to, { case: "updateBackendSettings",
    value: { patch: { backendId, defaultModel: { model: { providerId, modelId } } } } });
  await expect(chooseModel(providerId, route.modelId)).rejects.toMatchObject({ code: Code.FailedPrecondition });
  await expect(chooseModel("other", route.modelId)).rejects.toMatchObject({ code: Code.FailedPrecondition });
  expect((await chooseModel(providerId, "large")).state).toBe(OperationState.SUCCEEDED);
  const prices = (entries: NonNullable<typeof source.modelPriceOverrides>["entries"]): Payload =>
    ({ case: "applySetupSettingsGroup", value: { group: { case: "modelPriceOverrides", value: { entries } } } });
  await expect(change(to, prices([entry!, { ...entry!, route: { ...entry!.route!, modelId: "removed" } }]))).rejects.toMatchObject({ code: Code.FailedPrecondition });
  expect((await read(to)).modelPriceOverrides?.entries).toEqual([]);
  const original = randomUUID(), imported = prices([entry!]);
  const accepted = await change(to, imported, original);
  expect(accepted.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 1, retainedFields: 0 } });
  expect((await read(to)).modelPriceOverrides).toEqual(source.modelPriceOverrides);
  const display = (await to.clients.backend.getModelPriceOverride(route)).price!;
  expect(display.conflict).toBe(true);
  expect(display.override).toMatchObject({ inputCostMicrosPerMillion: 0n, clearCacheRead: true });
  expect((await change(to, imported, original)).result).toEqual(accepted.result);
  expect((await change(to, imported)).result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 0, retainedFields: 1 } });
  await from.clients.backend.setModelPriceOverride({ ...route, modelId: "large", desired });
  const partial = await read(from);
  expect(partial.partial).toBe(true); expect(partial.modelPriceOverrides).toBeUndefined();
  expect(partial.modelVisibility).toEqual(source.modelVisibility);
}, 120_000);

mounted("previews two paired nodes, recovers lost settings receipts, and explicitly retries an undelivered original", { timeout: 180_000 }, async () => {
  const destination = await RealPiSystemFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR }); fixtures.push(destination);
  const source = await RealPiSystemFixture.start({ corsOrigins: [destination.baseUrl] }); fixtures.push(source);
  const owner = await source.pair("Original settings owner"), receiver = await destination.pair("Receiving settings owner");
  await change(owner, { case: "updateAgentResourceSettings", value: { patch: {
    maxConcurrentCommands: 4, capToolchainThreads: true, processPriority: ManagedProcessPriority.LOW
  } } });
  await change(owner, { case: "updateGitSafetySettings", value: { patch: { mode: GitSafetyMode.OFF } } });
  await change(owner, { case: "updateMemorySettings", value: { patch: { makerEnabled: false, backendId: "pi", backendEnabled: false } } });
  await change(owner, { case: "updatePersonalizationSettings", value: { patch: { sessionRuntimeFallbackEnabled: false } } });
  await change(owner, { case: "updatePersonalizationSettings", value: { patch: { silentEncryptedRetryEnabled: false } } });
  const sourceAuxiliary = (await owner.clients.settings.getSettings({})).settings!.auxiliaryText!;
  await change(owner, { case: "updateAuxiliaryTextSettings", value: { expectedRevision: sourceAuxiliary.revision, models: [auxiliaryRoute] } });
  await change(receiver, { case: "updateAgentResourceSettings", value: { patch: { processPriority: ManagedProcessPriority.LOWEST } } });

  browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 900 } });
  await routeFixtureDiscovery(context, destination.baseUrl);
  const page = await context.newPage();
  await page.goto(`${destination.baseUrl}/#/tasks`);
  await pairMountedNode(page, source, "Source settings connection");
  await page.getByRole("button", { name: "Disconnect", exact: true }).click({ timeout: 20_000 });
  await pairMountedNode(page, destination, "Receiving settings connection");
  await page.goto(`${destination.baseUrl}/#/settings/general`);
  const section = page.locator("section.settings-card").filter({ has: page.getByRole("heading", { name: "Migrate settings", exact: true }) });
  const select = section.getByRole("combobox");
  expect(await select.inputValue()).toBe("");
  expect(await section.getByRole("button", { name: "Preview source settings" }).isDisabled()).toBe(true);
  let sourceReads = 0;
  await page.route(`${source.baseUrl}/joko.v1.SettingsService/GetSettings`, route => route.abort());
  await page.route(`${source.baseUrl}/joko.v1.SettingsService/GetSetupSettingsOverrides`, route => {
    if (route.request().method() === "POST") sourceReads++;
    return route.continue();
  });
  await select.selectOption({ index: 1 });
  await section.getByRole("button", { name: "Preview source settings" }).click();
  await section.getByText("Keep local value Lowest", { exact: false }).waitFor();
  await section.getByRole("checkbox", { name: "Agent Resource Usage" }).check();
  await section.getByRole("checkbox", { name: "Memory", exact: true }).check();
  await section.getByRole("checkbox", { name: "Automatically fall back task models" }).check();
  await section.getByRole("checkbox", { name: "Silently drop protocol-encrypted content and retry" }).check();
  await section.getByRole("checkbox", { name: "Auxiliary text models" }).check();
  expect(await section.getByRole("checkbox", { name: "Git Safety" }).isChecked()).toBe(false);
  await change(receiver, { case: "updateAgentResourceSettings", value: { patch: { maxConcurrentCommands: 9 } } });
  await change(receiver, { case: "updateMemorySettings", value: { patch: { makerEnabled: true } } });
  await change(receiver, { case: "updatePersonalizationSettings", value: { patch: { sessionRuntimeFallbackEnabled: true } } });
  let submissions = 0;
  await page.route("**/joko.v1.OperationService/SubmitOperation", async route => {
    submissions++; await route.fetch(); await route.abort("failed");
  });
  await page.route("**/joko.v1.OperationService/GetOperation", route => route.abort("failed"));
  await section.getByRole("button", { name: "Apply selected groups" }).click();
  const receipts = section.getByRole("button", { name: "Check original receipt" });
  await receipts.nth(4).waitFor();
  await page.unroute("**/joko.v1.OperationService/GetOperation");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Saved nodes", exact: true }).click();
  await page.locator(".connection-card .profile-card").filter({ hasText: destination.baseUrl }).getByRole("button", { name: "Connect", exact: true }).click();
  for (const [title, counts] of [["Agent Resource Usage", "1 copied · 1 kept"], ["Memory", "1 copied · 1 kept"],
    ["Automatically fall back task models", "0 copied · 1 kept"], ["Silently drop protocol-encrypted content and retry", "1 copied · 0 kept"],
    ["Auxiliary text models", "1 copied · 0 kept"]]) {
    await section.locator(".setting-row").filter({ hasText: title }).getByRole("button", { name: "Check original receipt" }).click();
    await section.getByText(`${title} · ${counts} locally during apply`, { exact: true }).waitFor();
  }
  const applied = (await receiver.clients.settings.getSettings({})).settings!;
  expect(applied.setupOverrides?.agentResource).toMatchObject({ maxConcurrentCommands: 9, capToolchainThreads: true, processPriority: ManagedProcessPriority.LOWEST });
  expect(applied.setupOverrides?.gitSafety?.mode).toBeUndefined();
  expect(applied.setupOverrides).toMatchObject({ memory: { makerEnabled: true, pi: { enabled: false } },
    sessionRuntimeFallback: { enabled: true }, silentEncryptedRetry: { enabled: false } });
  expect(applied.auxiliaryText?.models).toMatchObject([auxiliaryRoute]);
  expect((await owner.clients.settings.getSettings({})).settings?.agentResource?.maxConcurrentCommands).toBe(4);
  expect(submissions).toBe(5);
  expect(sourceReads).toBe(2);

  await page.unroute("**/joko.v1.OperationService/SubmitOperation");
  const attempts: Uint8Array[] = [];
  await page.route("**/joko.v1.OperationService/SubmitOperation", route => {
    const body = route.request().postDataBuffer();
    if (body && fromBinary(SubmitOperationRequestSchema, body).mutation?.payload.case === "applySetupSettingsGroup") {
      attempts.push(body);
      if (attempts.length === 1) return route.abort("failed");
    }
    return route.continue();
  });
  await select.selectOption({ index: 1 });
  await section.getByRole("button", { name: "Preview source settings" }).click();
  await section.getByRole("checkbox", { name: "Git Safety" }).check();
  await section.getByRole("button", { name: "Apply selected groups" }).click();
  await section.getByText("Git Safety · The destination has no record of this operation.", { exact: true }).waitFor();
  const original = fromBinary(SubmitOperationRequestSchema, attempts[0]!);
  await expect(receiver.clients.operation.getOperation({ operationId: original.operationId })).rejects.toMatchObject({ code: Code.NotFound });
  expect((await receiver.clients.settings.getSetupSettingsOverrides({})).overrides?.gitSafety?.mode).toBeUndefined();
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Saved nodes", exact: true }).click();
  await page.locator(".connection-card .profile-card").filter({ hasText: destination.baseUrl }).getByRole("button", { name: "Connect", exact: true }).click();
  await select.selectOption({ index: 1 });
  await section.getByRole("button", { name: "Preview source settings" }).click();
  await section.getByText("Selecting this group checks the original operation and retries it if the destination has no record of it.").waitFor();
  await section.getByRole("checkbox", { name: "Git Safety" }).check();
  await section.getByRole("button", { name: "Apply selected groups" }).click();
  await section.getByText("Git Safety · 1 copied · 0 kept locally during apply", { exact: true }).waitFor();
  expect(attempts).toEqual([attempts[0], attempts[0]]);
  expect((await receiver.clients.settings.getSetupSettingsOverrides({})).overrides?.gitSafety?.mode).toBe(GitSafetyMode.OFF);
  expect(sourceReads).toBe(6);

  await owner.clients.backend.setModelPriceOverride({ ...auxiliaryRoute, desired: {
    currency: ModelPriceCurrency.USD, inputCostMicrosPerMillion: 17_000_000n, outputCostMicrosPerMillion: 19_000_000n
  } });
  await change(owner, { case: "updateBackendSettings", value: { patch: { backendId: auxiliaryRoute.backendId,
    modelAccessUpdate: { providerId: auxiliaryRoute.providerId, modelId: auxiliaryRoute.modelId, enabled: false } } } });
  await section.getByRole("button", { name: "Preview source settings" }).click();
  await section.getByRole("checkbox", { name: "Custom model prices" }).check();
  await section.getByText("Overrides per million tokens", { exact: false }).waitFor();
  await section.getByRole("button", { name: "Apply selected groups" }).click();
  await section.getByText("Custom model prices · 1 copied · 0 kept locally during apply", { exact: true }).waitFor();
  expect((await receiver.clients.backend.getModelPriceOverride(auxiliaryRoute)).price?.override)
    .toMatchObject({ inputCostMicrosPerMillion: 17_000_000n, outputCostMicrosPerMillion: 19_000_000n });
  await section.getByRole("button", { name: "Preview source settings" }).click();
  await section.getByRole("checkbox", { name: "Model and Provider access" }).check();
  await section.getByRole("button", { name: "Apply selected groups" }).click();
  await section.getByText("Model and Provider access · 1 copied · 0 kept locally during apply", { exact: true }).waitFor();
  const copied = (await receiver.clients.settings.getSetupSettingsOverrides({})).overrides!;
  expect(copied.modelVisibility?.disabledModels).toMatchObject([auxiliaryRoute]);
  expect(copied.modelPriceOverrides?.entries).toMatchObject([{ route: auxiliaryRoute, values: { input: 17, output: 19 } }]);
  expect(sourceReads).toBe(10);
  await change(owner, { case: "updateGoalSettings", value: { patch: { maximumTurns: { value: 12n }, noProgressTurnLimit: {} } } });
  await section.getByRole("button", { name: "Preview source settings" }).click();
  await section.getByRole("checkbox", { name: "New objective limits" }).check();
  await section.getByRole("button", { name: "Apply selected groups" }).click();
  await section.getByText("New objective limits · 2 copied · 0 kept locally during apply", { exact: true }).waitFor();
  const limits = (await receiver.clients.settings.getSettings({})).settings?.objectiveDefaults;
  expect(limits?.maximumTurns).toBe(12);
  expect(limits?.noProgressTurnLimit).toBeUndefined();
  expect(sourceReads).toBe(12);
});
