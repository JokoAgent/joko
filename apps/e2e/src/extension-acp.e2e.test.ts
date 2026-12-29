import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { create, fromBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { chromium } from "playwright-core";
import { Code } from "@connectrpc/connect";
import {
  BlobDisposition, InputPartSchema, StateImpact, SubmitOperationRequestSchema, SubmitOperationResponseSchema,
  inputHandoffPresentation, InputHandoffDecisionKind, BackendHealth, ExtensionPackageAction, MessageRole, ModelPriceCurrency, OperationMutationSchema, OperationState, RunState, ScheduleRunCostAttribution, ScheduleRunOutcome, ScheduleSessionMode, ToolCallState,
  SubagentRunState, SubagentTranscriptRole, UsageReportGroup, assistantStreamAttempt, isAssistantStreamBlock, thinkingStreamOwner
} from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { pairMountedNode, routeFixtureDiscovery, waitFor } from "./fixture.js";
import {
  abortRunMutation, archiveMutation, compactMutation, createManualScheduleMutation, createSessionMutation, modelMutation, queueRunIdFrom,
  resolvePermissionMutation, runIdFrom, scheduleIdFrom, sendInputMutation, sessionIdFrom, submit, triggerScheduleMutation
} from "./operations.js";
import { RealPiSystemFixture } from "./real-pi-fixture.js";
import { ACCOUNT_ENGINE_WORKER, exerciseEngineAccounts } from "./extension-engine-accounts-fixture.js";
import { originalLoginWorker, exerciseOriginalLoginUsage } from "./extension-engine-original-usage-fixture.js";
import { exercisePairedAcp, pairedAcpEngine } from "./extension-acp-paired-fixture.js";
import { exerciseSharedAcpQuota } from "./extension-acp-shared-quota-fixture.js";
import { exerciseMountedEngineAccounts } from "./extension-engine-account-windows-fixture.js";

const scenarios = ["native resume", "owner verification", "service shutdown", "failed launch cleanup", "child reports", "effort defaults", "restricted default", "local tool refresh", "engine rates", "prompt receipts", "engine accounts", "original login quota", "paired workspace", "shared account quota", "approved local model",
  "inline media live", "inline media cold", "inline media superseded", "unreadable media", "engine preferences", "input resources",
  "overflow once", "overflow twice", "overflow after tool", "overflow after write", "cold manual compaction"] as const;
it.each(scenarios)("keeps the approved ACP engine's task and original receipts through %s", { timeout: 120_000 }, exerciseAcp);
it("recovers a paired ACP Worker's accepted assignment after execution restarts", { timeout: 180_000 }, () => exerciseAcp("paired worker restart"));
it.runIf(process.env.JOKO_BROWSER_EXECUTABLE?.trim() && process.env.JOKO_MOUNTED_WEB_DIR?.trim())(
  "propagates original account and native task changes between two mounted ACP windows", { timeout: 120_000 }, () => exerciseAcp("account windows"));
it.runIf(process.env.JOKO_BROWSER_EXECUTABLE?.trim() && process.env.JOKO_MOUNTED_WEB_DIR?.trim())(
  "learns an ACP quota from the original account's task in two mounted windows", { timeout: 120_000 }, () => exerciseAcp("capacity windows"));
it.runIf(process.env.JOKO_BROWSER_EXECUTABLE?.trim() && process.env.JOKO_MOUNTED_WEB_DIR?.trim())(
  "continues the last inline media error once from the mounted task and removes the stale action", { timeout: 120_000 }, () => exerciseAcp("inline media browser"));

async function continueFromTask(fixture: RealPiSystemFixture, sessionId: string, runId: string) {
  const browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
  try {
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 } });
    await routeFixtureDiscovery(context, fixture.baseUrl);
    const page = await context.newPage();
    await page.goto(fixture.baseUrl + "/#/tasks/" + encodeURIComponent(sessionId));
    await pairMountedNode(page, fixture, "Text-only continuation");
    const timeline = page.locator(`.timeline[data-timeline-session-id="${sessionId}"]`);
    await timeline.waitFor();
    const action = page.getByRole("button", { name: "Continue without media", exact: true });
    await action.first().waitFor();
    const original = timeline.locator(".message-user").filter({ hasText: "Finish page two" });
    await expect.poll(() => original.count()).toBe(1);
    expect(await page.getByText("private-diagnostic", { exact: false }).count()).toBe(0);
    expect(fixture.application.store.findRunByParentId(runId)).toBeUndefined();
    const response = page.waitForResponse(item => {
      if (new URL(item.url()).pathname !== "/joko.v1.OperationService/SubmitOperation") return false;
      const request = item.request(), bytes = request.postDataBuffer();
      return !!bytes && request.headers()["content-type"]?.startsWith("application/proto") === true
        && fromBinary(SubmitOperationRequestSchema, bytes).mutation?.payload.case === "retryRun";
    });
    const [submitted] = await Promise.all([response, action.first().click()]);
    const request = fromBinary(SubmitOperationRequestSchema, submitted.request().postDataBuffer()!);
    expect(request.mutation?.payload).toMatchObject({ case: "retryRun", value: { runId, continueWithoutMedia: true } });
    expect(submitted.status()).toBe(200);
    const operation = fromBinary(SubmitOperationResponseSchema, await submitted.body()).operation!;
    expect(operation).toMatchObject({ connectionId: request.connectionId, operationId: request.operationId, state: OperationState.SUCCEEDED });
    await timeline.getByText("Second page complete", { exact: true }).first().waitFor();
    await expect.poll(() => action.count()).toBe(0);
    await expect.poll(() => original.count()).toBe(1);
    return operation;
  } finally { await browser.close(); }
}

async function exerciseAcp(scenario: typeof scenarios[number] | "account windows" | "capacity windows" | "paired worker restart" | "inline media browser") {
  const accountWindows = scenario === "account windows" || scenario === "capacity windows";
  const verification = scenario === "owner verification";
  const engineKey = verification ? "agy" : "fixture";
  const shared = scenario === "shared account quota", pairedWorker = scenario === "paired worker restart";
  const remote = scenario === "paired workspace" || pairedWorker || shared;
  const byok = scenario === "approved local model";
  const fixture = await RealPiSystemFixture.start({ enableInternalServer: scenario === "paired workspace" || pairedWorker, taskSharing: shared,
    ...(byok ? { providerApi: "anthropic-messages" as const, providerUsage: { promptTokens: 29, completionTokens: 8 },
      providerResponder: async () => ({ kind: "text" as const, text: "Original model response" }) } : {}),
    webDirectory: accountWindows || scenario === "inline media browser" || scenario === "engine preferences"
      ? process.env.JOKO_MOUNTED_WEB_DIR : undefined });
  try {
    const owner = await fixture.pair("Approve plugin execution"), { clients, connectionId, authKey } = owner;
    const { store, sessionHost } = fixture.application;
    const secret = "local-model-test-" + randomUUID();
    const setKey = async (value: string) => {
      const credentials = fixture.application.credentials!;
      const ticket = credentials.createUploadTicket({ kind: "api_key" });
      credentials.upload(ticket.credentialUploadTicketId, value);
      await credentials.commitUpload({ credentialUploadTicketId: ticket.credentialUploadTicketId,
        credentialReferenceId: "acp-model", displayName: "Local model", kind: "api_key" });
    };
    if (byok) {
      await setKey(secret);
      const baseUrl = "http://127.0.0.1:" + fixture.providerPort;
      await fixture.application.providers!.upsert({ backendId: "pi", credentialOrigin: baseUrl, kind: "api_key",
        provider: { id: "approved-messages", baseUrl, api: "anthropic-messages", apiKeyEnv: "TEST_KEY",
          models: [{ id: "local-model", maxTokens: 100 }] },
        displayName: "Local model", credentialBindings: { TEST_KEY: "acp-model" }, enabled: true,
        supportsLogin: false, supportsLogout: true, supportsRefresh: false });
    }
    const sourceRoot = join(fixture.rootDirectory, "task-engines");
    const packageRoot = join(sourceRoot, "engine");
    const hasAccounts = scenario === "engine accounts" || accountWindows || scenario === "original login quota" || remote;
    const originalLogin = join(fixture.rootDirectory, "native-login.json");
    await mkdir(join(sourceRoot, ".agents", "plugins"), { recursive: true });
    await mkdir(join(packageRoot, "extensions"), { recursive: true });
    await mkdir(join(packageRoot, "acp"));
    await writeFile(join(sourceRoot, ".agents", "plugins", "marketplace.json"), JSON.stringify({
      name: "joko-acp-fixture", plugins: [{ name: "Managed ACP fixture", source: "engine" }]
    }));
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({
      name: verification ? "cindy-antigravity-acp" : "@joko-e2e/acp-task-engine", version: "1.0.0", pi: { extensions: ["extensions/index.js"] },
      joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{
        entry: "extensions/index.js",
        taskEngines: [
          { id: engineKey, name: "ACP fixture", protocol: "acp", entry: "acp/approved.mjs", ...(byok ? { byokModel: "anthropic-messages" } : {}),
            ...(remote ? { remoteWorkspace: true } : {}), ...(shared ? { guestWorkspace: true } : {}), ...(hasAccounts ? {
            accountWorker: { entry: "acp/accounts.mjs", reportsUsage: true,
              methods: scenario === "original login quota" ? [] : [{ id: "token", label: "Engine key", kind: "secret", secretLabel: "Key" }, { id: "web", label: "Browser", kind: "browser" }] }
          } : {}) },
          { id: "other", name: "Unapproved ACP fixture", protocol: "acp", entry: "acp/unapproved.mjs" }
        ]
      }] } }
    }));
    await writeFile(join(packageRoot, "extensions", "index.js"), "export default function setup() {}");
    const acceptsImages = scenario !== "input resources";
    const unreadable = scenario === "unreadable media";
    const mediaRecovery = scenario.startsWith("inline media") || unreadable;
    const overflow = scenario.startsWith("overflow") ? scenario : "";
    await writeFile(join(packageRoot, "acp", "approved.mjs"), remote ? pairedAcpEngine(fixture.rootDirectory, shared)
      : `const acceptsImages = ${acceptsImages}, overflow = ${JSON.stringify(overflow)}, compact = ${scenario === "cold manual compaction"};\n`
        + `const mediaRecovery = ${mediaRecovery}, unreadable = ${unreadable}, engineRates = ${scenario === "engine rates" || scenario === "prompt receipts"}, negotiateSnapshot = ${scenario === "native resume"}, negotiateMcp = ${scenario === "local tool refresh"}, reportEffort = ${scenario === "effort defaults" || scenario === "engine preferences"};\n` + ENGINE_SOURCE, "utf8");
    if (hasAccounts) await writeFile(join(packageRoot, "acp", "accounts.mjs"), scenario === "original login quota" ? originalLoginWorker(originalLogin) : ACCOUNT_ENGINE_WORKER);
    await writeFile(join(packageRoot, "acp", "unapproved.mjs"), "throw new Error('Unapproved engine ran');");
    const mutate = (payload: MessageInitShape<typeof OperationMutationSchema>["payload"]) =>
      submit(clients.operation, connectionId, create(OperationMutationSchema, { payload }));
    const sourceRevision = (await clients.extension.listExtensionSources({ page: { pageSize: 100 } })).catalogRevision!;
    const added = await mutate({ case: "addExtensionSource", value: {
      expectedCatalogRevision: sourceRevision, source: { kind: { case: "local", value: { path: sourceRoot } } }
    } });
    expect(added.state, added.error?.message).toBe(OperationState.SUCCEEDED);
    const available = (await clients.extension.listExtensions({ query: "Managed ACP fixture", page: { pageSize: 100 } }))
      .extensions.find(entry => entry.owner?.kind.case === "source")!;
    const preview = (await clients.extension.getExtensionPackagePreview({
      extensionId: available.extensionId, expectedRevision: available.revision, backendId: "pi"
    })).preview!;
    expect(preview.action).toBe(ExtensionPackageAction.INSTALL);
    const adopted = await mutate({ case: "adoptExtensionPackage", value: {
      extensionId: available.extensionId, backendId: "pi", expectedRevision: preview.extensionRevision,
      expectedAction: preview.action, expectedCurrentResourceId: "", allowSourceReplacement: false
    } });
    if (adopted.result?.payload.case !== "resource") throw new Error(adopted.error?.message ?? "No installed Resource.");
    const resourceId = adopted.result.payload.value.resourceId;
    const original = (await clients.extension.listExtensions({ installed: true, page: { pageSize: 100 } }))
      .extensions.find(entry => entry.owner?.kind.case === "resource" && entry.owner.kind.value.resourceId === resourceId)!;
    const extensionId = original.extensionId;
    const extension = async () => (await clients.extension.getExtension({ extensionId })).extension!;
    if (!original.enabled) {
      const enabled = await mutate({ case: "setExtensionEnabled", value: { extensionId, enabled: true, expectedRevision: original.revision } });
      expect(enabled.state, enabled.error?.message).toBe(OperationState.SUCCEEDED);
    }
    const engines = async () => (await clients.backend.listBackends({ page: { pageSize: 100 } })).backends
      .filter(backend => backend.backendId.startsWith("plugin-acp-"));
    expect(await engines()).toHaveLength(0);
    const begin = await mutate({ case: "beginExtensionSetup", value: { extensionId, expectedRevision: (await extension()).revision } });
    expect(begin.state, begin.error?.message).toBe(OperationState.SUCCEEDED);
    const setup = await extension();
    expect(setup.setup?.fields.map(field => field.fieldId)).toEqual(["task-engine:" + engineKey, ...(byok ? ["task-engine-model:fixture"] : []),
      ...(hasAccounts ? ["task-engine-accounts:fixture"] : []), "task-engine:other"]);
    const attemptId = setup.setup!.attemptId;
    if (byok) {
      const field = setup.setup!.fields[1]!;
      const choice = "pi / approved-messages / local-model";
      expect(field.options).toEqual([choice]);
      const choose = async (value: string) => mutate({ case: "submitExtensionSetupInteraction", value: {
        extensionId, attemptId, fieldId: field.fieldId, expectedRevision: (await extension()).revision,
        value: { case: "text", value }
      } });
      await expect(choose("pi / unapproved / another-model")).rejects.toMatchObject({ code: Code.FailedPrecondition });
      const chosen = await choose(choice);
      expect(chosen.state, chosen.error?.message).toBe(OperationState.SUCCEEDED);
      expect((await extension()).setup?.fields[1]).toMatchObject({ selectedModel: choice, configured: true });
      expect((await extension()).setup?.fields[0]).toMatchObject({ required: true, configured: false });
      expect((await choose("")).state).toBe(OperationState.SUCCEEDED);
      expect((await extension()).setup?.fields[1]).toMatchObject({ selectedModel: "", configured: false });
      expect((await extension()).setup?.fields[0]).toMatchObject({ required: false, configured: false });
      expect((await choose(choice)).state).toBe(OperationState.SUCCEEDED);
      const denied = await mutate({ case: "completeExtensionSetup", value: { extensionId, attemptId,
        expectedRevision: (await extension()).revision } });
      expect(denied).toMatchObject({ state: OperationState.FAILED, error: {
        code: "EFFECT_FAILED", message: expect.stringContaining("requires a current engine approval")
      } });
      expect((await extension()).setup).toMatchObject({ attemptId, state: setup.setup!.state });
      expect(await engines()).toHaveLength(0);
    }
    const confirmed = await mutate({ case: "submitExtensionSetupInteraction", value: {
      extensionId, attemptId, fieldId: "task-engine:" + engineKey, expectedRevision: byok ? (await extension()).revision : setup.revision,
      value: { case: "confirmed", value: true }
    } });
    expect(confirmed.state, confirmed.error?.message).toBe(OperationState.SUCCEEDED);
    const finalized = await mutate({ case: "completeExtensionSetup", value: { extensionId, attemptId, expectedRevision: (await extension()).revision } });
    expect(finalized.state, finalized.error?.message).toBe(OperationState.SUCCEEDED);
    const [backend] = await waitFor(engines, items => items.length === 1, "the approved engine registered as a Backend");
    const backendId = backend!.backendId;
    const [target] = await waitFor(async () => (await clients.target.listTargets({ backendId })).targets,
      items => items.length > 0, "the original plugin Backend's local project");
    const targetId = target!.targetId;
    const storedTarget = store.getTarget(targetId);
    await sessionHost.registerTarget({ ...storedTarget.descriptor, trusted: true }, storedTarget.metadata);
    if (hasAccounts) {
      expect((await clients.backend.getProvider({ backendId, providerId: backendId })).provider?.capabilities?.capabilities.map(item => item.name))
        .not.toContain("provider.engine_account_usage");
      await expect(clients.backend.getPluginEngineAccounts({ backendId })).rejects.toMatchObject({ code: Code.FailedPrecondition });
      if (scenario === "engine accounts") {
        await expect(clients.backend.watchPluginEngineAccounts({ backendId })[Symbol.asyncIterator]().next())
          .rejects.toMatchObject({ code: Code.FailedPrecondition });
        await expect(fixture.anonymous.backend.watchPluginEngineAccounts({ backendId })[Symbol.asyncIterator]().next())
          .rejects.toMatchObject({ code: Code.Unauthenticated });
      }
      await mutate({ case: "beginExtensionSetup", value: { extensionId, expectedRevision: (await extension()).revision } });
      const currentAttempt = (await extension()).setup!.attemptId;
      for (const fieldId of ["task-engine:fixture", "task-engine-accounts:fixture"]) {
        expect((await mutate({ case: "submitExtensionSetupInteraction", value: { extensionId, attemptId: currentAttempt,
          expectedRevision: (await extension()).revision, fieldId, value: { case: "confirmed", value: true } } })).state).toBe(OperationState.SUCCEEDED);
      }
      expect((await mutate({ case: "completeExtensionSetup", value: { extensionId, attemptId: currentAttempt, expectedRevision: (await extension()).revision } })).state)
        .toBe(OperationState.SUCCEEDED);
      if (shared) await exerciseSharedAcpQuota(fixture, owner, backendId, targetId);
      else if (accountWindows) await exerciseMountedEngineAccounts(fixture, owner, backendId, targetId, scenario);
      else if (scenario === "paired workspace" || pairedWorker) await exercisePairedAcp(fixture, owner, backendId, targetId, pairedWorker);
      else if (scenario === "original login quota") await exerciseOriginalLoginUsage(originalLogin, clients, backendId);
      else await exerciseEngineAccounts(fixture, { clients, connectionId, authKey }, backendId, targetId);
      await fixture.close();
      return;
    }
    const launches = join(fixture.workspaceDirectory, "acp-launches.txt");
    await expect(access(launches)).rejects.toMatchObject({ code: "ENOENT" });
    const createTask = () => submit(clients.operation, connectionId, createSessionMutation({
      backendId, targetId, providerId: backendId, modelId: "default", displayName: "Task owned by the plugin engine",
      ...(scenario === "engine preferences" && { effortId: "" })
    }));
    if (scenario === "failed launch cleanup") {
      const resources = fixture.application.piResources!;
      const acquire = resources.acquireInstalledPackage.bind(resources);
      let releaseAttempts = 0, released = false;
      const failingSnapshot = vi.spyOn(resources, "acquireInstalledPackage").mockImplementationOnce(async input => {
        expect(input.resourceId).toBe(resourceId);
        const lease = await acquire(input);
        return { ...lease, async snapshotTo() { throw new Error("Temporary snapshot write failure."); },
          async release() {
            releaseAttempts += 1;
            if (releaseAttempts === 1) throw new Error("Temporary package cleanup failure.");
            await lease.release();
            released = true;
          } };
      });
      try {
        expect((await createTask()).state).toBe(OperationState.FAILED);
      } finally { failingSnapshot.mockRestore(); }
      await expect(access(launches)).rejects.toMatchObject({ code: "ENOENT" });
      await waitFor(async () => released, value => value, "the failed launch released its original package lease");
      expect(releaseAttempts).toBe(2);
      expect(await readdir(join(fixture.rootDirectory, "data", "extension-acp", "snapshots"))).toEqual([]);
    }
    const contextLog = join(fixture.workspaceDirectory, "acp-context.jsonl");
    if (scenario === "native resume" || scenario === "cold manual compaction") {
      const dir = join(fixture.workspaceDirectory, ".agents", "skills", "fixture-approved-context");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "SKILL.md"), "---\nname: fixture-approved-context\ndescription: Check negotiated context\n---\nDo not send this skill body.\n");
    }
    const created = await createTask();
    expect(created.state, created.error?.message).toBe(OperationState.SUCCEEDED);
    const sessionId = sessionIdFrom(created);
    const binding = store.getSession(sessionId).descriptor.binding;
    expect(binding.nativeSessionId).toBe("managed-acp-session");
    if (scenario === "failed launch cleanup") {
      expect(await readFile(launches, "utf8")).toBe("new\n");
      await fixture.close();
      return;
    }
    const models = async (id: string) => (await clients.session.getSession({ sessionId: id })).session?.modelCatalog?.models.map(model => model.key?.modelId);
    const switchModel = (id: string, model: string) => submit(clients.operation, connectionId, modelMutation(id, backendId, model, "", false));
    expect(await models(sessionId)).toEqual(["alpha", "beta"]);
    if (scenario === "engine preferences") {
      const settings = async () => (await clients.settings.getSettings({})).settings!.backends.find(row => row.backendId === backendId)!.pluginEngine!;
      const edit = (editToken: string, change: MessageInitShape<typeof import("@joko/contracts").PluginEngineUpdateSchema>["change"]) =>
        mutate({ case: "updateBackendSettings", value: { patch: { backendId, pluginEngine: { editToken, change } } } });
      const alpha = async () => (await clients.backend.listModels({ backendId, page: { pageSize: 100 } })).models.find(row => row.key?.modelId === "alpha");
      await waitFor(alpha, row => row?.defaultEffort === "high", "the negotiated alpha default");
      const initial = await settings();
      expect(initial).toMatchObject({ declaredName: "ACP fixture", preferences: { hidden: false, modelEfforts: [] } });
      await expect(edit(initial.editToken, { case: "modelEffort", value: { modelId: "alpha", effort: "max" } })).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect((await edit(initial.editToken, { case: "name", value: "  Named engine  " })).state).toBe(OperationState.SUCCEEDED);
      expect((await clients.backend.getBackend({ backendId })).backend?.displayName).toBe("Named engine");
      expect((await clients.backend.listProviders({ backendId })).providers[0]?.displayName).toBe("Named engine");
      await expect(edit(initial.editToken, { case: "hidden", value: true })).rejects.toMatchObject({ code: Code.Aborted });
      expect((await edit((await settings()).editToken, { case: "hidden", value: true })).state).toBe(OperationState.SUCCEEDED);
      expect((await edit((await settings()).editToken, { case: "modelEffort", value: { modelId: "alpha", effort: "medium" } })).state).toBe(OperationState.SUCCEEDED);
      expect(await alpha()).toMatchObject({ defaultEffort: "medium" });
      expect((await settings()).preferences).toMatchObject({ hidden: true, name: "Named engine" });
      const next = await createTask();
      expect(next.state, next.error?.message).toBe(OperationState.SUCCEEDED);
      expect((await clients.session.getSession({ sessionId: sessionIdFrom(next) })).session?.model?.effortId).toBe("medium");
      expect((await clients.session.getSession({ sessionId })).session?.model?.effortId).toBe("high");
      expect((await edit((await settings()).editToken, { case: "modelEffort", value: { modelId: "alpha", effort: "" } })).state).toBe(OperationState.SUCCEEDED);
      expect((await edit((await settings()).editToken, { case: "name", value: "" })).state).toBe(OperationState.SUCCEEDED);
      expect(await alpha()).toMatchObject({ defaultEffort: "high" });
      expect((await clients.backend.getBackend({ backendId })).backend?.displayName).toBe("ACP fixture");
      if (process.env.JOKO_BROWSER_EXECUTABLE?.trim() && process.env.JOKO_MOUNTED_WEB_DIR?.trim()) {
        const browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE, headless: true });
        try {
          const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 } });
          await routeFixtureDiscovery(context, fixture.baseUrl);
          const page = await context.newPage();
          await page.goto(fixture.baseUrl + "/#/settings/providers");
          await pairMountedNode(page, fixture, "Engine preferences");
          await page.locator(".provider-master-row", { hasText: "ACP fixture" }).click();
          const visible = page.getByRole("switch", { name: "Show in new task pickers" });
          await visible.waitFor();
          expect(await visible.isChecked()).toBe(false);
          await visible.click();
          await expect.poll(async () => (await settings()).preferences?.hidden, { timeout: 15_000 }).toBe(false);
          await expect.poll(() => visible.isEnabled(), { timeout: 15_000 }).toBe(true);
          await expect.poll(() => visible.isChecked()).toBe(true);
          expect((await settings()).preferences?.hidden).toBe(false);
          const input = page.getByRole("textbox", { name: "Engine name" });
          await input.fill("Desk engine");
          await page.locator("form").filter({ has: input }).getByRole("button", { name: "Save", exact: true }).click();
          await page.locator(".provider-master-row", { hasText: "Desk engine" }).waitFor();
          expect((await settings()).preferences?.name).toBe("Desk engine");
        } finally { await browser.close(); }
      }
      await fixture.close();
      return;
    }
    if (scenario === "restricted default") {
      await waitFor(async () => (await clients.backend.listModels({ backendId, page: { pageSize: 100 } })).models.map(row => row.key?.modelId),
        ids => ["default", "alpha", "beta"].every(id => ids.includes(id)), "the installed engine's default and both concrete models");
      const setBeta = async (enabled: boolean) => {
        const updated = await mutate({ case: "updateBackendSettings", value: { patch: {
          backendId, modelAccessUpdate: { providerId: backendId, modelId: "beta", enabled }
        } } });
        expect(updated.state, updated.error?.message).toBe(OperationState.SUCCEEDED);
      };
      await setBeta(false);
      await expect(createTask()).rejects.toMatchObject({ code: Code.FailedPrecondition, message: expect.stringContaining("disabled") });
      await expect(switchModel(sessionId, "beta")).rejects.toMatchObject({ code: Code.FailedPrecondition, message: expect.stringContaining("disabled") });
      expect(await readFile(launches, "utf8")).toBe("new\n");
      expect(store.getSession(sessionId).descriptor.binding).toEqual(binding);
      expect(await models(sessionId)).toEqual(["alpha", "beta"]);
      await setBeta(true);
      const next = await createTask();
      expect(next.state, next.error?.message).toBe(OperationState.SUCCEEDED);
      expect(store.getSession(sessionIdFrom(next)).descriptor.binding.nativeSessionId).toBe("second-acp-session");
      expect(await readFile(launches, "utf8")).toBe("new\nnew\n");
      await fixture.close();
      return;
    }
    if (scenario === "effort defaults") {
      const read = async (id: string) => (await clients.session.getSession({ sessionId })).session?.modelCatalog?.models
        .find(item => item.key?.modelId === id);
      expect(await read("alpha")).toMatchObject({ defaultEffort: "high" });
      expect((await read("alpha"))?.effortLevels.map(item => item.defaultLevel)).toEqual([false, false, true]);
      const selected = await submit(clients.operation, connectionId, modelMutation(sessionId, backendId, "alpha", "low", false));
      expect(selected.state, selected.error?.message).toBe(OperationState.SUCCEEDED);
      expect((await clients.session.getSession({ sessionId })).session?.model?.effortId).toBe("low");
      expect((await read("alpha"))?.defaultEffort).toBe("high");
      const changed = await switchModel(sessionId, "beta");
      expect(changed.state, changed.error?.message).toBe(OperationState.SUCCEEDED);
      const beta = await read("beta");
      expect(beta?.defaultEffortUnknown).toBe(true);
      expect(beta?.defaultEffort).toBeUndefined();
      expect(beta?.effortLevels.map(item => item.defaultLevel)).toEqual([false, false, false]);
      await fixture.close();
      return;
    }
    for (const model of ["beta", "alpha"]) {
      const operation = await switchModel(sessionId, model);
      expect(operation.state, operation.error?.message).toBe(OperationState.SUCCEEDED);
      expect(store.getSession(sessionId).descriptor.binding).toEqual(binding);
      expect(store.getSession(sessionId).descriptor.modelId).toBe(model);
    }
    const send = async (input: string) => {
      const { session } = await clients.session.getSession({ sessionId });
      return queueRunIdFrom(await submit(clients.operation, connectionId, sendInputMutation(sessionId, session!.version!.generation, input)));
    };
    const timeline = async () => (await clients.session.listSessionTimeline({ sessionId, limit: 200 })).events;
    const terminalRun = (runId: string) => waitFor(() => clients.run.getRun({ runId }),
      result => result.run?.state === RunState.SUCCEEDED || result.run?.state === RunState.FAILED, "the engine's prompt receipt");
    if (scenario === "cold manual compaction") {
      const read = async (id = sessionId) => (await clients.session.getSession({ sessionId: id })).session!;
      expect((await read()).contextState?.manualCompaction).toBe(true);
      const second = sessionIdFrom(await createTask());
      expect((await read(second)).contextState?.manualCompaction).toBe(false);
      expect((await terminalRun(await send("Use the large context"))).run?.state).toBe(RunState.SUCCEEDED);
      await waitFor(read, value => value.context?.usedTokens === 120_000n, "the original engine reading");
      await sessionHost.closeIfActive(sessionId);
      expect((await read()).contextState?.manualCompaction).toBe(true);
      const result = await submit(clients.operation, connectionId, compactMutation(sessionId, ""));
      expect(result.state, result.error?.message).toBe(OperationState.SUCCEEDED);
      expect(store.getSession(sessionId).descriptor.binding).toEqual({ ...binding, generation: binding.generation + 1 });
      expect(await readFile(launches, "utf8")).toBe("new\nnew\nload\n");
      expect((await read()).context).toMatchObject({ usedTokens: 30_000n, contextWindowTokens: 1_000_000n });
      const events = store.listEvents({ sessionId, limit: 200 });
      const boundaries = events.flatMap(event => event.payload.type === "compaction" && event.payload.state === "completed" ? [event.payload] : []);
      expect(boundaries).toEqual([expect.objectContaining({ reason: "manual", automatic: false, tokensBefore: 120_000, tokensAfter: 30_000 })]);
      expect(events.filter(event => event.payload.type === "usage" && event.payload.usage.totalTokens === 21)).toHaveLength(1);
      expect(JSON.stringify(events.map(event => event.payload), (_key, value) => typeof value === "bigint" ? String(value) : value))
        .not.toContain("internal compaction text");
      expect((await read()).contextState?.manualCompaction).toBe(false);
      expect((await read(second)).contextState?.manualCompaction).toBe(false);
      expect(store.listRuns({ sessionId })).toHaveLength(1);
      for (const prompt of ["Resume after manual", "Resume after automatic", "Continue normally"]) {
        expect((await terminalRun(await send(prompt))).run?.state).toBe(RunState.SUCCEEDED);
      }
      const completed = store.listEvents({ sessionId, limit: 200 }).flatMap(event =>
        event.payload.type === "compaction" && event.payload.state === "completed" ? [event.payload] : []);
      expect(completed).toEqual([boundaries[0], expect.objectContaining({
        reason: "auto", automatic: true, tokensBefore: 120_000, tokensAfter: 66_000
      })]);
      expect((await read()).context?.usedTokens).toBe(66_000n);
      expect(store.listRuns({ sessionId })).toHaveLength(4);
      expect(await readFile(launches, "utf8")).toBe("new\nnew\nload\n");
      await fixture.close();
      return;
    }
    if (overflow) {
      expect((await terminalRun(await send("Check the first page"))).run?.state).toBe(RunState.SUCCEEDED);
      const runId = await send("Finish the next page");
      expect((await terminalRun(runId)).run).toMatchObject({ state: RunState.FAILED, error: {
        code: "CONTEXT_OVERFLOW", retryable: false
      } });
      const readings = store.listEvents({ sessionId, runId, limit: 200 })
        .flatMap(event => event.payload.type === "usage" ? [event.payload.usage] : []);
      expect(readings.at(-1)).toMatchObject({ contextTokens: 1110505, contextWindow: 1048576, totalTokens: 0 });
      const wire = () => readFile(join(fixture.rootDirectory, "overflow-requests"), "utf8");
      if (overflow === "overflow after tool" || overflow === "overflow after write") {
        await waitFor(async () => store.listEvents({ sessionId, runId, limit: 200 }).some(event => overflow === "overflow after tool"
          ? event.payload.type === "tool_result" : event.payload.type === "workspace_diff"
            && event.payload.changeSet.changes.some(change => change.relativePath === "partial.txt")), Boolean, "the original side effect");
        expect((await terminalRun(await send("A separate request"))).run?.state).toBe(RunState.SUCCEEDED);
        expect(store.findRunByParentId(runId)).toBeUndefined();
        expect(await wire()).toBe("original\nrejected\nseparate\n");
        expect(store.getSession(sessionId).descriptor.binding).toEqual(binding);
      } else {
        const replay = await waitFor(async () => store.findRunByParentId(runId)?.descriptor, Boolean, "the owner replay");
        expect(replay?.source).toBe("system");
        const retried = (await terminalRun(replay!.id)).run;
        if (overflow === "overflow twice") expect(retried).toMatchObject({ state: RunState.FAILED, error: { code: "CONTEXT_OVERFLOW" } });
        else expect(retried?.state, retried?.error?.message).toBe(RunState.SUCCEEDED);
        expect((await terminalRun(await send("A separate request"))).run?.state).toBe(RunState.SUCCEEDED);
        expect(store.findRunByParentId(replay!.id)).toBeUndefined();
        expect(store.getSession(sessionId).descriptor).toMatchObject({ backendId, modelId: "alpha",
          binding: { nativeSessionId: "second-acp-session", generation: binding.generation + 1 } });
        expect(await readFile(launches, "utf8")).toBe("new\nnew\n");
        expect(await wire()).toBe("original\nrejected\nreplay\nseparate\n");
      }
      expect(store.findPendingContextRebuild(sessionId)).toBeUndefined();
      expect(JSON.stringify(await timeline(), (_, v) => typeof v === "bigint" ? String(v) : v)).not.toContain("INVALID_ARGUMENT");
      await fixture.close();
      return;
    }
    if (scenario === "input resources") {
      const workspaceId = (storedTarget.metadata as { workspaceId: string }).workspaceId;
      const folder = join(fixture.workspaceDirectory, "docs #1");
      await mkdir(folder);
      await writeFile(join(folder, "note %.md"), "Workspace bytes");
      const bytes = Buffer.from("Original attachment");
      const upload = (await clients.artifact.beginBlobUpload({ fileName: "report.txt", mediaType: "text/plain",
        byteSize: BigInt(bytes.length), sha256Hex: createHash("sha256").update(bytes).digest("hex"),
        disposition: BlobDisposition.ATTACHMENT })).upload!;
      const put = await fetch(new URL(upload.ticket!.relativeEndpoint, fixture.baseUrl), { method: "PUT",
        headers: { authorization: `Bearer ${authKey}`, "content-type": "application/octet-stream" }, body: bytes });
      expect(put.status).toBe(201);
      const { blob } = await clients.artifact.completeBlobUpload({ uploadId: upload.uploadId });
      const input = sendInputMutation(sessionId, BigInt(binding.generation), "Inspect selected resources");
      if (input.payload.case !== "sendInput" || !input.payload.value.input || !blob) throw new Error("Missing file input.");
      input.payload.value.input.parts.push(
        create(InputPartSchema, { content: { case: "file", value: blob } }),
        create(InputPartSchema, { content: { case: "workspaceMention", value: { workspaceId, relativePath: "docs #1/note %.md",
          displayText: "note %.md", lineRange: { startLine: 1, endLine: 1 } } } }),
        create(InputPartSchema, { content: { case: "workspaceMention", value: { workspaceId, relativePath: "docs #1",
          displayText: "docs #1", directory: true } } }));
      const { run } = await terminalRun(queueRunIdFrom(await submit(clients.operation, connectionId, input)));
      expect(run?.state, run?.error?.message).toBe(RunState.SUCCEEDED);
      expect(await readFile(join(folder, "receipt"), "utf8")).toBe("Original attachment\nWorkspace bytes");
    }
    if (mediaRecovery || !acceptsImages) {
      if (acceptsImages) expect((await terminalRun(await send("Check both pages"))).run?.state).toBe(RunState.SUCCEEDED);
      const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
      const upload = (await clients.artifact.beginBlobUpload({ fileName: "private-page.png", mediaType: "image/png",
        byteSize: BigInt(bytes.length), sha256Hex: createHash("sha256").update(bytes).digest("hex"),
        disposition: BlobDisposition.ATTACHMENT })).upload!;
      const put = await fetch(new URL(upload.ticket!.relativeEndpoint, fixture.baseUrl), { method: "PUT",
        headers: { authorization: `Bearer ${authKey}`, "content-type": "application/octet-stream" }, body: bytes });
      expect(put.status).toBe(201);
      const { blob } = await clients.artifact.completeBlobUpload({ uploadId: upload.uploadId });
      const input = sendInputMutation(sessionId, BigInt(store.getSession(sessionId).descriptor.binding.generation), "Finish page two");
      if (input.payload.case !== "sendInput" || !input.payload.value.input || !blob) throw new Error("Missing the approved image input.");
      input.payload.value.input.parts.push(create(InputPartSchema, { content: { case: "image", value: { blob } } }));
      const runId = queueRunIdFrom(await submit(clients.operation, connectionId, input));
      const { run } = await terminalRun(runId);
      if (!acceptsImages) {
        expect(run?.state, run?.error?.message).toBe(RunState.SUCCEEDED);
        expect(await readFile(join(fixture.workspaceDirectory, "image-receipt"), "utf8")).toBe("metadata");
        await fixture.close();
        return;
      }
      const code = unreadable ? "ACP_UNREADABLE_MEDIA" : "ACP_INLINE_MEDIA_LIMIT";
      expect(store.getRun(runId).descriptor.error).toMatchObject({
        code, retryable: true, stateMayHaveChanged: true
      });
      expect(run).toMatchObject({ state: RunState.FAILED, error: {
        code, retryable: true, nativeSessionImpact: StateImpact.MAY_HAVE_CHANGED,
        queueImpact: StateImpact.MAY_HAVE_CHANGED, workspaceImpact: StateImpact.MAY_HAVE_CHANGED
      } });
      expect(run?.error?.message).not.toMatch(/private-diagnostic|INVALID_ARGUMENT/u);
      const failed = store.getSession(sessionId).descriptor;
      const wire = () => readFile(join(fixture.workspaceDirectory, "media-requests"), "utf8");
      expect(await wire()).toBe("original\nrejected\n");
      expect((await mutate({ case: "retryRun", value: { runId } })).state).toBe(OperationState.FAILED);
      expect(store.findRunByParentId(runId)).toBeUndefined();
      const retry = create(OperationMutationSchema, { payload: { case: "retryRun", value: { runId, continueWithoutMedia: true } } });
      if (scenario === "inline media superseded") {
        expect((await terminalRun(await send("A different question"))).run?.state).toBe(RunState.SUCCEEDED);
        expect((await submit(clients.operation, connectionId, retry)).state).toBe(OperationState.FAILED);
        expect(await wire()).toBe("original\nrejected\nordinary\n");
        expect(await readFile(launches, "utf8")).toBe("new\n");
        expect(store.getSession(sessionId).descriptor.binding).toEqual(failed.binding);
        expect(store.findRunByParentId(runId)).toBeUndefined();
      } else {
        if (scenario === "inline media cold" || unreadable) await sessionHost.closeIfActive(sessionId);
        const operationId = randomUUID();
        const mounted = scenario === "inline media browser";
        const admitted = mounted ? await continueFromTask(fixture, sessionId, runId) : await submit(clients.operation, connectionId, retry, operationId);
        expect(admitted.state, admitted.error?.message).toBe(OperationState.SUCCEEDED);
        const continuationId = runIdFrom(admitted);
        const continuation = (await terminalRun(continuationId)).run;
        expect(continuation?.state, continuation?.error?.message).toBe(RunState.SUCCEEDED);
        if (!mounted) expect(runIdFrom(await submit(clients.operation, connectionId, retry, operationId))).toBe(continuationId);
        expect((await submit(clients.operation, connectionId, retry)).state).toBe(OperationState.FAILED);
        const current = store.getSession(sessionId).descriptor;
        expect(current).toMatchObject({ backendId, providerId: failed.providerId, modelId: "alpha", permissionMode: failed.permissionMode });
        expect(current.binding.generation).toBeGreaterThan(failed.binding.generation);
        expect(current.binding.nativeSessionId).toBe("second-acp-session");
        const source = store.findQueueItemByRunId(sessionId, runId)!;
        expect(source.body.images[0]?.blob.id).toBe(blob.blobId);
        expect(store.findQueueItemByRunId(sessionId, continuationId)?.body).toMatchObject({ images: [], files: [], mentions: [] });
        expect(await readFile(launches, "utf8")).toBe("new\nnew\n");
        expect(await wire()).toBe("original\nrejected\ncontinued\n");
        const events = await timeline();
        const users = events.flatMap(event => event.payload?.kind.case === "messageStarted"
          && event.payload.kind.value.role === MessageRole.USER
          ? [{ runId: event.identity?.runId, accepted: event.payload.kind.value.userInputAccepted,
            parts: event.payload.kind.value.userInput?.parts.map(part => part.content) }] : []);
        expect(users.filter(item => item.parts?.some(part => part.case === "text" && part.value === "Finish page two")))
          .toMatchObject([{ runId, accepted: true, parts: [{ case: "text", value: "Finish page two" },
            { case: "image", value: { blob: { blobId: blob.blobId } } }] }]);
        expect(users.filter(item => item.runId === continuationId)).toMatchObject([{
          accepted: true, parts: [{ case: "text", value: expect.stringContaining("Do not repeat completed work") }]
        }]);
        const replies = events.flatMap(event => event.identity?.runId === continuationId
          && event.payload?.kind.case === "messageCompleted" && event.payload.kind.value.role === MessageRole.ASSISTANT
          ? event.payload.kind.value.blocks.flatMap(block => block.content.case === "text" ? [block.content.value] : []) : []);
        expect(replies).toEqual(["Second page complete"]);
      }
      await fixture.close();
      return;
    }
    if (byok) {
      for (const prompt of ["use local model once", "use local model again"]) {
        const { run } = await terminalRun(await send(prompt));
        expect(run?.state, run?.error?.message + " (provider requests " + fixture.providerRequests.length + ")").toBe(RunState.SUCCEEDED);
        expect(run?.usage?.usage).toMatchObject({ inputTokens: 29n, outputTokens: 8n, totalTokens: 37n });
        const request = fixture.providerRequests.at(-1)!;
        expect(request.body).toMatchObject({ model: "local-model", max_tokens: 100, messages: [{ role: "user", content: prompt }] });
        expect(request.headers["x-api-key"] === secret).toBe(true);
        const receipts = JSON.stringify([await timeline(), await extension()], (_, v) => typeof v === "bigint" ? String(v) : v);
        expect(receipts).toContain("Original model response");
        expect(receipts.includes(secret)).toBe(false);
      }
      expect(fixture.providerRequests).toHaveLength(2);
      await setKey("replacement-" + randomUUID());
      expect((await extension()).permissions.find(row => row.permissionId === "task-engine-model:fixture")?.granted).toBe(false);
      expect((await extension()).setup?.fields[1]).toMatchObject({ configured: false, selectedModel: "" });
      expect(fixture.providerRequests).toHaveLength(2);
      await fixture.close();
      return;
    }
    if (verification) {
      const current = async () => (await clients.inputHandoff.listInputHandoffs({ sessionId })).states.find(row => !row.terminal);
      const challenge = () => waitFor(current, row => row?.accountVerification === true, "the owner-only Google verification step");
      const runId = await send("verify the original engine");
      const first = (await challenge())!;
      expect(first).toMatchObject({ picture: true, qr: "scan", controls: [], source: { origin: "https://accounts.google.com" } });
      expect(JSON.stringify(first, (_, v) => typeof v === "bigint" ? String(v) : v)).not.toContain("private-challenge");
      const read = (revision: bigint) => {
        const step = fixture.application.inputHandoff!.list(sessionId).find(row => row.requestId === first.requestId)!;
        const presentationSha256 = createHash("sha256").update(JSON.stringify(inputHandoffPresentation(step))).digest("hex");
        return { requestId: first.requestId, expectedRevision: revision, presentationSha256 };
      };
      const initial = read(first.revision);
      const picture = await clients.inputHandoff.readInputHandoffPicture(initial);
      expect(picture.accountVerificationUrl).toContain("plt=private-challenge-1");
      expect(picture.jpeg).toHaveLength(0);
      await expect(clients.inputHandoff.beginInputHandoffSubmission(initial)).rejects.toBeDefined();
      const decide = (state: typeof first, decision: InputHandoffDecisionKind) => clients.inputHandoff.decideInputHandoff({
        requestId: state.requestId, expectedRevision: state.revision, decision
      });
      expect((await decide(first, InputHandoffDecisionKind.DONE)).accepted).toBe(true);
      const fresh = (await waitFor(current, row => !!row && row.revision > first.revision, "a fresh provider challenge"))!;
      await expect(clients.inputHandoff.readInputHandoffPicture(initial)).rejects.toBeDefined();
      expect((await clients.inputHandoff.readInputHandoffPicture(read(fresh.revision))).accountVerificationUrl).toContain("plt=private-challenge-2");
      expect((await decide(first, InputHandoffDecisionKind.DONE)).accepted).toBe(false);
      expect((await decide(fresh, InputHandoffDecisionKind.REFRESH)).accepted).toBe(true);
      expect((await terminalRun(runId)).run?.state).toBe(RunState.SUCCEEDED);
      expect(store.getSession(sessionId).descriptor.binding).toEqual(binding);
      expect(await current()).toBeUndefined();
      const cancel = await send("cancel verification");
      expect((await decide((await challenge())!, InputHandoffDecisionKind.CANCEL)).accepted).toBe(true);
      await waitFor(() => clients.run.getRun({ runId: cancel }), row => row.run?.state === RunState.ABORTED, "cancelled challenge");
      const repeated = await send("repeat verification warning");
      expect((await decide((await challenge())!, InputHandoffDecisionKind.DONE)).accepted).toBe(true);
      expect((await terminalRun(repeated)).run?.state).toBe(RunState.FAILED);
      expect(await current()).toBeUndefined();
      expect((await terminalRun(await send("reject redirected verification"))).run?.state).toBe(RunState.FAILED);
      expect(await current()).toBeUndefined();
      const recorded = (await readFile(join(fixture.workspaceDirectory, "verification-prompts"), "utf8")).trim().split("\n");
      expect(recorded).toEqual(["verify the original engine", "continued", "cancel verification",
        "repeat verification warning", "continued", "reject redirected verification"]);
      expect(JSON.stringify(await timeline(), (_, v) => typeof v === "bigint" ? String(v) : v)).not.toContain("private-challenge");
      return;
    }
    if (scenario === "engine rates") {
      const selected = await switchModel(sessionId, "beta");
      expect(selected.state, selected.error?.message).toBe(OperationState.SUCCEEDED);
      const { run } = await terminalRun(await send("priced-model-change"));
      expect(run?.state, run?.error?.message).toBe(RunState.SUCCEEDED);
      const usage = { inputTokens: 10n, outputTokens: 4n, cacheReadTokens: 5n, cacheWriteTokens: 2n,
        totalTokens: 21n, currencyCode: "USD", costMicros: 66n };
      expect(run?.usage).toMatchObject({ tokensComplete: true, costComplete: true, estimated: true, usage });
      const { entries } = await clients.backend.getUsageReport({ group: UsageReportGroup.MODEL, backendId, sessionId, modelId: "beta" });
      expect(entries).toMatchObject([{ modelId: "beta", summary: { usage, costComplete: true, estimated: true } }]);
      // Alpha was reported twice in different groups, so neither quote is authoritative.
      const duplicate = await terminalRun(await send("partial-cache"));
      expect(duplicate.run?.usage).toMatchObject({ tokensComplete: true, costComplete: false });
      await fixture.close();
      return;
    }
    if (scenario === "local tool refresh") {
      const calls: string[] = [];
      const remove = fixture.application.mcpRouter!.registerBridgeToolProvider({
        id: "approved-local", generation: 1, available: true, includeForSession: id => id === sessionId,
        tools: [{ serverId: "approved-local", name: "echo", description: "Return the input", requiresPermission: true,
          inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } }],
        async callTool(name, args, signal, context) {
          signal?.throwIfAborted();
          calls.push([context.sessionId, context.targetId, name, args["value"]].join("/"));
          return { content: [{ type: "text", text: "Approved reply" }], isError: false };
        }
      });
      const runId = await send("call the installed tool");
      const pending = await waitFor(() => clients.interaction.listInteractions({ sessionId, runId }),
        result => result.interactions.length === 1, "the native route requested permission on its own run");
      expect(calls).toEqual([]);
      const interaction = pending.interactions[0]!;
      const decided = await submit(clients.operation, connectionId, resolvePermissionMutation({
        connectionId, interactionId: interaction.interactionId, generation: interaction.generation
      }));
      expect(decided.state, decided.error?.message).toBe(OperationState.SUCCEEDED);
      const verify = async (id: string, value: string) => {
        const { run } = await terminalRun(id);
        expect(run?.state, run?.error?.message).toBe(RunState.SUCCEEDED);
        const events = (await timeline()).filter(event => event.identity?.runId === id);
        expect(events.flatMap(event => event.payload?.kind.case === "messageCompleted"
          && event.payload.kind.value.role === MessageRole.ASSISTANT ? [event.payload.kind.value] : []))
          .toMatchObject([{ blocks: [{ content: { case: "text", value } }] }]);
        expect(JSON.stringify(events, (_, field) => typeof field === "bigint" ? field.toString() : field)).not.toContain("127.0.0.1:");
      };
      await verify(runId, "Approved reply");
      expect(calls).toEqual([[sessionId, targetId, "echo", "request"].join("/")]);
      remove();
      await verify(await send("verify removed tool"), "Removed");
      expect(calls).toHaveLength(1);
      expect(await readFile(launches, "utf8")).toBe("new\n");
      await fixture.close();
      return;
    }
    if (scenario === "child reports") {
      const runId = await send("delegated report");
      const { run } = await terminalRun(runId);
      expect(run?.state, run?.error?.message).toBe(RunState.SUCCEEDED);
      const { runs } = await clients.subagent.listSubagentRuns({ sessionId, page: { pageSize: 10 } });
      expect(runs).toMatchObject([{ title: "Worker", sessionId, state: SubagentRunState.COMPLETED, summary: "Worker answer" }]);
      const { subagentRunId, parentToolCallId } = runs[0]!;
      expect(subagentRunId).not.toBe("native-worker");
      expect(parentToolCallId).toBeTruthy();
      const detail = (await clients.subagent.getSubagentRun({ sessionId, subagentRunId })).run;
      expect(detail?.run).toMatchObject({ subagentRunId, parentToolCallId, state: SubagentRunState.COMPLETED, summary: "Worker answer" });
      const { entries } = await clients.subagent.listSubagentTranscript({ sessionId, subagentRunId, page: { pageSize: 10 } });
      expect(entries.map(entry => [entry.role, entry.content])).toEqual([
        [SubagentTranscriptRole.PEER, "Peer note"], [SubagentTranscriptRole.SUBAGENT, "Worker answer"],
        [SubagentTranscriptRole.TOOL, "Inspect"], [SubagentTranscriptRole.TOOL, "File result"]
      ]);
      expect(entries[2]?.toolCallId).toBeTruthy();
      expect(entries[2]?.toolCallId).toBe(entries[3]?.toolCallId);
      const events = (await timeline()).filter(event => event.identity?.runId === runId);
      const card = events.flatMap(event => {
        const kind = event.payload?.kind;
        if (kind?.case !== "toolCallUpdated" && kind?.case !== "toolCallCompleted") return [];
        return kind.value.toolCall?.toolCallId === parentToolCallId ? [kind.value.toolCall] : [];
      });
      expect(card).toMatchObject([
        { arguments: [{ value: { case: "text", value: JSON.stringify({ name: "Worker" }) } }] },
        { result: { parts: [{ content: { case: "text", value: "Worker answer" } }] } }
      ]);
      expect(events.flatMap(event => {
        const kind = event.payload?.kind;
        return (kind?.case === "toolCallStarted" || kind?.case === "toolCallCompleted") && kind.value.toolCall?.toolCallId === parentToolCallId
          ? [kind.case] : [];
      })).toEqual(["toolCallStarted", "toolCallCompleted"]);
      expect(events.flatMap(event => event.payload?.kind.case === "messageCompleted"
        && event.payload.kind.value.role === MessageRole.ASSISTANT ? [event.payload.kind.value] : []))
        .toMatchObject([{ blocks: [{ content: { case: "text", value: "Parent answer" } }] }]);
      await fixture.close();
      return;
    }
    if (scenario === "prompt receipts") {
      let originalRunId: string | undefined;
      for (const [input, stopReason] of [["vendor-stop", "end_turn"], ["no-stop", "end_turn"], ["stop_sequence", "stop_sequence"]] as const) {
        const runId = await send(input);
        originalRunId ??= runId;
        const { run } = await terminalRun(runId);
        expect(run?.state, run?.error?.message).toBe(RunState.SUCCEEDED);
        expect((await timeline()).filter(event => event.identity?.runId === runId && event.payload?.kind.case === "messageCompleted"
          && event.payload.kind.value.role === MessageRole.ASSISTANT).map(event => event.payload?.kind.value)).toMatchObject([
          { stopReason, blocks: [{ content: { case: "text", value: input } }] }
        ]);
      }
      const originalInput = store.findQueueItemByRunId(sessionId, originalRunId!)!;
      const receipts = (await timeline()).filter(event => event.payload?.kind.case === "toolCallCompleted"
        && event.payload.kind.value.toolCall?.toolCallId === "receipt-tool");
      expect(receipts).toMatchObject([{ identity: { runId: originalRunId, attemptId: originalInput.attemptId, operationId: originalInput.operationId },
        payload: { kind: { value: { toolCall: { state: ToolCallState.FAILED, result: { parts: [{ content: { case: "text", value: "late failure" } }] } } } } } }]);
      const metered = await terminalRun(await send("partial-cache"));
      expect(metered.run?.usage).toMatchObject({ tokensComplete: true, costComplete: false,
        usage: { inputTokens: 10n, outputTokens: 4n, cacheReadTokens: 0n, cacheWriteTokens: 2n, totalTokens: 16n } });
      const unmetered = await terminalRun(await send("bad-input-count"));
      expect(unmetered.run?.state).toBe(RunState.SUCCEEDED);
      expect(unmetered.run?.usage?.tokensComplete).not.toBe(true);
      expect((await clients.backend.getUsageReport({ group: UsageReportGroup.MODEL, backendId, sessionId })).summary?.usage)
        .toMatchObject({ inputTokens: 10n, outputTokens: 4n, cacheReadTokens: 0n, cacheWriteTokens: 2n, totalTokens: 16n });

      const selected = await switchModel(sessionId, "beta");
      expect(selected.state, selected.error?.message).toBe(OperationState.SUCCEEDED);
      expect(store.getSession(sessionId).descriptor.binding).toEqual(binding);
      const price = await clients.backend.setModelPriceOverride({ backendId, providerId: backendId, modelId: "beta", desired: {
        currency: ModelPriceCurrency.CNY, inputCostMicrosPerMillion: 2_000_000n, outputCostMicrosPerMillion: 6_000_000n,
        cacheReadCostMicrosPerMillion: 1_000_000n, cacheWriteCostMicrosPerMillion: 3_000_000n
      } });
      expect(price.price?.effective).toMatchObject({ currency: ModelPriceCurrency.CNY, cacheWriteCostMicrosPerMillion: 3_000_000n });
      const pricedScheduleId = scheduleIdFrom(await submit(clients.operation, connectionId, createManualScheduleMutation({
        backendId, targetId, sessionId, sessionMode: ScheduleSessionMode.BOUND, text: "priced-model-change"
      })));
      await submit(clients.operation, connectionId, triggerScheduleMutation(pricedScheduleId));
      const { history: [pricedHistory] } = await waitFor(() => clients.scheduler.listScheduleRunHistory({ scheduleId: pricedScheduleId }),
        result => result.history[0]?.outcome === ScheduleRunOutcome.SUCCEEDED, "the priced ACP prompt on the original schedule");
      expect(pricedHistory).toMatchObject({ sessionId, costAttribution: ScheduleRunCostAttribution.EXACT,
        estimatedValue: { amountMicros: 55n, currencyCode: "CNY", approximate: true, kind: "value-estimate", estimateReasons: ["reference-price"] } });
      expect(pricedHistory?.cost).toBeUndefined();
      const priced = await terminalRun(pricedHistory!.runId);
      const pricedUsage = { inputTokens: 10n, outputTokens: 4n, cacheReadTokens: 5n, cacheWriteTokens: 2n, totalTokens: 21n, costMicros: 55n, currencyCode: "CNY" };
      expect(priced.run?.usage).toMatchObject({ tokensComplete: true, costComplete: true, estimated: true, usage: pricedUsage });
      const { entries } = await clients.backend.getUsageReport({ group: UsageReportGroup.MODEL, backendId, sessionId, modelId: "beta" });
      expect(entries).toMatchObject([{ modelId: "beta", summary: { usage: pricedUsage, costComplete: true, estimated: true } }]);

      const segmented = await send("segmented ACP response");
      const { run: segmentedRun } = await terminalRun(segmented);
      expect(segmentedRun?.state).toBe(RunState.SUCCEEDED);
      const inputOwner = store.findQueueItemByRunId(sessionId, segmented)!;
      const events = (await timeline()).filter(event => event.identity?.runId === segmented);
      const replies = events.flatMap(event => event.payload?.kind.case === "messageCompleted"
        && event.payload.kind.value.role === MessageRole.ASSISTANT ? [event.payload.kind.value] : []);
      expect(replies).toMatchObject([
        { stopReason: "", blocks: [{ content: { case: "text", value: "ACP progress report." } }] },
        { stopReason: "end_turn", blocks: [{ content: { case: "text", value: "ACP final answer." } }] }
      ]);
      expect(replies[0]!.usage).toBeUndefined();
      expect(replies[0]!.turnUsage).toBeUndefined();
      expect(replies[0]!.messageId).not.toBe(replies[1]!.messageId);
      expect(segmentedRun?.usage).toMatchObject({ messageId: replies[1]!.messageId, usage: { inputTokens: 10n, outputTokens: 4n, totalTokens: 14n } });
      const output = events.filter(event => event.payload?.kind.case === "textDelta"
        || event.payload?.kind.case === "messageCompleted" && event.payload.kind.value.role === MessageRole.ASSISTANT);
      expect(output.map(event => event.payload?.kind.case)).toEqual([
        "textDelta", "textDelta", "textDelta", "messageCompleted", "textDelta", "textDelta", "messageCompleted"
      ]);
      for (const event of output) expect(event.identity).toMatchObject({ attemptId: inputOwner.attemptId, operationId: inputOwner.operationId });
      expect(events.filter(event => event.payload?.kind.case === "runDone")).toHaveLength(1);
      const thinking = await send("ACP thought receipt");
      expect((await terminalRun(thinking)).run?.state).toBe(RunState.SUCCEEDED);
      const thoughtEvents = (await timeline()).filter(event => event.identity?.runId === thinking);
      const deltas = thoughtEvents.flatMap(event => event.payload?.kind.case === "thinkingDelta" && !event.payload.kind.value.final
        ? [{ id: event.payload.kind.value.messageId, owner: thinkingStreamOwner(event), delta: event.payload.kind.value.delta }] : []);
      expect(deltas.map(item => item.delta)).toEqual(["Initial ", "phase.", "Second phase."]);
      expect(deltas[0]!.owner).toBeTruthy();
      expect(deltas[0]!.id).toBe(deltas[1]!.id);
      expect(deltas[2]!.id).not.toBe(deltas[0]!.id);
      const finals = thoughtEvents.flatMap(event => event.payload?.kind.case === "thinkingDelta" && event.payload.kind.value.final
        ? [event.payload.kind.value] : []);
      expect(finals).toMatchObject([
        { messageId: deltas[0]!.id, finalText: "Initial phase.", durationMs: expect.any(BigInt) },
        { messageId: deltas[2]!.id, finalText: "Second phase.", durationMs: expect.any(BigInt) }
      ]);
      const messages = thoughtEvents.flatMap(event => event.payload?.kind.case === "messageCompleted"
        && event.payload.kind.value.role === MessageRole.ASSISTANT
        ? [{ owner: thinkingStreamOwner(event), blocks: event.payload.kind.value.blocks.map(block => block.content) }] : []);
      expect(messages).toMatchObject(finals.map((phase, index) => ({ owner: deltas[0]!.owner, blocks: [
        { case: "thinking", value: { streamBlockId: phase.messageId, text: phase.finalText, durationMs: phase.durationMs } },
        { case: "text", value: index === 0 ? "Checking. " : "Ready." }
      ] })));
      expect(thoughtEvents.filter(event => event.payload?.kind.case === "runDone")).toHaveLength(1);
      expect(deltas.every(item => item.owner === deltas[0]!.owner)).toBe(true);
      const planned = await send("ACP plan and tool boundaries");
      const planInput = JSON.stringify({ plan: [{ step: "Inspect", status: "completed" }, { step: "Write", status: "in_progress" }] });
      const planTools = async () => (await clients.tool.listToolCalls({ sessionId, runId: planned })).toolCalls
        .filter(call => call.toolId === "update_plan");
      const scope = { kind: { case: "session" as const, value: { sessionId, recentTimelineItems: 200 } } };
      const live = await waitFor(async () => (await clients.event.getSnapshot({ scope })).snapshot?.timeline.find(event =>
        event.identity?.runId === planned && event.payload?.kind.case === "toolCallUpdated"
        && event.payload.kind.value.toolCall?.toolId === "update_plan"), Boolean, "the running ACP plan replacement");
      expect(live?.payload?.kind).toMatchObject({ case: "toolCallUpdated", value: { toolCall: {
        state: ToolCallState.RUNNING, arguments: [{ value: { case: "text", value: planInput } }]
      } } });
      const [plan] = await planTools();
      expect(plan?.state).toBe(ToolCallState.RUNNING);
      await writeFile(join(fixture.workspaceDirectory, "finish-acp-plan"), "continue", "utf8");
      expect((await terminalRun(planned)).run?.state).toBe(RunState.SUCCEEDED);
      expect(await planTools()).toMatchObject([{ toolCallId: plan!.toolCallId, state: ToolCallState.SUCCEEDED,
        arguments: [{ value: { case: "text", value: planInput } }] }]);
      const stored = (await timeline()).filter(event => event.identity?.runId === planned);
      const inOrder = stored.flatMap(event => {
        const kind = event.payload?.kind;
        if (kind?.case === "messageCompleted" && kind.value.role === MessageRole.ASSISTANT) {
          return kind.value.blocks.map(block => block.content.case === "text" ? block.content.value : block.content.case);
        }
        if (kind?.case === "toolCallStarted" || kind?.case === "toolCallUpdated" || kind?.case === "toolCallCompleted") {
          return [kind.case + "/" + (kind.value.toolCall?.toolCallId === plan!.toolCallId ? "plan" : kind.value.toolCall?.toolCallId)];
        }
        return [];
      });
      expect(inOrder).toEqual(["Inspecting.", "toolCallStarted/plan", "thinking", "toolCallStarted/inspect",
        "toolCallCompleted/inspect", "Writing.", "toolCallUpdated/plan", "toolCallCompleted/plan", "Finished."]);
      expect(stored.filter(event => event.payload?.kind.case === "runDone")).toHaveLength(1);
      for (const input of ["invalid-result", "rpc-error", "quoted-quota"]) {
        const { run } = await terminalRun(await send(input));
        expect(run?.state).toBe(RunState.FAILED);
        expect((await timeline()).filter(event => event.identity?.runId === run?.runId && event.payload?.kind.case === "terminalError"))
          .toMatchObject([{ payload: { kind: { value: { error: { code: "ACP_PROMPT_INTERRUPTED" } } } } }]);
      }
      for (const [input, code] of [["plain-quota", "ACP_MODEL_LIMITED"], ["old-quota", "ACP_OTHER_MODEL_LIMITED"]] as const) {
        const { run } = await terminalRun(await send(input));
        expect(run).toMatchObject({ state: RunState.FAILED, error: { code, providerHttpStatus: 429, retryable: false } });
        const events = (await timeline()).filter(event => event.identity?.runId === run!.runId);
        expect(events.filter(event => event.payload?.kind.case === "terminalError")).toMatchObject([{
          payload: { kind: { value: { error: { code, providerHttpStatus: 429 } } } }
        }]);
        const settled = store.listEvents({ sessionId, runId: run!.runId }).filter(event => event.payload.type === "done");
        expect(settled).toMatchObject([{ payload: { outcome: "failed" } }]);
        // Failed settlements carry the original Run error in runChanged.
        // runDone is reserved for successful completions.
        expect(events.filter(event => event.eventId === settled[0]!.id)).toMatchObject([{
          payload: { kind: { case: "runChanged", value: { run: { runId: run!.runId, state: RunState.FAILED,
            error: { code, providerHttpStatus: 429, retryable: false } } } } }
        }]);
        expect(events.some(event => event.payload?.kind.case === "runDone" || event.payload?.kind.case === "runAborted")).toBe(false);
        expect(JSON.stringify(events, (_, v) => typeof v === "bigint" ? v.toString() : v)).not.toMatch(/hidden-old-model|private-native-text/u);
      }
      const next = await terminalRun(await send("after-engine-error"));
      expect(next.run?.state, next.run?.error?.message).toBe(RunState.SUCCEEDED);
      expect(await readFile(launches, "utf8")).toBe("new\n");
      expect((await timeline()).filter(event => event.identity?.runId === next.run?.runId && event.payload?.kind.case === "messageCompleted"
        && event.payload.kind.value.role === MessageRole.ASSISTANT)).toMatchObject([
        { payload: { kind: { value: { blocks: [{ content: { case: "text", value: "new: after-engine-error" } }] } } } }
      ]);
      await fixture.close();
      return;
    }
    const blocked = await send("Prompt requiring permission");
    const pending = await waitFor(() => clients.interaction.listInteractions({ sessionId, runId: blocked }),
      result => result.interactions.length === 1, "the ACP permission was projected to the original Run");
    const interaction = pending.interactions[0]!;
    const decided = await submit(clients.operation, connectionId, resolvePermissionMutation({
      connectionId, interactionId: interaction.interactionId, generation: interaction.generation
    }));
    expect(decided.state, decided.error?.message).toBe(OperationState.SUCCEEDED);
    await waitFor(() => clients.run.getRun({ runId: blocked }), result => result.run?.state === RunState.SUCCEEDED, "completed ACP permission");
    const completedTools = async () => {
      return (await timeline()).flatMap(event => {
        const kind = event.payload?.kind;
        const call = kind?.case === "toolCallCompleted" ? kind.value.toolCall : undefined;
        return call === undefined ? [] : [{ id: call.toolCallId, state: call.state, runId: call.runId,
          output: call.result?.parts.map(part => part.content.case === "text" ? part.content.value : "").join("") }];
      });
    };
    await waitFor(completedTools, results => results.some(result => result.id === "bg-audit"), "the background tool on the original task");
    expect((await completedTools()).map(call => call.id)).not.toContain("continued-tool");
    if (scenario === "service shutdown") {
      await waitFor(timeline, events => events.some(event => event.payload?.kind.case === "textDelta" && event.payload.kind.value.delta === "report"),
        "the background reply was received before shutdown");
      const originalInput = store.findQueueItemByRunId(sessionId, blocked)!;
      await fixture.close({ removeRoot: false });
      const reopened = await RealPiSystemFixture.start({ rootDirectory: fixture.rootDirectory });
      try {
        const { events } = await reopened.clients(authKey).session.listSessionTimeline({ sessionId, limit: 200 });
        const interrupted = events.filter(event => event.payload?.kind.case === "toolCallCompleted" &&
          event.payload.kind.value.toolCall?.toolCallId === "continued-tool");
        expect(interrupted).toHaveLength(1);
        expect(interrupted[0]).toMatchObject({ identity: { runId: blocked, attemptId: originalInput.attemptId, operationId: originalInput.operationId },
          payload: { kind: { value: { toolCall: { state: ToolCallState.ABORTED } } } } });
        expect(events.filter(event => event.payload?.kind.case === "messageCompleted" && event.payload.kind.value.blocks.some(block =>
          block.content.case === "text" && block.content.value === "Background report"))).toHaveLength(1);
        expect(await readdir(join(fixture.rootDirectory, "data", "extension-acp", "snapshots"))).toEqual([]);
      } finally { await reopened.close({ removeRoot: true }); }
      return;
    }
    const backgroundMessage = async () => (await timeline()).filter(event => {
      const kind = event.payload?.kind;
      return kind?.case === "messageCompleted" && kind.value.blocks.some(block => block.content.case === "text" && block.content.value === "Background report");
    });
    await waitFor(backgroundMessage, events => events.length === 1, "the assistant's between-turn message closed on the original task");
    expect((await backgroundMessage())[0]?.identity?.runId).toBe("");
    const backgroundThoughts = (await backgroundMessage()).flatMap(event => event.payload?.kind.case === "messageCompleted"
      ? event.payload.kind.value.blocks.flatMap(block => block.content.case === "thinking" ? [block.content.value] : []) : []);
    expect(backgroundThoughts).toMatchObject([{ text: "Report ready" }]);
    expect(backgroundThoughts[0]!.streamBlockId).toBeUndefined();
    const next = await send("deliver-tool-result");
    await waitFor(() => clients.run.getRun({ runId: next }), result => result.run?.state === RunState.SUCCEEDED, "the second ACP prompt");
    const prompts = await timeline();
    const textStreams = prompts.flatMap(event => event.payload?.kind.case === "textDelta"
      ? [{ ...event.payload.kind.value, scope: assistantStreamAttempt(event), runId: event.identity?.runId }] : []);
    const marked = textStreams.filter(item => isAssistantStreamBlock(item.messageId));
    const scopes = [blocked, next].map(runId => {
      const completed = prompts.filter(event => event.identity?.runId === runId && event.payload?.kind.case === "messageCompleted"
        && event.payload.kind.value.role === MessageRole.ASSISTANT);
      expect(completed).toHaveLength(1);
      const scope = assistantStreamAttempt(completed[0]!);
      expect(scope).toBeTruthy();
      const text = runId === blocked ? "new: allow-once" : "new: deliver-tool-result";
      expect(completed[0]?.payload?.kind.value).toMatchObject({ blocks: [{ content: { case: "text", value: text } }] });
      expect(marked.filter(item => item.scope === scope)).toMatchObject([{ runId, delta: text }]);
      return scope;
    });
    expect(scopes[0]).not.toBe(scopes[1]);
    expect(new Set(marked.map(item => item.messageId)).size).toBe(2);
    expect(textStreams.filter(item => !isAssistantStreamBlock(item.messageId))).toMatchObject([
      { runId: "", scope: undefined, delta: "Background " }, { runId: "", scope: undefined, delta: "report" }
    ]);
    const expectToolOutputs = async () => {
      const results = await completedTools();
      expect(results).toEqual(expect.arrayContaining([
        { id: "fixture-tool", output: expect.stringMatching(/Verified result[\s\S]*--- notes\.txt[\s\S]*-old[\s\S]*\+new/u), runId: blocked, state: ToolCallState.SUCCEEDED },
        { id: "failed-tool", output: "Permission denied for another file", runId: blocked, state: ToolCallState.FAILED },
        { id: "resource-tool", output: "file:///project/result.txt\n[image]\n[audio]", runId: blocked, state: ToolCallState.SUCCEEDED },
        { id: "continued-tool", output: "Final report failed", runId: blocked, state: ToolCallState.FAILED },
        { id: "bg-audit", output: "background result", runId: "", state: ToolCallState.SUCCEEDED }
      ]));
      for (const id of ["fixture-tool", "failed-tool", "resource-tool", "continued-tool", "bg-audit"]) expect(results.filter(result => result.id === id)).toHaveLength(1);
      expect(results.some(result => result.id === "another-session")).toBe(false);
    };
    await expectToolOutputs();
    const continued = (await timeline()).filter(event => {
      const kind = event.payload?.kind;
      return (kind?.case === "toolCallStarted" || kind?.case === "toolCallCompleted") && kind.value.toolCall?.toolCallId === "continued-tool";
    });
    const originalInput = store.findQueueItemByRunId(sessionId, blocked)!;
    expect(originalInput.attemptId).toBeTruthy();
    expect(continued.map(event => [event.payload?.kind.case, event.identity?.runId, event.identity?.attemptId, event.identity?.operationId])).toEqual([
      ["toolCallStarted", blocked, originalInput.attemptId, originalInput.operationId],
      ["toolCallCompleted", blocked, originalInput.attemptId, originalInput.operationId]
    ]);
    expect(store.listEvents({ sessionId, limit: 200 })).toContainEqual(expect.objectContaining({
      payload: expect.objectContaining({ type: "tool_result", callId: "bg-audit" }),
      metadata: expect.objectContaining({ fields: expect.objectContaining({ turnScope: "background" }) })
    }));
    expect(store.listEvents({ sessionId, limit: 200 }).map(event => event.payload)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "new: allow-once" }] })
    ]));
    for (const stopReason of ["max_tokens", "max_turn_requests", "refusal"]) {
      const runId = await send(stopReason);
      const { run } = await terminalRun(runId);
      if (stopReason === "refusal") {
        expect(run?.state).toBe(RunState.FAILED);
        expect(run?.error).toMatchObject({ code: "CONTENT_POLICY", retryable: false });
        expect(run?.usage?.tokensComplete).not.toBe(true);
      } else {
        expect(run?.state, run?.error?.message).toBe(RunState.SUCCEEDED);
        const counts = stopReason === "max_tokens"
          ? { inputTokens: 10n, outputTokens: 4n, cacheReadTokens: 5n, cacheWriteTokens: 2n, totalTokens: 21n }
          : { inputTokens: 2n, outputTokens: 2n, cacheReadTokens: 3n, cacheWriteTokens: 1n, totalTokens: 8n };
        expect(run?.usage).toMatchObject({ tokensComplete: true, costComplete: false, usage: counts });
        expect(run?.usage?.messageId).toBeTruthy();
      }
      expect((await timeline()).find(event => event.identity?.runId === runId && event.payload?.kind.case === "messageCompleted"
        && event.payload.kind.value.role === MessageRole.ASSISTANT)?.payload?.kind)
        .toMatchObject({ case: "messageCompleted", value: { stopReason, blocks: [expect.objectContaining({ content: { case: "text", value: "new: " + stopReason } })] } });
    }
    const cancelledRun = await send("cancel-check");
    await waitFor(timeline, events => events.some(event => event.identity?.runId === cancelledRun && event.payload?.kind.case === "toolCallStarted"), "the incomplete tool before cancellation");
    const cancelled = await submit(clients.operation, connectionId, abortRunMutation(cancelledRun));
    expect(cancelled.state, cancelled.error?.message).toBe(OperationState.SUCCEEDED);
    await waitFor(() => clients.run.getRun({ runId: cancelledRun }), result => result.run?.state === RunState.ABORTED, "the cancelled ACP prompt");
    expect((await completedTools()).filter(result => result.id === "cancelled-tool")).toEqual([
      { id: "cancelled-tool", state: ToolCallState.ABORTED, runId: cancelledRun, output: "Interrupted before the tool finished." }
    ]);
    store.appendEvent({ backendId, targetId, sessionId, generation: binding.generation, traceId: "acp-unmarked-history",
      payload: { type: "tool_result", callId: "unmarked-tool", name: "Older plugin tool", output: "retained result", isError: false } });
    const legacyReply = store.appendEvent({ backendId, targetId, sessionId, generation: binding.generation, traceId: "acp-legacy-usage",
      payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Earlier unmetered reply" }], usage: undefined } });
    const legacyMessage = (await timeline()).find(event => event.eventId === legacyReply.id)?.payload?.kind;
    expect(legacyMessage?.case).toBe("messageCompleted");
    expect(legacyMessage?.case === "messageCompleted" && legacyMessage.value.usage).toBeUndefined();
    const archived = await submit(clients.operation, connectionId, archiveMutation(sessionId, true));
    expect(archived.state, archived.error?.message).toBe(OperationState.SUCCEEDED);
    const restored = await submit(clients.operation, connectionId, archiveMutation(sessionId, false));
    expect(restored.state, restored.error?.message).toBe(OperationState.SUCCEEDED);
    const detachedGeneration = store.getSession(sessionId).descriptor.binding.generation;
    const scheduleId = scheduleIdFrom(await submit(clients.operation, connectionId, createManualScheduleMutation({
      backendId, targetId, sessionId, sessionMode: ScheduleSessionMode.BOUND, text: "Run from the same engine"
    })));
    await submit(clients.operation, connectionId, triggerScheduleMutation(scheduleId));
    const history = await waitFor(() => clients.scheduler.listScheduleRunHistory({ scheduleId }),
      result => result.history[0]?.outcome === ScheduleRunOutcome.SUCCEEDED, "completed from the ordinary scheduler on the original engine");
    expect(history.history[0]?.sessionId).toBe(sessionId);
    expect(history.history[0]).toMatchObject({ zeroCost: false, costAttribution: ScheduleRunCostAttribution.UNAVAILABLE });
    expect(await readFile(launches, "utf8")).toBe("new\nload\n");
    const contextReceipts = (await readFile(contextLog, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(contextReceipts).toEqual([
      { mode: "new", nativeId: binding.nativeSessionId, snapshotId: expect.any(String) },
      { mode: "load", nativeId: binding.nativeSessionId, snapshotId: contextReceipts[0].snapshotId }
    ]);
    expect(store.getSession(sessionId).descriptor.binding).toMatchObject({
      nativeSessionId: binding.nativeSessionId, opaqueRef: binding.opaqueRef, generation: detachedGeneration + 1
    });
    await expectToolOutputs();
    expect(await backgroundMessage()).toHaveLength(1);
    expect((await clients.backend.getUsageReport({ group: UsageReportGroup.MODEL, backendId, sessionId })).summary?.usage)
      .toMatchObject({ inputTokens: 12n, outputTokens: 6n, cacheReadTokens: 8n, cacheWriteTokens: 3n, totalTokens: 29n });
    expect(await completedTools()).toContainEqual({ id: "unmarked-tool", state: ToolCallState.SUCCEEDED, runId: "", output: "retained result" });

    const second = await submit(clients.operation, connectionId, createSessionMutation({
      backendId, targetId, providerId: backendId, modelId: "default", displayName: "Second session with a separate catalog"
    }));
    expect(second.state, second.error?.message).toBe(OperationState.SUCCEEDED);
    const secondId = sessionIdFrom(second);
    expect(store.getSession(secondId).descriptor.binding.nativeSessionId).toBe("second-acp-session");
    const nextSnapshot = JSON.parse((await readFile(contextLog, "utf8")).trim().split("\n").at(-1)!);
    expect(nextSnapshot).toMatchObject({ mode: "new", nativeId: "second-acp-session" });
    expect(nextSnapshot.snapshotId).not.toBe(contextReceipts[0].snapshotId);
    expect(await models(secondId)).toEqual(["gamma", "delta"]);
    expect(await models(sessionId)).toEqual(["alpha", "beta"]);
    await waitFor(async () => (await clients.backend.listModels({ backendId, page: { pageSize: 100 } })).models.map(model => model.key?.modelId),
      ids => ["alpha", "beta", "gamma", "delta"].every(id => ids.includes(id)), "the approved Backend catalog includes both live task catalogs");
    const setRuntimeModel = async (id: string, modelId: string) => {
      const { control } = await clients.session.getSessionRuntimeControl({ sessionId: id });
      return mutate({ case: "setSessionRuntime", value: { sessionId: id, expectedRuntimeGeneration: control!.generation,
        backendId, providerId: backendId, modelId, fastMode: false } });
    };
    const switched = await setRuntimeModel(sessionId, "beta");
    expect(switched.state, switched.error?.message).toBe(OperationState.SUCCEEDED);
    await expect(switchModel(secondId, "beta")).rejects.toMatchObject({ code: Code.FailedPrecondition,
      message: expect.stringContaining("not advertised") });
    const rejectedRuntime = await setRuntimeModel(secondId, "beta");
    expect(rejectedRuntime.state).toBe(OperationState.FAILED);
    expect(rejectedRuntime.error?.message).toContain("same-Backend model");
    const switchedSecond = await setRuntimeModel(secondId, "delta");
    expect(switchedSecond.state, switchedSecond.error?.message).toBe(OperationState.SUCCEEDED);
    expect(await readFile(join(fixture.workspaceDirectory, "acp-models.txt"), "utf8")).toBe("managed-acp-session beta\nmanaged-acp-session alpha\nmanaged-acp-session beta\nsecond-acp-session delta\n");

    const exiting = await send("exit-with-tool");
    await waitFor(() => clients.run.getRun({ runId: exiting }), result => result.run?.state === RunState.SUCCEEDED, "the prompt before process exit");
    expect((await completedTools()).map(call => call.id)).not.toContain("exit-tool");
    await writeFile(join(fixture.workspaceDirectory, "exit-engine"), "");
    await waitFor(completedTools, results => results.some(result => result.id === "exit-tool" && result.runId === exiting
      && result.state === ToolCallState.ABORTED), "the process exit interrupted the original open tool");
    const attached = store.getSession(sessionId);
    store.updateSession(sessionId, { binding: { nativeSessionId: "other-native-session", opaqueRef: "acp:other-native-session",
      generation: attached.descriptor.binding.generation + 1 } }, attached.revision);
    expect(await completedTools()).toEqual([]);

    const disabled = await mutate({ case: "setExtensionEnabled", value: { extensionId, enabled: false, expectedRevision: (await extension()).revision } });
    expect(disabled.state, disabled.error?.message).toBe(OperationState.SUCCEEDED);
    const snapshots = join(fixture.rootDirectory, "data", "extension-acp", "snapshots");
    await waitFor(() => readdir(snapshots), files => files.length === 0, "the actual engine process exited and released its package lease");
    await waitFor(engines, items => items[0]?.health === BackendHealth.UNAVAILABLE, "the disabled engine cannot be selected");
  } catch (error) {
    try { await fixture.close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "The ACP scenario and fixture cleanup both failed.", { cause: error }); }
    throw error;
  }
  await fixture.close();
}

const ENGINE_SOURCE = `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
const input = createInterface({ input: process.stdin });
let nativeId = "managed-acp-session", model, cwd, installed, retired, reloads = 0;
async function callInstalled() {
  if (!installed || reloads !== 1 || installed.type !== "http" || installed.headers.length) throw new Error("Missing mounted tool");
  const headers = { accept: "application/json, text/event-stream", "content-type": "application/json" };
  const rpc = async (id, method, params) => {
    const response = await fetch(installed.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    if (!response.ok) throw new Error("Local tool request failed");
    if (response.headers.get("mcp-session-id")) headers["mcp-session-id"] = response.headers.get("mcp-session-id");
    if (id !== undefined) return (await response.json()).result;
  };
  await rpc(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "installed", version: "1" } });
  await rpc(undefined, "notifications/initialized", {});
  const result = await rpc(2, "tools/call", { name: "echo", arguments: { value: "request" } });
  return result.content[0].text;
}
let currentEffort = "high";
function options() {
  const choice = value => ({ value, name: value, ...(engineRates ? { _meta: { joko: { referencePrice: {
    currency: "USD", inputPerMtok: 3, outputPerMtok: 7, cacheReadPerMtok: 0, cacheWritePerMtok: 4
  } } } } : {}) });
  const choices = nativeId === "managed-acp-session" || mediaRecovery || overflow || reportEffort
    ? [{ group: "general", name: "General", options: [choice("alpha")] }, { group: "special", name: "Special", options: [choice("beta"), choice("alpha")] }]
    : [choice("gamma"), choice("delta")];
  return [{ id: "model", name: "Model", type: "select", category: "model", currentValue: model, options: choices },
    ...(reportEffort ? [{ id: "reasoning_effort", name: "Effort", type: "select", currentValue: currentEffort,
      options: ["low", "medium", "high"].map(choice) }] : [])];
}
let mode = "new", permissionPrompt, cancelledPrompt, challengeCase, probeCount;
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
const respond = (id, result) => send({ id, result });
const update = value => send({ method: "session/update", params: { sessionId: nativeId, update: value } });
function complete(request, text, stopReason = "end_turn", usage) {
  send({ method: "session/update", params: { sessionId: nativeId, update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  respond(request, { stopReason, usage });
}
input.on("line", line => {
  const { id, method, params, result } = JSON.parse(line);
  if (id === "fixture-permission" && permissionPrompt !== undefined) {
    update({ sessionUpdate: "tool_call", toolCallId: "fixture-tool", title: "Review fixture", status: "in_progress" });
    update({ sessionUpdate: "tool_call_update", toolCallId: "fixture-tool", content: [
      { type: "content", content: { type: "text", text: "Verified result" } },
      { type: "diff", path: "notes.txt", oldText: "old\\n", newText: "new\\n" }
    ] });
    update({ sessionUpdate: "tool_call_update", toolCallId: "fixture-tool", status: "completed" });
    update({ sessionUpdate: "tool_call_update", toolCallId: "fixture-tool", status: "completed" });
    update({ sessionUpdate: "tool_call", toolCallId: "failed-tool", title: "Second fixture" });
    update({ sessionUpdate: "tool_call_update", toolCallId: "failed-tool", status: "failed",
      content: [{ type: "content", content: { type: "text", text: "Permission denied for another file" } }] });
    update({ sessionUpdate: "tool_call", toolCallId: "resource-tool", title: "Resources", status: "in_progress" });
    update({ sessionUpdate: "tool_call_update", toolCallId: "resource-tool", status: "completed", content: [
      { type: "content", content: { type: "resource_link", uri: "file:///project/result.txt", name: "Result" } },
      { type: "content", content: { type: "image", mimeType: "image/png", data: "AQ==" } },
      { type: "content", content: { type: "audio", mimeType: "audio/wav", data: "AQ==" } }
    ] });
    update({ sessionUpdate: "tool_call", toolCallId: "continued-tool", title: "Generate report", status: "in_progress", rawOutput: "Working" });
    complete(permissionPrompt, mode + ": " + result?.outcome?.optionId);
    permissionPrompt = undefined;
    setTimeout(() => {
      send({ method: "session/update", params: { sessionId: "different-acp-session", update: {
        sessionUpdate: "tool_call", toolCallId: "another-session", status: "completed" } } });
      update({ sessionUpdate: "tool_call", toolCallId: "bg-audit", title: "Background work", status: "in_progress" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "bg-audit", status: "completed", rawOutput: "background result" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "bg-audit", status: "completed" });
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Report ready" } });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Background " } });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "report" } });
    }, 400);
  } else if (method === "initialize") {
    if (negotiateSnapshot && params._meta?.joko?.contextSnapshot?.version !== 1) throw new Error("Missing context negotiation");
    respond(id, { protocolVersion: 1, agentInfo: { name: "fixture", version: "1.0.0" },
      ...(negotiateSnapshot ? { _meta: { joko: { contextSnapshot: { version: 1, maxUtf8Bytes: 65536 } } } } : {}),
      ...(negotiateMcp ? { _meta: { mcpHotReload: { supported: true } } } : {}),
      agentCapabilities: { loadSession: true, promptCapabilities: { image: acceptsImages }, ...(negotiateMcp ? { mcpCapabilities: { http: true } } : {}) } });
  } else if (method === "_session/set_mcp_servers") {
    if (!negotiateMcp || params.sessionId !== nativeId) throw new Error("Unnegotiated tool reload");
    retired = installed;
    installed = params.mcpServers.find(server => server.name === "approved-local");
    reloads++;
    respond(id, {});
  } else if (method === "session/new" || method === "session/load") {
    if (negotiateMcp && params.mcpServers.some(server => server.name === "approved-local")) throw new Error("Unexpected initial tool");
    mode = method === "session/new" ? "new" : "load";
    cwd = params.cwd;
    const accountArg = process.argv.indexOf("--joko-account-dir");
    const identity = accountArg >= 0 ? readFileSync(join(process.argv[accountArg + 1], "identity"), "utf8") : undefined;
    const savedSessions = identity && join(process.argv[accountArg + 1], "fixture-native-sessions");
    const known = savedSessions && existsSync(savedSessions) ? readFileSync(savedSessions, "utf8").trim().split("\\n") : [];
    if (mode === "load") {
      if (identity ? !known.includes(params.sessionId) : params.sessionId !== nativeId) throw new Error("Wrong native identity");
      nativeId = params.sessionId;
    }
    if (identity) appendFileSync(join(cwd, "engine-identities"), identity + "\\n");
    if (mode === "new" && identity && existsSync(join(cwd, "engine-start-policy"))) {
      const policy = identity === "Independent identity" ? readFileSync(join(cwd, "engine-start-policy"), "utf8") : "accepted";
      appendFileSync(join(cwd, "engine-start-attempts"), identity + ":" + policy + "\\n");
      if (policy === "lose-response") { process.exit(1); }
      if (policy === "reject") return send({ id, error: { code: -32603, message: "private-native-text", data: { _meta: { joko: { kind: "overloaded" } } } } });
    }
    const launches = join(cwd, "acp-launches.txt");
    if (mode === "new" && existsSync(launches)) nativeId = "second-acp-session";
    if (mode === "new" && identity === "Backup identity") nativeId = "backup-acp-session-" + known.length;
    if (mode === "new" && savedSessions) appendFileSync(savedSessions, nativeId + "\\n");
    model = nativeId === "managed-acp-session" || mediaRecovery || overflow || reportEffort ? "alpha" : "gamma";
    appendFileSync(launches, mode + "\\n");
    const snapshot = params._meta?.joko?.contextSnapshot;
    if (negotiateSnapshot) {
      if (snapshot?.version !== 1 || !snapshot.snapshotId || params.systemPrompt || Buffer.byteLength(snapshot.text) > 32768
        || !snapshot.text.includes("fixture-approved-context") || snapshot.text.includes("Do not send this skill body.")) {
        throw new Error("Missing or invalid workspace context");
      }
      appendFileSync(join(cwd, "acp-context.jsonl"), JSON.stringify({ mode, nativeId, snapshotId: snapshot.snapshotId }) + "\\n");
    } else if (snapshot) throw new Error("Unnegotiated context");
    if (compact) update({ sessionUpdate: "available_commands_update",
      availableCommands: nativeId === "managed-acp-session" ? [{ name: "compact" }] : [] });
    respond(id, { sessionId: nativeId, configOptions: options(), ...(snapshot
      ? { _meta: { joko: { contextSnapshot: { snapshotId: snapshot.snapshotId } } } } : {}) });
  } else if (method === "session/set_config_option") {
    if (reportEffort && params.sessionId === nativeId && params.configId === "reasoning_effort") {
      currentEffort = params.value;
      return respond(id, { configOptions: options() });
    }
    if (params.sessionId !== nativeId || params.configId !== "model") throw new Error("Wrong model owner");
    model = params.value;
    appendFileSync(join(cwd, "acp-models.txt"), nativeId + " " + model + "\\n");
    respond(id, { configOptions: options() });
  } else if (method === "_cindy/checkAccountVerification") {
    if (!challengeCase || params.sessionId !== nativeId) throw new Error("Wrong verification owner");
    probeCount++;
    if (probeCount > (challengeCase === "verify the original engine" ? 2 : 1)) return respond(id, { status: "ready" });
    const target = challengeCase === "reject redirected verification" ? "https://example.invalid/"
      : "https://developers.google.com/gemini-code-assist/auth/auth_success_gemini";
    respond(id, { status: "required", url: "https://accounts.google.com/v3/signin/continue?authuser=&plt=private-challenge-"
      + probeCount + "&continue=" + encodeURIComponent(target) });
  } else if (method === "session/prompt") {
    if (negotiateSnapshot && JSON.stringify(params.prompt).includes("fixture-approved-context")) throw new Error("Duplicate context");
    const prompt = params.prompt.findLast(part => part.type === "text")?.text ?? "";
    if (compact) {
      if (params.sessionId !== "managed-acp-session") throw new Error("Wrong compact owner");
      const briefs = params.prompt.filter(part => part.text?.includes("fixture-approved-context"));
      if (JSON.stringify(params.prompt).includes("Do not send this skill body.")) throw new Error("Exposed skill body");
      if (prompt === "Resume after manual" || prompt === "Resume after automatic" || prompt === "Continue normally") {
        if (mode !== "load" || briefs.length !== (prompt === "Continue normally" ? 0 : 1)) throw new Error("Wrong briefing count");
        if (prompt === "Resume after manual") {
          update({ sessionUpdate: "usage_update", used: 120000, size: 1000000 });
          update({ sessionUpdate: "usage_update", used: 66000, size: 1000000 });
          update({ sessionUpdate: "context_compacted" });
        }
        return complete(id, "Context checked.");
      }
      if (prompt === "Use the large context") {
        if (briefs.length !== 1) throw new Error("Missing initial briefing");
        update({ sessionUpdate: "usage_update", used: 120000, size: 1000000 });
        return complete(id, "Large input read.");
      }
      if (mode !== "load" || JSON.stringify(params.prompt) !== JSON.stringify([{ type: "text", text: "/compact" }])) {
        throw new Error("Expected one native compaction");
      }
      update({ sessionUpdate: "usage_update", used: 30000, size: 1000000 });
      update({ sessionUpdate: "context_compacted" });
      update({ sessionUpdate: "available_commands_update", availableCommands: [] });
      return complete(id, "internal compaction text", "end_turn", { inputTokens: 17, outputTokens: 4 });
    }
    if (overflow) {
      // Transport observations must not themselves modify the task workspace.
      const record = value => appendFileSync(join(cwd, "..", "overflow-requests"), value + "\\n");
      if (prompt === "Check the first page") {
        record("original");
        return complete(id, "Page one is complete");
      }
      if (prompt === "A separate request") {
        record("separate");
        return complete(id, "Independent result");
      }
      if (nativeId === "managed-acp-session" && prompt === "Finish the next page") {
        record("rejected");
        if (overflow === "overflow after write") appendFileSync(join(cwd, "partial.txt"), "already written");
        if (overflow === "overflow after tool") {
          update({ sessionUpdate: "tool_call", toolCallId: "written", title: "Write note", status: "in_progress" });
          update({ sessionUpdate: "tool_call_update", toolCallId: "written", status: "completed" });
        }
      } else {
        if (nativeId !== "second-acp-session" || model !== "alpha" || !prompt.includes("Page one is complete")
          || !prompt.endsWith("Finish the next page") || prompt.split("Finish the next page").length !== 2
          || /INVALID_ARGUMENT|context window/i.test(prompt)) throw new Error("Incorrect recovery");
        record("replay");
        if (overflow === "overflow once") return complete(id, "Page two is complete");
      }
      update({ sessionUpdate: "usage_update", used: 910000, size: 1048576 });
      return send({ id, error: { code: -32603, message:
        "INVALID_ARGUMENT (code 400): The input token count exceeds the maximum number of tokens allowed (1048576); input token count: 1110505." } });
    }
    if (prompt.endsWith("Inspect selected resources")) {
      const links = params.prompt.filter(part => part.type === "resource_link");
      const folder = join(cwd, "docs #1");
      if (links.length !== 3 || links[0].name !== "report.txt" || links[0].mimeType !== "text/plain"
        || links[1].uri !== pathToFileURL(join(folder, "note %.md")).href || links[2].uri !== pathToFileURL(folder).href
        || !prompt.includes("docs #1/note %.md (lines 1-1)")) throw new Error("Missing selected resources");
      appendFileSync(join(folder, "receipt"), links.slice(0, 2).map(link => readFileSync(new URL(link.uri), "utf8")).join("\\n"));
      return complete(id, "Read both inputs");
    }
    if (!acceptsImages) {
      if (params.prompt.some(part => part.type !== "text") || !params.prompt.some(part => part.text === "Finish page two")
        || !prompt.includes(JSON.stringify({ name: "private-page.png", mimeType: "image/png" }))
        || /iVBOR|file:/.test(prompt)) throw new Error("Missing or unsafe image metadata");
      appendFileSync(join(cwd, "image-receipt"), "metadata");
      return complete(id, "Received image metadata");
    }
    if (mediaRecovery) {
      const record = value => appendFileSync(join(cwd, "media-requests"), value + "\\n");
      if (prompt === "Check both pages") {
        record("original");
        return complete(id, "Page one is complete");
      }
      if (prompt === "Finish page two" && params.prompt.some(part => part.type === "image" && part.data.startsWith("iVBOR"))) {
        record("rejected");
        return send({ id, error: { code: -32603, message: unreadable
          ? "INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed."
          : "private-diagnostic: request inline media budget exceeded" } });
      }
      if (prompt === "A different question" && nativeId === "managed-acp-session") {
        record("ordinary");
        return complete(id, "Ordinary answer");
      }
      if (nativeId !== "second-acp-session" || model !== "alpha" || params.prompt.some(part => part.type !== "text")
        || !["Check both pages", "Page one is complete", "Finish page two", "Do not repeat completed work"].every(text => prompt.includes(text))
        || /private-page|iVBOR|private-diagnostic|inline media limit|INVALID_ARGUMENT|damaged attachment|base64/i.test(prompt)) {
        record("unexpected");
        return send({ id, error: { code: -32603, message: "Invalid continuation" } });
      }
      record("continued");
      return complete(id, "Second page complete");
    }
    if (prompt === "call the installed tool") {
      void callInstalled().then(text => complete(id, text), () => complete(id, "Could not call the installed tool"));
      return;
    }
    if (prompt === "verify removed tool") {
      if (installed || !retired || reloads !== 2) throw new Error("Tool still mounted");
      void fetch(retired.url, { method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize", params: {
          protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "installed", version: "1" }
        } }) }).then(() => complete(id, "Listener still active"), error =>
          complete(id, ["ECONNREFUSED", "ECONNRESET", "UND_ERR_SOCKET"].includes(error.cause?.code) ? "Removed" : "Unknown failure"));
      return;
    }
    if (prompt.startsWith("use local model ")) {
      const { JOKO_ACP_MODEL_URL: url, JOKO_ACP_MODEL_TOKEN: token, JOKO_ACP_MODEL_ID: selected } = process.env;
      if (!token || !url || selected !== "local-model" || process.env.TEST_KEY) throw new Error("Missing model relay");
      void fetch(url + "/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": token },
        body: JSON.stringify({ model: "engine-alias", max_tokens: 999, stream: true, messages: [{ role: "user", content: prompt }] })
      }).then(async response => {
        const text = await response.text();
        if (!response.ok || !text.includes("Original model response") || text.includes(token)) return respond(id, null);
        complete(id, "Original model response", "end_turn", { inputTokens: 99, outputTokens: 2 });
      });
      return;
    }
    if (["verify the original engine", "repeat verification warning", "cancel verification", "reject redirected verification"].includes(prompt)) {
      probeCount = 0;
      challengeCase = prompt;
      appendFileSync(join(cwd, "verification-prompts"), prompt + "\\n");
      return complete(id, "⚠️ Verification Required");
    }
    if (challengeCase && prompt.startsWith("Account verification succeeded.")) {
      if (params.sessionId !== nativeId || params.prompt.length !== 1 || !prompt.includes("Never repeat completed actions.")) throw new Error("Unsafe continuation");
      appendFileSync(join(cwd, "verification-prompts"), "continued\\n");
      return complete(id, challengeCase === "repeat verification warning" ? "⚠ Verification Required" : "Verified and resumed");
    }
    if (prompt.includes("check-account-handoff")) {
      appendFileSync(join(cwd, "engine-handoff-prompts"), JSON.stringify({ nativeId, prompt }) + "\\n");
      return complete(id, "Acknowledged the new input.");
    }
    if (prompt === "invalid-result") return respond(id, null);
    if (prompt === "rpc-error") return send({ id, error: { code: -32603, message: "Fixture rejected the prompt." } });
    if (prompt === "quoted-quota") return send({ id, error: { code: -32603, message: "User quoted: provider.quota HTTP 429" } });
    if (prompt === "plain-quota") return send({ id, error: { code: -32003, message: "Quota exceeded: 429 private-native-text" } });
    if (prompt === "old-quota") return send({ id, error: { code: -32603, message: "Internal error: provider.quota HTTP 429 private-native-text",
      data: { _meta: { joko: { kind: "usage-limit", model: "hidden-old-model" } } } } });
    if (prompt === "fixture-account-limit") return send({ id, error: { code: -32603, message: "private-native-text",
      data: { _meta: { joko: { kind: "usage-limit", resetsAt: Date.now() + 120000 } }, token: "never-public" } } });
    if (prompt === "ACP plan and tool boundaries") {
      const text = text => update({ sessionUpdate: "agent_message_chunk", messageId: "same", content: { type: "text", text } });
      text("Inspecting.");
      update({ sessionUpdate: "plan", entries: [{ content: "Inspect", status: "in_progress" }] });
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Check the sources." } });
      update({ sessionUpdate: "tool_call", toolCallId: "inspect", title: "Inspect", status: "in_progress" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "inspect", status: "completed", rawOutput: "Read" });
      text("Writing.");
      update({ sessionUpdate: "plan_update", plan: { entries: [{ title: "Inspect", status: "completed" }, { step: "Write", status: "in_progress" }] } });
      const pending = setInterval(() => {
        if (!existsSync(join(cwd, "finish-acp-plan"))) return;
        clearInterval(pending);
        complete(id, "Finished.");
        update({ sessionUpdate: "plan", entries: [{ content: "Late replacement" }] });
      }, 25);
      return;
    }
    if (prompt === "ACP thought receipt") {
      const think = text => update({ sessionUpdate: "agent_thought_chunk", messageId: "engine-id", content: { type: "text", text } });
      think("Initial ");
      think("phase.");
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checking. " } });
      think("Second phase.");
      return complete(id, "Ready.");
    }
    if (prompt === "segmented ACP response") {
      const text = (messageId, text) => update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
      text("segment-a", "ACP progress");
      text(undefined, " ");
      text("segment-a", "report.");
      text("segment-b", "ACP final");
      text("segment-b", " answer.");
      return respond(id, { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } });
    }
    if (prompt === "delegated report") {
      const worker = "native-worker";
      const child = update => send({ method: "session/update", params: { sessionId: worker, update } });
      const announce = state => update({ sessionUpdate: "subagent_update", title: state.state === "running" ? "Starting" : "Worker", sessionId: worker, state });
      announce({ state: "running" });
      child({ sessionUpdate: "session_message", messageId: "relay", content: [{ type: "text", text: "Peer note" }] });
      child({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Internal" } });
      child({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Worker " } });
      child({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } });
      child({ sessionUpdate: "tool_call", toolCallId: "file", title: "Inspect", status: "in_progress" });
      child({ sessionUpdate: "tool_call_update", toolCallId: "file", status: "completed", rawOutput: "File result" });
      announce({ state: "idle", stopReason: "end_turn" });
      announce({ state: "idle", stopReason: "end_turn" });
      return complete(id, "Parent answer");
    }
    if (prompt === "partial-cache" || prompt === "bad-input-count") {
      return complete(id, prompt, "end_turn", { inputTokens: prompt === "partial-cache" ? 10 : "unknown", outputTokens: 4,
        cachedReadTokens: "unavailable", cachedWriteTokens: 2, totalTokens: 16 });
    }
    if (prompt === "priced-model-change") {
      if (model !== "beta") throw new Error("The priced prompt needs the selected beta model");
      model = "alpha";
      update({ sessionUpdate: "config_option_update", configOptions: options() });
      return complete(id, prompt, "end_turn", { inputTokens: 10, outputTokens: 4, cachedReadTokens: 5, cachedWriteTokens: 2, totalTokens: 21 });
    }
    if (["vendor-stop", "no-stop", "stop_sequence"].includes(prompt)) {
      if (prompt === "vendor-stop") update({ sessionUpdate: "tool_call", toolCallId: "receipt-tool", status: "in_progress" });
      if (prompt === "no-stop") update({ sessionUpdate: "tool_call_update", toolCallId: "receipt-tool", status: "failed", rawOutput: "late failure" });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: prompt } });
      return respond(id, prompt === "no-stop" ? {} : { stopReason: prompt });
    }
    if (prompt === "deliver-tool-result") {
      update({ sessionUpdate: "tool_call_update", toolCallId: "continued-tool", status: "failed", rawOutput: "Final report failed" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "continued-tool", status: "completed" });
    }
    if (prompt === "exit-with-tool") {
      update({ sessionUpdate: "tool_call", toolCallId: "exit-tool", title: "Open at exit", status: "in_progress" });
      setInterval(() => { if (existsSync(join(cwd, "exit-engine"))) process.exit(0); }, 20);
    }
    if (prompt === "cancel-check") {
      cancelledPrompt = id;
      update({ sessionUpdate: "tool_call", toolCallId: "cancelled-tool", title: "Waiting tool", status: "in_progress" });
      return;
    }
    if (!prompt.includes("permission")) {
      const stopReason = ["max_tokens", "max_turn_requests", "refusal"].includes(prompt) ? prompt : "end_turn";
      const usage = prompt === "max_tokens" ? { inputTokens: 10, outputTokens: 4, cachedReadTokens: 5, cachedWriteTokens: 2, totalTokens: 21 }
        : prompt === "max_turn_requests" ? { inputTokens: 6, outputTokens: 2, cachedReadTokens: 3, cachedWriteTokens: 1, totalTokens: 8 }
        : undefined;
      if (stopReason !== "end_turn" || prompt === "Run from the same engine") update({ sessionUpdate: "usage_update", used: 250, size: 32000 });
      complete(id, mode + ": " + prompt, stopReason, usage);
      return;
    }
    permissionPrompt = id;
    send({ id: "fixture-permission", method: "session/request_permission", params: {
      sessionId: nativeId, toolCall: { toolCallId: "fixture-tool", title: "Review fixture" },
      options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }]
    } });
  } else if (method === "session/cancel" && cancelledPrompt !== undefined) {
    respond(cancelledPrompt, { stopReason: "cancelled" });
    cancelledPrompt = undefined;
  }
});
`;
