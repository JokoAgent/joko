import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { create, fromBinary, toJsonString, type MessageInitShape } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import { BrowserAutomationTarget, SetupBrowserBackendSchema } from "@joko/contracts";
import { BackendMemoryKind, BlobDisposition, CompletePairingResponseSchema, GitSafetyMode, InputPartSchema, ManagedProcessPriority, McpCredentialTarget, McpServerState, McpTransport, ModelPriceCurrency, OperationMutationSchema, OperationState, ProviderApiCompatibility, ProviderKind, RemoteHostAuthenticationMode, RunState, SetupBuiltinTool, SetupProvidersSchema, SetupSettingsOverridesSchema, SetupSshHostsSchema, SubmitOperationRequestSchema, type SubmitOperationRequest } from "@joko/contracts";
import { RuntimeGovernanceSettingsRepository, SubagentModelSettings } from "@joko/orchestrator";
import { CODEX_LIKE_PROFILE, PI_LIKE_PROFILE } from "@joko/testkit";
import { afterEach, expect, it } from "vitest";
import { InstrumentedFakeAdapter, OrchestratorE2eFixture, pairMountedNode, reconnectSavedMountedNode, routeFixtureDiscovery, type PairedClient } from "./fixture.js";
import { createSessionMutation, pauseQueueMutation, queueRunIdFrom, resumeQueueMutation, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";
import { launchSetupMountedBrowser, type SetupMountedBrowser } from "./setup-mounted-browser.js";
import { testTimeoutMs } from "./test-deadlines.js";

type Payload = NonNullable<MessageInitShape<typeof OperationMutationSchema>["payload"]>;
const fixtures: (RealPiSystemFixture | OrchestratorE2eFixture)[] = [];
const auxiliaryRoute = { backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID };
const localCatalog = { featuredIds: [], removedIds: ["qwen35-9b"], patches: {
  "qwen35-4b": { name: "Study model", aliases: ["study"], descriptions: { en: "Selected for the study." } }
} };
const packageModel = { id: "study-package", name: "Study packages", aliases: ["lab weights"], modelRef: "qwen/qwen3.5-4b", variants: [
  { libraryName: "study/model:mlx", minUnifiedMemoryGb: 4, sizeBytes: 2 * 1024 ** 3, appleSiliconOnly: true },
  { libraryName: "study/model:q4", minUnifiedMemoryGb: 4, sizeBytes: 3 * 1024 ** 3 }
], llamacpp: [{ repo: "lab/Study-GGUF", file: "weights/study.Q4.gguf", quantization: "Q4", sizeBytes: 157_299, verifiedAt: "2026-09-25" }] };
const packageCatalog = { featuredIds: [packageModel.id], patches: { "qwen35-4b": { llamacpp: [] } }, additions: [packageModel] };
const sourcePackageCatalog = { ...packageCatalog, additions: [{ ...packageModel, runtimeProfile: "plain",
  evidence: [{ url: "https://example.test/owner-only-evidence", verifiedAt: "2026-09-25", status: "pending" }] }] };
const catalogFile = (node: RealPiSystemFixture) => join(node.application.config.dataDirectory, "model-catalog-overrides.json");
const publicNames = { "openai/gpt-6.2-sol": { name: "Study Sol", description: "Selected for evaluations." },
  "qwen/qwen3.5-4b": { name: "Study four" } };
let browserOwner: SetupMountedBrowser | undefined;

async function launchSettingsBrowser() {
  browserOwner = await launchSetupMountedBrowser(process.env.JOKO_BROWSER_EXECUTABLE!);
  return browserOwner.browser;
}

afterEach(async ({ task }) => {
  const active = browserOwner;
  browserOwner = undefined;
  const pending = new Map<string, string>();
  const closeBrowser = async () => {
    try { await active?.close(phase => { pending.set("Chromium", phase); }); }
    finally { pending.delete("Chromium"); }
  };
  const notice = setTimeout(() => console.warn("Settings migration cleanup is still draining", task.name, [...pending]), 20_000);
  try {
    const results = await Promise.allSettled([
      closeBrowser(),
      ...fixtures.splice(0).map(async (fixture, index) => {
        const label = `fixture ${index + 1} ${fixture.baseUrl}`;
        pending.set(label, "closing");
        try {
          if (fixture instanceof RealPiSystemFixture) {
            await fixture.close({ removeRoot: true, onPhase: phase => { pending.set(label, phase); } });
          } else await fixture.close({ removeRoot: true });
        } finally { pending.delete(label); }
      })
    ]);
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, "Unable to close the settings migration fixtures.");
  } finally { clearTimeout(notice); }
}, Math.max(testTimeoutMs, 45_000));
const change = (actor: PairedClient, payload: Payload, id = randomUUID()) =>
  submit(actor.clients.operation, actor.connectionId, create(OperationMutationSchema, { payload }), id);

it("copies public model display and local catalog sections together and keeps explicit route names, native capabilities and the original receipt", async () => {
  const source = await RealPiSystemFixture.start(); fixtures.push(source);
  const destination = await RealPiSystemFixture.start(); fixtures.push(destination);
  const origin = await source.pair("Public catalog source"), receiver = await destination.pair("Public catalog destination");
  const providerId = "setup-display-provider", routeId = "gpt-6.2-sol", explicitId = "openai/gpt-6.2-sol";
  const endpoint = destination.application.providers!.get("pi", REAL_PI_PROVIDER_ID).provider.baseUrl!;
  const configured = await change(receiver, { case: "upsertProvider", value: { provider: {
    providerId, displayName: "Local catalog probe", enabled: true, kind: ProviderKind.LOCAL_KEYLESS, version: { revision: { value: 0n } },
    runtimes: [{ backendId: "pi", endpoint, keyless: true, apiCompatibility: ProviderApiCompatibility.OPENAI_COMPLETIONS, models: [
      { modelId: routeId, contextWindowTokens: 32_000n, maximumOutputTokens: 4_096n },
      { modelId: explicitId, displayName: "Destination's own model name" }, { modelId: "arbitrary-kimi-k3", displayName: "Private model" }
    ] }]
  } } });
  expect(configured.state, configured.error?.message).toBe(OperationState.SUCCEEDED);
  const routes = async (client: PairedClient) => (await client.clients.backend.listModels({ backendId: "pi", providerId })).models;
  const originalRoutes = await routes(receiver);
  expect(originalRoutes).toHaveLength(3);
  expect(originalRoutes.find(row => row.key?.modelId === routeId)?.displayName).toBe(routeId);
  const runtimes = async (client: PairedClient) => (await client.clients.managedModelRuntime.listManagedModelRuntimes({})).runtimes;
  const originalRuntimes = await runtimes(receiver);
  const privateUrl = "https://example.test/owner-only-public-model-documentation", typedLocal = { featuredIds: [] };
  const original = JSON.stringify({ version: 1, baseModels: { ...publicNames, "openai/gpt-6.2-sol": { ...publicNames["openai/gpt-6.2-sol"],
    officialDocs: privateUrl, contextWindow: 1234 }, "private/model": { name: "Private identity" } }, localModels: typedLocal });
  await writeFile(catalogFile(source), original);
  await expect(source.anonymous.settings.getSetupSettingsOverrides({})).rejects.toMatchObject({ code: Code.Unauthenticated });
  const projected = (await origin.clients.settings.getSetupSettingsOverrides({ includeLocalModelPackages: true })).overrides!;
  expect(projected.partial).toBe(true);
  const group = projected.modelCatalogOverrides!;
  expect(group).toMatchObject({ supportsBaseModelDisplay: true, baseModelsUnavailable: false,
    localModels: { featuredIds: { values: [] } }, baseModels: { entries: Object.entries(publicNames).map(([modelRef, fields]) => ({ modelRef, ...fields })) } });
  expect(group.baseModels?.entries).toHaveLength(2);
  expect(JSON.stringify(group.baseModels)).not.toContain(privateUrl);
  const payload: Payload = { case: "applySetupSettingsGroup", value: { group: { case: "modelCatalogOverrides", value: {
    baseModels: group.baseModels, localModels: group.localModels
  } } } };
  const operationId = randomUUID(), copied = await change(receiver, payload, operationId);
  expect(copied.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 2, retainedFields: 0 } });
  expect(await readFile(catalogFile(source), "utf8")).toBe(original);
  expect(JSON.parse(await readFile(catalogFile(destination), "utf8"))).toEqual({ version: 1, baseModels: publicNames, localModels: typedLocal });
  const inspect = async (client: PairedClient) => {
    const models = await routes(client);
    for (const before of originalRoutes) {
      const current = models.find(row => row.key?.modelId === before.key?.modelId);
      const display = before.key?.modelId === routeId ? { displayName: "Study Sol", description: "Selected for evaluations." }
        : before.key?.modelId === explicitId ? { description: "Selected for evaluations." } : {};
      expect(current).toEqual({ ...before, ...display });
    }
    const catalogs = await runtimes(client);
    expect(catalogs.map(runtime => runtime.runtimeId).sort()).toEqual(["llama-cpp", "ollama"]);
    for (const runtime of catalogs) {
      const row = runtime.catalog.find(entry => entry.catalogId === "qwen35-4b")!;
      const before = originalRuntimes.find(entry => entry.runtimeId === runtime.runtimeId)!.catalog.find(entry => entry.catalogId === row.catalogId)!;
      expect(row).toMatchObject({ displayName: "Study four", modelName: before.modelName, variants: before.variants, sizeBytes: before.sizeBytes });
    }
  };
  await inspect(receiver);
  expect(destination.application.providers!.get("pi", providerId).provider.models.find(row => row.id === routeId)?.name).toBeUndefined();
  await destination.close({ removeRoot: false });
  const reopened = await RealPiSystemFixture.start({ rootDirectory: destination.rootDirectory }); fixtures.push(reopened);
  const recovered = { ...receiver, clients: reopened.clients(receiver.authKey) };
  await inspect(recovered);
  await writeFile(catalogFile(reopened), '{"version":1,"baseModels":{}}');
  expect((await change(recovered, payload, operationId)).result).toEqual(copied.result);
  expect((await recovered.clients.operation.getOperation({ operationId })).operation?.result).toEqual(copied.result);
  expect((await change(recovered, payload)).result?.payload).toMatchObject({ value: { appliedFields: 1, retainedFields: 1 } });
  expect((await routes(recovered)).find(row => row.key?.modelId === routeId)?.displayName).toBe(routeId);
}, 120_000);

it("copies only an explicit catalog image correction and submits its original Pi image after restart", async () => {
  const source = await RealPiSystemFixture.start({ providerSupportsImages: true }); fixtures.push(source);
  const destination = await RealPiSystemFixture.start(); fixtures.push(destination);
  const from = await source.pair("Catalog source owner"), to = await destination.pair("Catalog destination owner");
  const routes = [auxiliaryRoute];
  const inspect = async (actor: PairedClient) => (await actor.clients.backend.getModelImageInputOverride({ routes })).imageInput!;
  const preview = async (actor: PairedClient) => (await actor.clients.settings.getSetupSettingsOverrides({})).overrides?.modelCatalogOverrides;
  const sourceView = await inspect(from), destinationView = await inspect(to);
  expect(sourceView).toMatchObject({ defaultEnabled: true, canConfigure: true }); expect(sourceView.enabled).toBeUndefined();
  expect(destinationView.defaultEnabled).not.toBe(true);
  expect((await preview(from))?.patches).toEqual([]); expect((await preview(to))?.patches).toEqual([]);
  expect((await preview(from))?.patchesCustomized).toBe(false);
  const emptySection: Payload = { case: "applySetupSettingsGroup", value: { group: {
    case: "modelCatalogOverrides", value: { patchesCustomized: true }
  } } };
  expect((await change(from, emptySection)).result?.payload).toMatchObject({ value: { appliedFields: 1, retainedFields: 0 } });
  expect((await preview(from))?.patchesCustomized).toBe(true);
  await expect(source.anonymous.backend.getModelImageInputOverride({ routes })).rejects.toMatchObject({ code: Code.Unauthenticated });
  const observedSource = await inspect(from);
  const edit = { operationId: randomUUID(), routes, expectedRevision: observedSource.revision, expectedSourceRevision: observedSource.sourceRevision,
    choice: { case: "enabled" as const, value: true } };
  await expect(source.anonymous.backend.setModelImageInputOverride(edit)).rejects.toMatchObject({ code: Code.Unauthenticated });
  const saved = await from.clients.backend.setModelImageInputOverride(edit);
  expect(saved.imageInput?.enabled).toBe(true);
  const explicit = await preview(from); expect(explicit?.patches).toHaveLength(1);
  expect(explicit!.patches[0]).toMatchObject({ target: auxiliaryRoute, supportsImageInput: true });
  const group: Payload = { case: "applySetupSettingsGroup", value: { group: { case: "modelCatalogOverrides", value: explicit! } } };
  const originalId = randomUUID(), copied = await change(to, group, originalId);
  expect(copied.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 1, retainedFields: 0 } });
  expect((await change(to, group)).result?.payload).toMatchObject({ value: { appliedFields: 0, retainedFields: 1 } });
  await destination.close({ removeRoot: false });
  const reopened = await RealPiSystemFixture.start({ rootDirectory: destination.rootDirectory }); fixtures.push(reopened);
  const actor = { ...to, clients: reopened.clients(to.authKey) }, observed = await inspect(actor);
  expect(observed.enabled).toBe(true); expect(observed.defaultEnabled).toBe(destinationView.defaultEnabled);
  const sessionId = sessionIdFrom(await submit(actor.clients.operation, actor.connectionId, createSessionMutation({ ...auxiliaryRoute, targetId: "workspace-real-pi" })));
  const generation = (await actor.clients.session.getSession({ sessionId })).session!.nativeBinding!.runtimeGeneration;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const artifact = await reopened.application.artifacts.ingestBytes(png, { fileName: "pixel.png", mimeType: "image/png" });
  const send = sendInputMutation(sessionId, generation, "Read this corrected native image input.");
  if (send.payload.case !== "sendInput") throw new Error("Missing image send input");
  send.payload.value.input!.parts.push(create(InputPartSchema, { content: { case: "image", value: { blob: { blobId: artifact.id,
    mediaType: artifact.mimeType, fileName: "pixel.png", byteSize: BigInt(artifact.byteLength), sha256Hex: artifact.sha256, disposition: BlobDisposition.ATTACHMENT } } } }));
  const runId = queueRunIdFrom(await submit(actor.clients.operation, actor.connectionId, send));
  await expect.poll(async () => (await actor.clients.run.getRun({ runId })).run?.state, { timeout: 30_000 }).toBe(RunState.SUCCEEDED);
  expect(JSON.stringify(reopened.providerRequests[0]?.body)).toContain(`data:image/png;base64,${png.toString("base64")}`);
  const reset = { operationId: randomUUID(), routes, expectedRevision: observed.revision, expectedSourceRevision: observed.sourceRevision,
    choice: { case: "followCatalog" as const, value: true } };
  expect((await actor.clients.backend.setModelImageInputOverride(reset)).imageInput?.enabled).toBeUndefined();
  expect((await preview(actor))?.patches).toEqual([]);
  expect((await preview(actor))?.patchesCustomized).toBe(true);
  const denied = queueRunIdFrom(await submit(actor.clients.operation, actor.connectionId, send));
  await expect.poll(async () => (await actor.clients.run.getRun({ runId: denied })).run, { timeout: 15_000 })
    .toMatchObject({ state: RunState.FAILED, error: { code: "PI_IMAGE_INPUT_UNSUPPORTED" } });
  expect(reopened.providerRequests).toHaveLength(1);
  expect((await change(actor, group, originalId)).result).toEqual(copied.result);
  expect((await preview(actor))?.patches).toEqual([]);
  const before = (await inspect(from));
  const sourceReset = await from.clients.backend.setModelImageInputOverride({ ...reset, operationId: randomUUID(),
    expectedRevision: before.revision, expectedSourceRevision: before.sourceRevision });
  expect(sourceReset.imageInput?.enabled).toBeUndefined();
  await source.close({ removeRoot: false });
  const original = await RealPiSystemFixture.start({ rootDirectory: source.rootDirectory, providerSupportsImages: true }); fixtures.push(original);
  const restored = { ...from, clients: original.clients(from.authKey) };
  expect((await restored.clients.backend.setModelImageInputOverride(edit)).imageInput).toEqual(saved.imageInput);
  await expect(restored.clients.backend.setModelImageInputOverride({ ...edit, choice: { case: "enabled", value: false } }))
    .rejects.toMatchObject({ code: Code.AlreadyExists });
  expect((await preview(restored))?.patches).toEqual([]);
  expect((await change(restored, group)).result?.payload).toMatchObject({ value: { appliedFields: 0, retainedFields: 1 } });
}, 120_000);

it("copies the explicit local catalog into the receiver's Ollama and GGUF listings and restores its original receipt", async () => {
  const source = await RealPiSystemFixture.start(); fixtures.push(source);
  const destination = await RealPiSystemFixture.start(); fixtures.push(destination);
  const from = await source.pair("Source catalog owner"), to = await destination.pair("Destination catalog owner");
  const preview = async (client: PairedClient) => (await client.clients.settings.getSetupSettingsOverrides({})).overrides!;
  const runtimes = async (client: PairedClient) => (await client.clients.managedModelRuntime.listManagedModelRuntimes({})).runtimes;
  expect((await preview(from)).modelCatalogOverrides).toMatchObject({ supportsLocalModels: true, localModelsUnavailable: false });
  const before = await runtimes(to);
  expect(before.map(row => row.runtimeId).sort()).toEqual(["llama-cpp", "ollama"]);
  const original = JSON.stringify({ version: 1, localModels: localCatalog, privateSourceMetadata: "only on source" });
  await writeFile(catalogFile(source), original);
  const incoming = (await preview(from)).modelCatalogOverrides!;
  expect(incoming.localModels).toMatchObject({ featuredIds: { values: [] }, removedIds: { values: ["qwen35-9b"] } });
  expect(JSON.stringify(incoming)).not.toContain("privateSourceMetadata");
  await expect(source.anonymous.managedModelRuntime.listManagedModelRuntimes({})).rejects.toMatchObject({ code: Code.Unauthenticated });
  await writeFile(catalogFile(destination), JSON.stringify({ version: 1, localModels: { additions: [{ id: "unknown-owner-model" }] } }));
  const invalid = await preview(to);
  expect(invalid.partial).toBe(true);
  expect(invalid.modelCatalogOverrides).toMatchObject({ supportsLocalModels: true, localModelsUnavailable: true });
  const group: Payload = { case: "applySetupSettingsGroup", value: { group: { case: "modelCatalogOverrides", value: { localModels: incoming.localModels } } } };
  expect((await change(to, group)).result?.payload).toMatchObject({ value: { appliedFields: 0, retainedFields: 1 } });
  const preserved = { version: 1, destinationMetadata: "owned here" };
  await writeFile(catalogFile(destination), JSON.stringify(preserved));
  const id = randomUUID(), copied = await change(to, group, id);
  expect(copied.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 1, retainedFields: 0 } });
  expect(JSON.parse(await readFile(catalogFile(destination), "utf8"))).toEqual({ ...preserved, localModels: localCatalog });
  expect(await readFile(catalogFile(source), "utf8")).toBe(original);
  const assertRuntimes = async (client: PairedClient) => {
    const now = await runtimes(client);
    for (const runtime of now) {
      expect(runtime.catalog.find(row => row.catalogId === "qwen35-9b")).toBeUndefined();
      expect(runtime.catalog.some(row => row.recommended)).toBe(false);
      const current = runtime.catalog.find(row => row.catalogId === "qwen35-4b")!;
      const bundled = before.find(row => row.runtimeId === runtime.runtimeId)!.catalog.find(row => row.catalogId === current.catalogId)!;
      expect(current).toMatchObject({ displayName: "Study model", aliases: ["study"], descriptions: { en: "Selected for the study." },
        modelName: bundled.modelName, variants: bundled.variants, sizeBytes: bundled.sizeBytes });
      if (runtime.runtimeId === "llama-cpp") expect(current.variants.length).toBeGreaterThan(0);
    }
  };
  await assertRuntimes(from); await assertRuntimes(to);
  await destination.close({ removeRoot: false });
  const reopened = await RealPiSystemFixture.start({ rootDirectory: destination.rootDirectory }); fixtures.push(reopened);
  const recovered = { ...to, clients: reopened.clients(to.authKey) };
  await assertRuntimes(recovered);
  await writeFile(catalogFile(reopened), JSON.stringify({ ...preserved, localModels: {} }));
  expect((await change(recovered, group, id)).result).toEqual(copied.result);
  expect((await recovered.clients.operation.getOperation({ operationId: id })).operation?.result).toEqual(copied.result);
  expect((await change(recovered, group)).result?.payload).toMatchObject({ value: { appliedFields: 0, retainedFields: 1 } });
  expect((await runtimes(recovered)).every(runtime => runtime.catalog.some(row => row.catalogId === "qwen35-9b"))).toBe(true);
}, 120_000);

it("migrates only explicit model packages and preflights the receiving host's exact native tag after restart", async () => {
  const source = await RealPiSystemFixture.start(); fixtures.push(source);
  const destination = await RealPiSystemFixture.start(); fixtures.push(destination);
  const from = await source.pair("Source package owner"), to = await destination.pair("Destination package owner");
  await writeFile(catalogFile(source), JSON.stringify({ version: 1, localModels: sourcePackageCatalog }));
  const legacy = (await from.clients.settings.getSetupSettingsOverrides({})).overrides!;
  expect(legacy.partial).toBe(true);
  expect(legacy.modelCatalogOverrides?.localModelsUnavailable).toBe(true);
  expect(legacy.modelCatalogOverrides?.localModels).toBeUndefined();
  const saved = (await from.clients.settings.getSetupSettingsOverrides({ includeLocalModelPackages: true })).overrides!;
  expect(saved.partial).toBe(true);
  expect(saved.modelCatalogOverrides).toMatchObject({ supportsLocalModelPackages: true, localModelsUnavailable: false,
    localModels: { additions: { entries: [{ modelId: packageModel.id, packages: { modelRef: packageModel.modelRef,
      gguf: { entries: [{ repository: "lab/Study-GGUF", file: "weights/study.Q4.gguf" }] } } }] } } });
  const localModels = saved.modelCatalogOverrides!.localModels!;
  const incoming: Payload = { case: "applySetupSettingsGroup", value: { group: { case: "modelCatalogOverrides", value: { localModels } } } };
  await expect(destination.anonymous.managedModelRuntime.getManagedModelPreflight({ runtimeId: "ollama", catalogId: packageModel.id }))
    .rejects.toMatchObject({ code: Code.Unauthenticated });
  const id = randomUUID(), copied = await change(to, incoming, id);
  expect(copied.result?.payload).toMatchObject({ value: { appliedFields: 1, retainedFields: 0 } });
  expect(JSON.parse(await readFile(catalogFile(destination), "utf8"))).toEqual({ version: 1, localModels: packageCatalog });
  expect(JSON.parse(await readFile(catalogFile(source), "utf8")).localModels).toEqual(sourcePackageCatalog);
  const inspect = async (client: PairedClient) => {
    const api = client.clients.managedModelRuntime;
    const { runtimes } = await api.listManagedModelRuntimes({});
    const ollama = runtimes.find(row => row.runtimeId === "ollama")!, gguf = runtimes.find(row => row.runtimeId === "llama-cpp")!;
    const model = ollama.catalog.find(row => row.catalogId === packageModel.id)!;
    const expected = process.platform === "darwin" && process.arch === "arm64" ? packageModel.variants[0]! : packageModel.variants[1]!;
    expect(model).toMatchObject({ displayName: packageModel.name, modelName: expected.libraryName, sizeBytes: BigInt(expected.sizeBytes), minimumMemoryGb: 4 });
    expect((await api.getManagedModelPreflight({ runtimeId: ollama.runtimeId, catalogId: model.catalogId })).preflight?.requiredDiskBytes)
      .toBe(model.preflight?.requiredDiskBytes);
    expect(gguf.catalog.find(row => row.catalogId === packageModel.id)?.variants).toMatchObject([{
      repositoryModel: { repository: "lab/Study-GGUF", file: "weights/study.Q4.gguf" }, quantization: "Q4", sizeBytes: 157_299n
    }]);
    expect(ollama.catalog.some(row => row.catalogId === "qwen35-4b")).toBe(true);
    expect(gguf.catalog.some(row => row.catalogId === "qwen35-4b")).toBe(false);
    expect(runtimes.flatMap(row => row.transfers)).toEqual([]);
  };
  await inspect(from); await inspect(to);
  await destination.close({ removeRoot: false });
  const reopened = await RealPiSystemFixture.start({ rootDirectory: destination.rootDirectory }); fixtures.push(reopened);
  const recovered = { ...to, clients: reopened.clients(to.authKey) };
  await inspect(recovered);
  await writeFile(catalogFile(reopened), '{"version":1,"localModels":{}}');
  expect((await change(recovered, incoming, id)).result).toEqual(copied.result);
  expect((await recovered.clients.operation.getOperation({ operationId: id })).operation?.result).toEqual(copied.result);
  expect((await change(recovered, incoming)).result?.payload).toMatchObject({ value: { appliedFields: 0, retainedFields: 1 } });
  expect((await recovered.clients.managedModelRuntime.listManagedModelRuntimes({})).runtimes.every(runtime =>
    !runtime.catalog.some(row => row.catalogId === packageModel.id))).toBe(true);
}, 120_000);

it("copies the local silent-stop choice across two paired nodes and reopens its original receipt after a direct edit", async () => {
  const source = await RealPiSystemFixture.start(); fixtures.push(source);
  const destination = await RealPiSystemFixture.start(); fixtures.push(destination);
  const from = await source.pair("Source profile owner"), to = await destination.pair("Destination profile owner");
  const path = (node: RealPiSystemFixture) => join(node.application.config.dataDirectory, "silent-stop-auto-resume-settings.json");
  const inspect = (owner: PairedClient) => owner.clients.settings.getSetupSettingsOverrides({});
  const group = (enabled?: boolean): Payload => ({ case: "applySetupSettingsGroup", value: { group: { case: "silentStopAutoResume", value: { enabled } } } });
  expect((await inspect(to)).overrides?.silentStopAutoResume?.enabled).toBeUndefined();
  await writeFile(path(source), "malformed profile");
  const partial = (await inspect(from)).overrides!;
  expect(partial.partial).toBe(true);
  expect(partial.silentStopAutoResume).toBeUndefined();
  expect(await readFile(path(source), "utf8")).toBe("malformed profile");
  const originalBytes = '{ "enabled": false, "localOnly": "never sent" }';
  await writeFile(path(source), originalBytes);
  const incoming = (await inspect(from)).overrides!.silentStopAutoResume!;
  expect(incoming.enabled).toBe(false);
  expect(JSON.stringify(incoming)).not.toContain("localOnly");
  await expect(source.anonymous.settings.getSetupSettingsOverrides({})).rejects.toMatchObject({ code: Code.Unauthenticated });
  await expect(destination.anonymous.operation.submitOperation({ operationId: randomUUID(), connectionId: to.connectionId,
    mutation: create(OperationMutationSchema, { payload: group(incoming.enabled) }) })).rejects.toMatchObject({ code: Code.Unauthenticated });
  await expect(change(to, group())).rejects.toMatchObject({ code: Code.InvalidArgument });
  await writeFile(path(destination), '{"enabled":true}');
  expect((await change(to, group(false))).result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 0, retainedFields: 1 } });
  await rm(path(destination));
  const id = randomUUID(), copied = await change(to, group(incoming.enabled), id);
  expect(copied.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 1, retainedFields: 0 } });
  expect(JSON.parse(await readFile(path(destination), "utf8"))).toEqual({ enabled: false });
  expect(await readFile(path(source), "utf8")).toBe(originalBytes);
  await destination.close({ removeRoot: false });
  const reopened = await RealPiSystemFixture.start({ rootDirectory: destination.rootDirectory }); fixtures.push(reopened);
  const recovered = { ...to, clients: reopened.clients(to.authKey) };
  expect((await inspect(recovered)).overrides?.silentStopAutoResume?.enabled).toBe(false);
  await writeFile(path(reopened), '{"enabled":true}');
  expect((await change(recovered, group(incoming.enabled), id)).result).toEqual(copied.result);
  expect((await recovered.clients.operation.getOperation({ operationId: id })).operation?.result).toEqual(copied.result);
  expect((await inspect(recovered)).overrides?.silentStopAutoResume?.enabled).toBe(true);
}, 120_000);

it("merges portable settings at admission, preserves explicit defaults, and recovers the original group counts", async () => {
  const node = await RealPiSystemFixture.start(); fixtures.push(node);
  const actor = await node.pair("Migration owner");
  await change(actor, { case: "updateAgentResourceSettings", value: { patch: { processPriority: ManagedProcessPriority.NORMAL } } });
  const group: Payload = { case: "applySetupSettingsGroup", value: { group: {
    case: "agentResource", value: { processPriority: ManagedProcessPriority.LOW, maxConcurrentCommands: 4,
      maxDelegationDepth: 0, capToolchainThreads: false }
  } } };
  const id = randomUUID();
  await expect(node.anonymous.operation.submitOperation({ operationId: id, connectionId: actor.connectionId,
    mutation: create(OperationMutationSchema, { payload: group }) })).rejects.toMatchObject({ code: Code.Unauthenticated });
  const first = await change(actor, group, id);
  expect(first).toMatchObject({ state: OperationState.SUCCEEDED, result: { payload: { case: "setupSettingsGroup", value: { appliedFields: 3, retainedFields: 1 } } } });
  const settings = () => actor.clients.settings.getSettings({}).then(response => response.settings!);
  await expect(node.anonymous.settings.getSetupSettingsOverrides({})).rejects.toMatchObject({ code: Code.Unauthenticated });
  const portable = await actor.clients.settings.getSetupSettingsOverrides({});
  expect(portable.overrides?.agentResource).toEqual((await settings()).setupOverrides?.agentResource);
  expect(portable.overrides?.builtinTools?.entries).toEqual([]);
  expect((await settings()).setupOverrides?.builtinTools?.entries.filter(row => row.productDefaultEnabled === true).map(row => row.tool))
    .toEqual([SetupBuiltinTool.DOCUMENTS, SetupBuiltinTool.SSH, SetupBuiltinTool.COLLABORATION]);
  expect(portable).not.toHaveProperty("settings");
  expect((await settings()).setupOverrides?.agentResource).toMatchObject({ maxConcurrentCommands: 4, maxDelegationDepth: 0,
    processPriority: ManagedProcessPriority.NORMAL, capToolchainThreads: false });
  await change(actor, { case: "updateAgentResourceSettings", value: { patch: { maxConcurrentCommands: 7 } } });
  expect((await change(actor, group, id)).result).toEqual(first.result);
  expect((await actor.clients.operation.getOperation({ operationId: id })).operation?.result).toEqual(first.result);
  expect((await settings()).agentResource?.maxConcurrentCommands).toBe(7);
  expect((await settings()).agentResource?.maxDelegationDepth).toBe(0);
  await change(actor, { case: "updateAgentResourceSettings", value: { patch: { resetAll: true } } });
  expect((await settings()).setupOverrides?.agentResource?.processPriority).toBeUndefined();
  expect((await settings()).setupOverrides?.agentResource?.maxDelegationDepth).toBeUndefined();
  expect((await settings()).agentResource?.maxDelegationDepth).toBe(4);
  expect((await settings()).agentResource?.customized).toBe(false);
}, 90_000);

it("retains the original saved Claude Code preference receipt across restart and leaves the Pi model threshold under its own owner", async () => {
  const node = await RealPiSystemFixture.start(); fixtures.push(node);
  const actor = await node.pair("Compaction owner");
  const read = async (target: PairedClient) => (await target.clients.settings.getSettings({})).settings!;
  const native = async (target: PairedClient) => (await target.clients.backend.getModelWorkingContext({ target: auxiliaryRoute })).context!;
  const set = (pct?: number): Payload => ({ case: "setClaudeCompactionPreference", value: { choice: pct === undefined
    ? { case: "restoreDefault", value: true } : { case: "pct", value: pct } } });
  const group = (pct?: number): Payload => ({ case: "applySetupSettingsGroup", value: { group: {
    case: "compaction", value: { claudeCodeAutoCompactPct: pct } } } });
  expect((await read(actor)).claudeCompactionPreference).toMatchObject({ pct: 90, defaultPct: 90, customized: false });
  await expect(node.anonymous.operation.submitOperation({ operationId: randomUUID(), connectionId: actor.connectionId,
    mutation: create(OperationMutationSchema, { payload: set(72.6) }) })).rejects.toMatchObject({ code: Code.Unauthenticated });
  const observed = await native(actor);
  expect(observed.defaultAutoCompactionThresholdPercent).toBe(75);
  const changed = await actor.clients.backend.setModelWorkingContext({ operationId: randomUUID(), target: auxiliaryRoute, expectedRevision: observed.revision,
    expectedSourceRevision: observed.sourceRevision, autoCompactionThresholdChange: { case: "autoCompactionThresholdPercent", value: 80 } });
  expect(changed.context?.autoCompactionThresholdPercent).toBe(80);
  await change(actor, set(72.6));
  expect((await read(actor)).claudeCompactionPreference).toMatchObject({ pct: 73, customized: true });
  const retained = await change(actor, group(62));
  expect(retained.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 0, retainedFields: 1 } });
  await expect(change(actor, group(30))).rejects.toMatchObject({ code: Code.InvalidArgument });
  await expect(change(actor, group())).rejects.toMatchObject({ code: Code.InvalidArgument });
  await change(actor, set(90));
  expect((await read(actor)).setupOverrides?.compaction?.claudeCodeAutoCompactPct).toBeUndefined();
  const id = randomUUID(), original = await change(actor, group(90), id);
  expect(original.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 1, retainedFields: 0 } });
  expect((await actor.clients.settings.getSetupSettingsOverrides({})).overrides?.compaction).toMatchObject({ claudeCodeAutoCompactPct: 90 });
  await node.close({ removeRoot: false });
  const reopened = await RealPiSystemFixture.start({ rootDirectory: node.rootDirectory }); fixtures.push(reopened);
  const recovered = { ...actor, clients: reopened.clients(actor.authKey) };
  expect((await read(recovered)).claudeCompactionPreference).toMatchObject({ pct: 90, customized: true });
  await change(recovered, set());
  expect((await change(recovered, group(90), id)).result).toEqual(original.result);
  expect((await recovered.clients.operation.getOperation({ operationId: id })).operation?.result).toEqual(original.result);
  expect((await read(recovered)).claudeCompactionPreference).toMatchObject({ pct: 90, customized: false });
  expect(await native(recovered)).toMatchObject({ autoCompactionThresholdPercent: 80, defaultAutoCompactionThresholdPercent: 75 });
}, 120_000);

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

it("applies subscription Fast policy to the next queued prompt, preserves task intent and replays only the original receipt", async () => {
  const backendId = "test-subscription", providerId = "openai", modelId = "text";
  const route = { backendId, providerId }, speeds: (boolean | "ultrafast")[] = [];
  class SubscriptionAdapter extends InstrumentedFakeAdapter {
    override async describe() {
      return { ...await super.describe(), providers: [{ providerId, displayName: "OpenAI", api: "openai-responses",
        accessKind: "subscription" as const, accessProduct: "ChatGPT", authenticationState: "not_required" as const,
        loginMethods: [], supportsLogin: false, supportsLogout: false, supportsModelRefresh: false, supportsRefresh: false }] };
    }
    override async send(...args: Parameters<InstrumentedFakeAdapter["send"]>) {
      const state = await this.inspectSession(node.application.store.getSession(args[1].sessionId).descriptor.binding, args[1]);
      speeds.push(state.fastMode);
      return super.send(...args);
    }
  }
  const node = await OrchestratorE2eFixture.start({
    profiles: [{ ...CODEX_LIKE_PROFILE, id: backendId, models: [{ ...CODEX_LIKE_PROFILE.models[0]!, providerId, modelId, supportsUltrafastMode: true }] }],
    createAdapter: profile => new SubscriptionAdapter(profile),
    createAuxiliaryServices: async store => ({ runtimeGovernance: new RuntimeGovernanceSettingsRepository({ store }) })
  });
  fixtures.push(node);
  const actor = await node.pair("Subscription preference owner");
  const portable = async () => (await actor.clients.settings.getSetupSettingsOverrides({})).overrides?.providerFastPolicy?.entries;
  const models = async () => (await actor.clients.backend.listModels(route)).models;
  const group: Payload = { case: "applySetupSettingsGroup", value: { group: {
    case: "providerFastPolicy", value: { entries: [{ ...route, allowFast: false }] }
  } } };
  const patch: Payload = { case: "updateBackendSettings", value: { patch: { backendId, providerFastPolicy: { ...route, allowFast: true } } } };
  await expect(node.anonymous.operation.submitOperation({ operationId: randomUUID(), connectionId: actor.connectionId,
    mutation: create(OperationMutationSchema, { payload: group }) })).rejects.toMatchObject({ code: Code.Unauthenticated });
  await expect(change(actor, { case: "updateBackendSettings", value: { patch: { ...patch.value.patch, enabled: true } } }))
    .rejects.toMatchObject({ code: Code.InvalidArgument });
  const inherited = await portable();
  expect(inherited).toMatchObject([route]);
  expect(inherited![0]!.allowFast).toBeUndefined();
  expect(await models()).toMatchObject([{ supportsFastMode: true, supportsUltrafastMode: true }]);
  const start = (fastMode: boolean) => submit(actor.clients.operation, actor.connectionId,
    createSessionMutation({ ...route, modelId, targetId: node.targets.get(backendId)!, fastMode }));
  const sessionId = sessionIdFrom(await start(true));
  const control = async () => (await actor.clients.queue.getQueueControl({ sessionId })).queueControl!;
  await submit(actor.clients.operation, actor.connectionId, pauseQueueMutation(await control()));
  const send = async (id: string, text: string) => {
    const generation = (await actor.clients.session.getSession({ sessionId: id })).session!.nativeBinding!.runtimeGeneration;
    return queueRunIdFrom(await submit(actor.clients.operation, actor.connectionId, sendInputMutation(id, generation, text)));
  };
  const completed = (runId: string) => expect.poll(async () => (await actor.clients.run.getRun({ runId })).run?.state,
    { timeout: 15_000 }).toBe(RunState.SUCCEEDED);
  const first = await send(sessionId, "Already queued");
  const id = randomUUID(), original = await change(actor, group, id);
  expect(original.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 1, retainedFields: 0 } });
  expect(await portable()).toMatchObject([{ ...route, allowFast: false }]);
  expect(await models()).toMatchObject([{ supportsFastMode: false, supportsUltrafastMode: false }]);
  expect(await start(true)).toMatchObject({ state: OperationState.FAILED, error: { code: "FAST_MODE_MODEL_UNSUPPORTED" } });
  expect(speeds).toEqual([]);
  await submit(actor.clients.operation, actor.connectionId, resumeQueueMutation(await control()));
  await completed(first);
  expect(speeds).toEqual([false]);
  expect(node.application.store.getSession(sessionId).descriptor.fastMode).toBe(true);
  const slow = sessionIdFrom(await start(false));
  expect((await change(actor, patch)).state).toBe(OperationState.SUCCEEDED);
  expect((await change(actor, group, id)).result?.payload).toEqual(original.result?.payload);
  expect((await change(actor, group)).result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 0, retainedFields: 1 } });
  expect(await portable()).toMatchObject([{ ...route, allowFast: true }]);
  await completed(await send(sessionId, "Restored task choice"));
  await completed(await send(slow, "Keep standard speed"));
  expect(speeds).toEqual([false, true, false]);
});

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

mounted("imports shared global Skills from the reviewed node and retains the receiving choice after restart", { timeout: 180_000 }, async () => {
  const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR!;
  let destination = await RealPiSystemFixture.start({ webDirectory });
  fixtures.push(destination);
  const source = await RealPiSystemFixture.start({ corsOrigins: [destination.baseUrl] }); fixtures.push(source);
  const from = await source.pair("Shared Skills source");
  let receiver = await destination.pair("Shared Skills recipient");
  const localChoice = async () => (await receiver.clients.settings.getSetupSettingsOverrides({})).overrides?.sharedGlobalSkills;
  expect((await localChoice())?.enabled).toBeUndefined();
  await expect(source.anonymous.settings.getSetupSettingsOverrides({})).rejects.toMatchObject({ code: Code.Unauthenticated });
  const enabled = await change(from, { case: "setSharedGlobalSkills", value: { choice: { case: "enabled", value: true } } });
  expect(enabled.state, enabled.error?.message).toBe(OperationState.SUCCEEDED);

  const browser = await launchSettingsBrowser();
  const context = await browser.newContext();
  await routeFixtureDiscovery(context, destination.baseUrl);
  const page = await context.newPage();
  const settingsUrl = destination.baseUrl + "/#/settings/general";
  await page.goto(destination.baseUrl + "/#/tasks");
  await pairMountedNode(page, source, "Source for shared Skills");
  await page.getByRole("button", { name: "Disconnect", exact: true }).click({ timeout: 20_000 });
  const paired = page.waitForResponse(reply => reply.url() === destination.baseUrl + "/joko.v1.ConnectionService/CompletePairing"
    && reply.request().method() === "POST");
  await pairMountedNode(page, destination, "Receiving shared Skills");
  const pairing = fromBinary(CompletePairingResponseSchema, await (await paired).body()).result!;
  await page.goto(settingsUrl);
  const migration = page.locator("section.settings-card").filter({ has: page.getByRole("heading", { name: "Migrate settings", exact: true }) });
  await migration.getByRole("combobox").selectOption({ index: 1 });
  await migration.getByRole("button", { name: "Preview source settings" }).click();
  await migration.getByRole("checkbox", { name: "Shared Global Skills", exact: true }).check();
  expect((await localChoice())?.enabled).toBeUndefined();
  const request = page.waitForRequest(candidate => {
    if (candidate.url() !== destination.baseUrl + "/joko.v1.OperationService/SubmitOperation") return false;
    const bytes = candidate.postDataBuffer();
    const mutation = bytes && fromBinary(SubmitOperationRequestSchema, bytes).mutation?.payload;
    return mutation?.case === "applySetupSettingsGroup" && mutation.value.group.case === "sharedGlobalSkills";
  });
  await migration.getByRole("button", { name: "Apply selected groups" }).click();
  await migration.getByText(/Shared Global Skills.*1 copied.*0 kept/u).waitFor();
  const original = fromBinary(SubmitOperationRequestSchema, (await request).postDataBuffer()!);
  expect((await localChoice())?.enabled).toBe(true);
  const toggle = page.getByRole("switch", { name: "Share Across Backends" });
  await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("true");
  await toggle.click();
  await expect.poll(async () => (await localChoice())?.enabled).toBe(false);

  const { rootDirectory } = destination;
  const port = Number(new URL(destination.baseUrl).port);
  await page.goto("about:blank");
  await destination.close({ removeRoot: false });
  fixtures.splice(fixtures.indexOf(destination), 1);
  destination = await RealPiSystemFixture.start({ rootDirectory, port, webDirectory }); fixtures.push(destination);
  receiver = { ...receiver, clients: destination.clients(receiver.authKey) };
  await page.goto(settingsUrl);
  await reconnectSavedMountedNode(page, destination.baseUrl);
  await page.goto(settingsUrl);
  await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("false");
  const replay = await submit(destination.clients(pairing.authKey).operation, original.connectionId, original.mutation!, original.operationId);
  expect(replay.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 1, retainedFields: 0 } });
  expect((await localChoice())?.enabled).toBe(false);
  const retained = await change(receiver, { case: "applySetupSettingsGroup", value: { group: {
    case: "sharedGlobalSkills", value: { enabled: true }
  } } });
  expect(retained.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 0, retainedFields: 1 } });
  expect((await localChoice())?.enabled).toBe(false);
});

mounted("opens the receiving messaging settings only for source configured channel types that still need credentials", { timeout: 90_000 }, async () => {
  const destination = await RealPiSystemFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR }); fixtures.push(destination);
  const source = await RealPiSystemFixture.start({ corsOrigins: [destination.baseUrl] }); fixtures.push(source);
  const [owner, receiver] = await Promise.all([source.pair("Source messaging owner"), destination.pair("Receiving messaging owner")]);
  const secret = "setup-fixture-bot-secret", privateAccount = "source-private-account";
  const configure = async (node: RealPiSystemFixture, channel: "discord" | "slack") => {
    const vault = node.application.credentials!, store = node.application.store;
    const ticket = vault.createUploadTicket({ kind: "api_key" });
    vault.upload(ticket.credentialUploadTicketId, secret);
    const credential = await vault.commitUpload({ credentialUploadTicketId: ticket.credentialUploadTicketId,
      credentialReferenceId: "source-private-reference-" + channel, displayName: "Private credential", kind: "api_key" });
    const original = store.createMessagingConnection({ channel, configuration: {}, ownerProviderUserId: privateAccount });
    store.replaceMessagingCredential({ connectionId: original.id, expectedRevision: original.revision, expectedGeneration: original.generation,
      credentialReferenceId: credential.credentialReferenceId, credentialGeneration: credential.generation, enable: false });
  };
  await configure(source, "discord"); await configure(source, "slack"); await configure(destination, "slack");
  source.application.store.createMessagingConnection({ channel: "telegram", configuration: {} });
  const facts = (await owner.clients.settings.getSetupSettingsOverrides({ inspectComputer: true }));
  expect(facts.hasSetupItems).toBe(true);
  expect(facts.overrides!.credentialHints).toMatchObject({ messagingChannels: ["discord", "slack"] });
  const body = JSON.stringify(facts.overrides!.credentialHints);
  for (const hidden of [secret, privateAccount, "source-private-reference"]) expect(body).not.toContain(hidden);
  expect((await receiver.clients.settings.getSettings({})).settings?.setupOverrides?.credentialHints).toBeUndefined();
  const browser = await launchSettingsBrowser();
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 900 } });
  await routeFixtureDiscovery(context, destination.baseUrl);
  const page = await context.newPage(); await page.goto(destination.baseUrl + "/#/tasks");
  await pairMountedNode(page, source, "Source for messaging setup");
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await pairMountedNode(page, destination, "Receiving messaging setup");
  await page.goto(destination.baseUrl + "/#/settings/general");
  const settings = page.locator("section.settings-card").filter({ has: page.getByRole("heading", { name: "Migrate settings", exact: true }) });
  await settings.getByRole("combobox").selectOption({ index: 1 });
  await settings.getByRole("button", { name: "Preview source settings" }).click();
  const checklist = settings.getByRole("region", { name: "Credentials to set up" });
  await checklist.getByText("Discord · Connect the messaging channel", { exact: true }).waitFor();
  expect(await checklist.getByText(/Slack|Telegram/u).count()).toBe(0);
  await checklist.getByRole("button", { name: "Open Messaging", exact: true }).click();
  await expect.poll(() => new URL(page.url()).hash).toBe("#/settings/messaging");
  expect(destination.application.store.listMessagingConnections().map(row => row.channel)).toEqual(["slack"]);
});

mounted("opens the receiving Android automation settings without transferring the original ADB configuration", { timeout: 90_000 }, async () => {
  const destination = await RealPiSystemFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR }); fixtures.push(destination);
  const source = await RealPiSystemFixture.start({ corsOrigins: [destination.baseUrl] }); fixtures.push(source);
  const from = await source.pair("Source Android settings owner"), to = await destination.pair("Receiving Android settings owner");
  const removed = await change(from, { case: "deleteProvider", value: { providerId: REAL_PI_PROVIDER_ID } });
  expect(removed.state).toBe(OperationState.SUCCEEDED);
  const original = { defaultDeviceSerial: "private-source-android-serial", adbPathOverride: join(source.rootDirectory, "private-adb") };
  source.application.store.setSetting("service", "orchestrator", "settings.automation.android", { format: 1, enabled: true, ...original });
  const portable = await from.clients.settings.getSetupSettingsOverrides({ inspectComputer: true });
  expect(portable).toMatchObject({ hasSetupItems: true, overrides: { androidAutomationEnabled: true } });
  const body = toJsonString(SetupSettingsOverridesSchema, portable.overrides!);
  expect(body).not.toContain(original.defaultDeviceSerial);
  expect(body).not.toContain("private-adb");
  expect((await from.clients.settings.getSettings({})).settings?.setupOverrides?.androidAutomationEnabled).toBeUndefined();
  expect((await to.clients.settings.getSetupSettingsOverrides({})).overrides?.androidAutomationEnabled).toBe(false);
  await expect(source.anonymous.settings.getSetupSettingsOverrides({})).rejects.toMatchObject({ code: Code.Unauthenticated });

  const browser = await launchSettingsBrowser();
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 900 } });
  await routeFixtureDiscovery(context, destination.baseUrl);
  const page = await context.newPage(); await page.goto(destination.baseUrl + "/#/tasks");
  await pairMountedNode(page, source, "Existing Android setup");
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await pairMountedNode(page, destination, "Receiving Android setup");
  await page.goto(destination.baseUrl + "/#/settings/general");
  const settings = page.locator("section.settings-card").filter({ has: page.getByRole("heading", { name: "Migrate settings", exact: true }) });
  await settings.getByRole("combobox").selectOption({ index: 1 });
  await settings.getByRole("button", { name: "Preview source settings", exact: true }).click();
  const checklist = settings.getByRole("region", { name: "Permissions to review on this computer" });
  await checklist.getByRole("listitem").filter({ hasText: "Android automation" }).waitFor();
  const previewText = await settings.innerText();
  expect(previewText).not.toContain(original.defaultDeviceSerial);
  expect(previewText).not.toContain("private-adb");
  await checklist.getByRole("button", { name: "Open Automation", exact: true }).click();
  await expect.poll(() => new URL(page.url()).hash).toBe("#/settings/automation");
  const toggle = page.getByRole("switch", { name: "Android automation", exact: true });
  await toggle.waitFor();
  expect(await toggle.getAttribute("aria-checked")).toBe("false");
  expect(destination.application.androidAutomation!.configuration()).toEqual({});
  expect(source.application.androidAutomation!.configuration()).toEqual(original);
});

mounted("previews public SSH host identity from a paired source and opens the receiving Remote Hosts settings", { timeout: 90_000 }, async () => {
  const destination = await RealPiSystemFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR }); fixtures.push(destination);
  const source = await RealPiSystemFixture.start({ corsOrigins: [destination.baseUrl] }); fixtures.push(source);
  const [from, to] = await Promise.all([source.pair("Source SSH owner"), destination.pair("Receiving SSH owner")]);
  const targetId = "workspace-real-pi", savedKeyId = "private-source-key";
  const hostFingerprint = "SHA256:" + "A".repeat(43), clientFingerprint = "SHA256:" + "B".repeat(43);
  const hostname = "build.example.test", user = "builder", port = 2222, hostId = "verified-host";
  const add = (id: string, address: string, nodeKey?: { id: string; expectedFingerprint: string }) =>
    from.clients.remoteHost.createRemoteHost({ targetId, hostId: id, hostname: address, user, port, requestId: randomUUID(),
      authenticationMode: nodeKey ? RemoteHostAuthenticationMode.NODE_KEY : RemoteHostAuthenticationMode.SYSTEM_AGENT, nodeKey });
  const saved = (await add(hostId, hostname, { id: savedKeyId, expectedFingerprint: clientFingerprint })).host!;
  const trusted = source.application.store.pinRemoteHostTrust({ ownerId: source.application.serverId, targetId, id: hostId,
    expectedRevision: saved.revision!.value, algorithm: "ssh-ed25519", fingerprint: hostFingerprint });
  await add("unverified-host", "unverified.example.test");
  await add("local-machine", "127.0.0.2");
  await add("mapped-loopback", "::ffff:127.0.0.1");
  const sourceOverrides = (await from.clients.settings.getSetupSettingsOverrides({ inspectComputer: true }));
  expect(sourceOverrides.hasSetupItems).toBe(true);
  const hosts = sourceOverrides.overrides!.sshHosts!;
  expect(hosts.entries).toHaveLength(2);
  expect(hosts.entries.find(entry => entry.hostId === hostId)).toMatchObject({ sourceTargetId: targetId, backendId: "pi",
    hostname, user, port, hostKeyAlgorithm: "ssh-ed25519", hostKeyFingerprint: hostFingerprint, sourceHostRevision: { value: trusted.revision } });
  expect(hosts.entries.find(entry => entry.hostId === "unverified-host")?.hostKeyFingerprint).toBe("");
  const projection = toJsonString(SetupSshHostsSchema, hosts);
  for (const hidden of [savedKeyId, clientFingerprint, "127.0.0.2", "mapped-loopback", source.workspaceDirectory]) expect(projection).not.toContain(hidden);
  expect((await from.clients.settings.getSettings({})).settings?.setupOverrides?.sshHosts).toBeUndefined();
  await expect(source.anonymous.settings.getSetupSettingsOverrides({})).rejects.toMatchObject({ code: Code.Unauthenticated });

  const browser = await launchSettingsBrowser();
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 900 } });
  await routeFixtureDiscovery(context, destination.baseUrl);
  const page = await context.newPage(); await page.goto(destination.baseUrl + "/#/tasks");
  await pairMountedNode(page, source, "Source for SSH setup");
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await pairMountedNode(page, destination, "Receiving SSH setup");
  await page.goto(destination.baseUrl + "/#/settings/general");
  const settings = page.locator("section.settings-card").filter({ has: page.getByRole("heading", { name: "Migrate settings", exact: true }) });
  await settings.getByRole("combobox").selectOption({ index: 1 });
  await settings.getByRole("button", { name: "Preview source settings" }).click();
  const preview = settings.getByRole("region", { name: "SSH hosts" });
  await preview.getByText(/^verified-host ·/).click();
  await preview.getByText("builder@build.example.test", { exact: true }).waitFor();
  await preview.getByText(hostFingerprint, { exact: false }).waitFor();
  await preview.getByText(/^unverified-host ·/).click();
  await preview.getByText("Confirm the host fingerprint before connecting.").waitFor();
  await preview.getByRole("button", { name: "Use this host in Remote Hosts" }).click();
  await page.getByRole("heading", { name: "Remote Hosts", exact: true }).waitFor();
  expect(new URL(page.url()).hash).toBe("#/settings/connections/remoteHosts");
  await page.getByRole("button", { name: "Review receiving connection" }).click();
  const editor = page.getByRole("dialog");
  expect(await editor.getByLabel("Hostname", { exact: true }).inputValue()).toBe(hostname);
  expect(await editor.getByLabel("Hostname", { exact: true }).getAttribute("readonly")).not.toBeNull();
  await editor.getByText(hostFingerprint, { exact: false }).waitFor();
  expect(await editor.getByRole("button", { name: "Trust fingerprint and save host" }).isDisabled()).toBe(true);
  expect((await to.clients.remoteHost.listRemoteHosts({ targetId })).hosts).toHaveLength(0);
});

mounted("imports a reviewed custom Provider through normal creation, preserving local identities and its account-free receipt", { timeout: 180_000 }, async () => {
  const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR!;
  let destination = await RealPiSystemFixture.start({ webDirectory }); fixtures.push(destination);
  const source = await RealPiSystemFixture.start({ corsOrigins: [destination.baseUrl] }); fixtures.push(source);
  const [from, to] = await Promise.all([source.pair("Source Provider owner"), destination.pair("Receiving Provider owner")]);
  const credentials = source.application.credentials!;
  const secret = "setup-fixture-value-source-only", referenceId = "setup-owner-credential";
  const ticket = credentials.createUploadTicket({ kind: "api_key" });
  credentials.upload(ticket.credentialUploadTicketId, secret);
  await credentials.commitUpload({ credentialUploadTicketId: ticket.credentialUploadTicketId, credentialReferenceId: referenceId, displayName: "Original credential", kind: "api_key" });
  type Configuration = NonNullable<Extract<Payload, { case: "upsertProvider" }>["value"]["provider"]>;
  const configuration = (providerId: string, displayName: string, endpoint: string): Configuration => ({
    providerId, displayName, enabled: false, kind: ProviderKind.CUSTOM_ENDPOINT, version: { revision: { value: 0n } },
    runtimes: [{ backendId: "pi", apiCompatibility: ProviderApiCompatibility.OPENAI_COMPLETIONS, endpoint,
      models: [{ modelId: "reviewed-model", displayName: "Reviewed model", contextWindowTokens: 32_000n, maximumOutputTokens: 4_096n }] }]
  });
  const endpoint = "https://provider.example.test/v1", runtimeCatalog = "https://provider.example.test/catalog";
  const original = configuration("reviewed-provider", "Reviewed remote model provider", endpoint + "?tenant=source-only-tenant");
  original.enabled = true;
  Object.assign(original.runtimes![0]!, { apiKeyEnvironment: "JOKO_SOURCE_ONLY_KEY", credentialOrigin: new URL(endpoint).origin,
    credentialReferenceId: referenceId, modelsEndpoint: runtimeCatalog,
    headers: [{ headerName: "X-Original-Header", environmentName: "JOKO_SOURCE_ONLY_HEADER", credentialReferenceId: referenceId }] });
  Object.assign(original.runtimes![0]!.models![0]!, { endpoint: "https://provider.example.test/particular-model" });
  const set = (actor: PairedClient, provider: Configuration, createOnly = false) => change(actor, { case: "upsertProvider", value: { provider, createOnly } });
  expect((await set(from, original)).state).toBe(OperationState.SUCCEEDED);
  const headerOnly = configuration("header-only-provider", "Remote model with custom headers", endpoint);
  headerOnly.enabled = true;
  Object.assign(headerOnly.runtimes![0]!, { keyless: true,
    headers: [{ headerName: "X-Original-Header", environmentName: "JOKO_SOURCE_ONLY_HEADER" }] });
  expect((await set(from, headerOnly)).state).toBe(OperationState.SUCCEEDED);
  expect((await set(from, configuration("retained-provider", "Source copy of local choice", "https://source.example.test/v1"))).state).toBe(OperationState.SUCCEEDED);
  expect((await set(to, configuration("retained-provider", "Original receiving provider", "https://receiver.example.test/v1"))).state).toBe(OperationState.SUCCEEDED);
  expect((await set(from, configuration("source-workstation-model", "Source workstation model", "http://127.0.0.1:65300/v1"))).state).toBe(OperationState.SUCCEEDED);
  const snapshot = (await from.clients.settings.getSetupSettingsOverrides({})).overrides?.customProviders!;
  expect(snapshot.entries.find(row => row.configuration?.providerId === original.providerId)).toMatchObject({
    credentialsRequired: true, addressChanged: true, configuration: { enabled: true, runtimes: [{ endpoint, modelsEndpoint: runtimeCatalog,
      apiKeyEnvironment: "", credentialReferenceId: "", credentialOrigin: "", headers: [], models: original.runtimes![0]!.models }] }
  });
  expect(snapshot.entries.find(row => row.configuration?.providerId === "source-workstation-model")).toMatchObject({ localOnly: true, configuration: { runtimes: [] } });
  expect(snapshot.entries.find(row => row.configuration?.providerId === headerOnly.providerId)).toMatchObject({
    credentialsRequired: true, addressChanged: false,
    configuration: { enabled: true, runtimes: [{ keyless: true, headers: [] }] }
  });
  const projected = toJsonString(SetupProvidersSchema, snapshot);
  for (const hidden of [referenceId, secret, "source-only-tenant", "X-Original-Header", "JOKO_SOURCE_ONLY_KEY", "65300"]) expect(projected).not.toContain(hidden);

  const browser = await launchSettingsBrowser();
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 900 } });
  await routeFixtureDiscovery(context, destination.baseUrl);
  const page = await context.newPage(); await page.goto(destination.baseUrl + "/#/tasks");
  await pairMountedNode(page, source, "Source for Provider setup");
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  const paired = page.waitForResponse(reply => reply.url() === destination.baseUrl + "/joko.v1.ConnectionService/CompletePairing"
    && reply.request().method() === "POST");
  await pairMountedNode(page, destination, "Receiving Provider setup");
  const browserPair = fromBinary(CompletePairingResponseSchema, await (await paired).body()).result!;
  const seen: SubmitOperationRequest[] = [], submitPath = destination.baseUrl + "/joko.v1.OperationService/SubmitOperation",
    readPath = destination.baseUrl + "/joko.v1.OperationService/GetOperation";
  await page.route(submitPath, async route => {
    const bytes = route.request().postDataBuffer();
    if (!bytes) return route.continue();
    const operation = fromBinary(SubmitOperationRequestSchema, bytes);
    if (operation.mutation?.payload.case !== "upsertProvider") return route.continue();
    seen.push(operation); await route.fetch(); await route.abort("failed");
  });
  await page.route(readPath, route => route.abort("failed"));
  await page.goto(destination.baseUrl + "/#/settings/general");
  const settings = page.locator("section.settings-card").filter({ has: page.getByRole("heading", { name: "Migrate settings", exact: true }) });
  await settings.getByRole("combobox").selectOption({ index: 1 });
  await settings.getByRole("button", { name: "Preview source settings" }).click();
  const providers = settings.getByRole("region", { name: "Custom providers" });
  await providers.locator("article").filter({ hasText: "Source copy of local choice" }).getByText("Already configured on this node.").waitFor();
  await providers.locator("article").filter({ hasText: "Source workstation model" }).getByText(/Configure this local model/).waitFor();
  await providers.locator("article").filter({ hasText: headerOnly.displayName }).getByRole("button", { name: "Review provider" }).click();
  await providers.locator("fieldset").getByText(/will stay off until you enter credentials/).waitFor();
  await providers.locator("fieldset").getByRole("button", { name: "Cancel", exact: true }).click();
  await providers.locator("article").filter({ hasText: original.displayName }).getByRole("button", { name: "Review provider" }).click();
  const review = providers.locator("fieldset");
  await review.getByText(endpoint, { exact: true }).waitFor();
  await review.getByText("https://provider.example.test/particular-model", { exact: true }).waitFor();
  await review.getByText(/will stay off until you enter credentials/).waitFor();
  expect(seen).toHaveLength(0);
  await review.getByRole("button", { name: "Add provider" }).click();
  await providers.getByRole("button", { name: "Check original receipt" }).waitFor();
  await expect.poll(() => seen.length, { timeout: 15_000 }).toBe(1);
  await expect.poll(() => destination.application.store.findOperation(seen[0]!.operationId)?.status, { timeout: 20_000 }).toBe("completed");
  const recorded = (await destination.clients(browserPair.authKey).operation.getOperation({ operationId: seen[0]!.operationId })).operation!;
  expect(recorded.state, recorded.error?.message).toBe(OperationState.SUCCEEDED);
  expect(recorded.mutation?.payload).toMatchObject({ case: "upsertProvider", value: { createOnly: true, provider: { providerId: original.providerId,
    enabled: false, version: { revision: { value: 0n } }, runtimes: [{ backendId: "pi", endpoint, credentialReferenceId: "", headers: [] }] } } });
  expect(recorded.result?.payload).toMatchObject({ case: "acknowledgement", value: { accepted: true } });
  expect((await set(to, configuration("retained-provider", "Unwanted replacement", "https://wrong.example.test/v1"), true)).state).toBe(OperationState.FAILED);

  await page.unroute(submitPath); await page.unroute(readPath); await page.goto("about:blank");
  const rootDirectory = destination.rootDirectory, port = Number(new URL(destination.baseUrl).port);
  await destination.close({ removeRoot: false });
  destination = await RealPiSystemFixture.start({ rootDirectory, port, webDirectory }); fixtures.push(destination);
  await page.goto(destination.baseUrl + "/#/settings/general");
  await reconnectSavedMountedNode(page, destination.baseUrl);
  await page.evaluate(() => { location.hash = "#/settings/general"; });
  await providers.getByRole("button", { name: "Check original receipt" }).click();
  await providers.getByText(original.displayName + " · Provider added", { exact: true }).waitFor();
  expect(seen).toHaveLength(1);
  const read = (await destination.clients(to.authKey).settings.getSettings({})).settings!.providers;
  expect(read.find(row => row.providerId === original.providerId)).toMatchObject({ enabled: false, runtimes: [{ endpoint, modelsEndpoint: runtimeCatalog,
    credentialOrigin: "", credentialReferenceId: "", apiKeyEnvironment: "", headers: [], models: original.runtimes![0]!.models }] });
  expect(read.find(row => row.providerId === "retained-provider")?.displayName).toBe("Original receiving provider");
  expect(read.some(row => row.providerId === "source-workstation-model")).toBe(false);
  const replay = (await destination.clients(browserPair.authKey).operation.getOperation({ operationId: recorded.operationId })).operation;
  expect(replay).toMatchObject({ mutation: recorded.mutation, requestSha256Hex: recorded.requestSha256Hex, result: recorded.result });
});

mounted("reviews remote MCP entries on two paired nodes, keeps local configuration, and checks the original receipt after restart", { timeout: 180_000 }, async () => {
  const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR!;
  let destination = await RealPiSystemFixture.start({ webDirectory }); fixtures.push(destination);
  const source = await RealPiSystemFixture.start({ corsOrigins: [destination.baseUrl] }); fixtures.push(source);
  const [from, to] = await Promise.all([source.pair("Source MCP owner"), destination.pair("Receiving MCP owner")]);
  const endpoint = "https://portable.example.test/events", privateReference = "credential-owner-private", privateHeader = "X-Owner-Specific";
  const set = (actor: PairedClient, id: string, revision: bigint, server: NonNullable<Extract<Payload, { case: "upsertMcpServer" }>["value"]["server"]>) =>
    change(actor, { case: "upsertMcpServer", value: { mcpServerId: id, expectedRevision: { value: revision }, server } });
  const sse = { transport: McpTransport.HTTP_SSE, enabled: false, displayName: "Remote events",
    transportConfig: { case: "sse", value: { endpoint } } } as const;
  const streamable = (displayName: string, endpoint: string) => ({ transport: McpTransport.HTTPS_STREAMABLE_HTTP, enabled: false,
    displayName, transportConfig: { case: "streamableHttp", value: { endpoint } } } as const);
  expect((await set(from, "portable-events", 0n, { ...sse, credentialBindings: [{
    credentialReferenceId: privateReference, target: McpCredentialTarget.HEADER, targetName: privateHeader
  }] })).state).toBe(OperationState.SUCCEEDED);
  expect((await set(from, "existing", 0n, streamable("Source duplicate", "https://source.example.test/mcp"))).state).toBe(OperationState.SUCCEEDED);
  expect((await set(to, "existing", 0n, streamable("Receiver's own duplicate", "https://receiver.example.test/mcp"))).state).toBe(OperationState.SUCCEEDED);
  expect((await set(from, "local-only", 0n, { transport: McpTransport.STDIO, enabled: false, displayName: "Source command",
    transportConfig: { case: "stdio", value: { command: "local-command", arguments: ["source-only-argument"] } }
  })).state).toBe(OperationState.SUCCEEDED);
  const sourceRead = async () => (await from.clients.settings.getSetupSettingsOverrides({})).overrides?.mcpServers?.entries;
  const expected = { mcpServerId: "portable-events", displayName: "Remote events", transport: McpTransport.HTTP_SSE,
    endpoint, enabled: false, credentialsRequired: true };
  expect(await sourceRead()).toMatchObject([{ mcpServerId: "existing", credentialsRequired: false }, expected]);
  const projection = JSON.stringify(await sourceRead());
  for (const hidden of [privateReference, privateHeader, "local-command", "source-only-argument"]) expect(projection).not.toContain(hidden);
  await expect(source.anonymous.settings.getSetupSettingsOverrides({})).rejects.toMatchObject({ code: Code.Unauthenticated });

  const browser = await launchSettingsBrowser();
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 900 } });
  await routeFixtureDiscovery(context, destination.baseUrl);
  const page = await context.newPage(); await page.goto(destination.baseUrl + "/#/tasks");
  await pairMountedNode(page, source, "Source for MCP setup");
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  const paired = page.waitForResponse(reply => reply.url() === destination.baseUrl + "/joko.v1.ConnectionService/CompletePairing"
    && reply.request().method() === "POST");
  await pairMountedNode(page, destination, "Receiving MCP setup");
  const browserPair = fromBinary(CompletePairingResponseSchema, await (await paired).body()).result!;
  const requests: SubmitOperationRequest[] = [], submitPath = destination.baseUrl + "/joko.v1.OperationService/SubmitOperation",
    readPath = destination.baseUrl + "/joko.v1.OperationService/GetOperation";
  await page.route(submitPath, async route => {
    const bytes = route.request().postDataBuffer();
    if (!bytes) return route.continue();
    const operation = fromBinary(SubmitOperationRequestSchema, bytes);
    if (operation.mutation?.payload.case !== "upsertMcpServer") return route.continue();
    requests.push(operation); await route.fetch(); await route.abort("failed");
  });
  await page.route(readPath, route => route.abort("failed"));
  await page.goto(destination.baseUrl + "/#/settings/general");
  const settings = page.locator("section.settings-card").filter({ has: page.getByRole("heading", { name: "Migrate settings", exact: true }) });
  const preview = async () => {
    await settings.getByRole("combobox").selectOption({ index: 1 });
    await settings.getByRole("button", { name: "Preview source settings" }).click();
  };
  const servers = settings.getByRole("region", { name: "MCP servers" });
  const review = servers.locator("fieldset"), target = servers.locator("article").filter({ hasText: "Remote events" });
  await preview();
  await servers.locator("article").filter({ hasText: "Source duplicate" }).getByText("Already configured on this node.").waitFor();
  expect(await servers.getByText("Source command").count()).toBe(0);
  expect(await servers.innerText()).not.toContain(endpoint);
  await target.getByRole("button", { name: "Review MCP server" }).click();
  await review.getByText(endpoint, { exact: true }).waitFor();
  await review.getByText(/off until you enter its credentials/u).waitFor();
  expect(requests).toHaveLength(0);
  expect((await set(from, "portable-events", 1n, { ...sse, displayName: "Remote events updated",
    credentialBindings: [{ credentialReferenceId: privateReference, target: McpCredentialTarget.HEADER, targetName: privateHeader }]
  })).state).toBe(OperationState.SUCCEEDED);
  await review.getByRole("button", { name: "Add MCP server" }).click();
  await servers.getByRole("alert").getByText(/configuration changed/u).waitFor();
  expect(requests).toHaveLength(0);
  await preview();
  await servers.locator("article").filter({ hasText: "Remote events updated" }).getByRole("button", { name: "Review MCP server" }).click();
  await review.getByRole("button", { name: "Add MCP server" }).click();
  await servers.getByRole("button", { name: "Check original receipt" }).waitFor();
  expect(requests).toHaveLength(1);
  const recorded = (await destination.clients(browserPair.authKey).operation.getOperation({ operationId: requests[0]!.operationId })).operation!;
  expect(recorded).toMatchObject({ connectionId: browserPair.connection!.connectionId, state: OperationState.SUCCEEDED,
    mutation: requests[0]!.mutation, result: { payload: { case: "mcpServer", value: { mcpServerId: "portable-events", enabled: false,
      state: McpServerState.DISABLED, credentialBindings: [] } } } });
  expect(recorded.mutation?.payload).toMatchObject({ case: "upsertMcpServer", value: { mcpServerId: "portable-events",
    expectedRevision: { value: 0n }, server: { ...sse, displayName: "Remote events updated", credentialBindings: [] } } });

  await page.unroute(submitPath); await page.unroute(readPath); await page.goto("about:blank");
  const rootDirectory = destination.rootDirectory, port = Number(new URL(destination.baseUrl).port);
  await destination.close({ removeRoot: false });
  destination = await RealPiSystemFixture.start({ rootDirectory, port, webDirectory }); fixtures.push(destination);
  await page.goto(destination.baseUrl + "/#/settings/general");
  await reconnectSavedMountedNode(page, destination.baseUrl);
  await page.evaluate(() => { location.hash = "#/settings/general"; });
  await servers.getByRole("button", { name: "Check original receipt" }).click();
  await servers.getByText("Remote events updated · MCP server added", { exact: true }).waitFor();
  expect(requests).toHaveLength(1);
  const owner = destination.clients(to.authKey);
  const refreshed = (await owner.tool.listMcpServers({})).servers;
  expect(refreshed.find(server => server.mcpServerId === "existing")).toMatchObject({ displayName: "Receiver's own duplicate",
    transportConfig: { case: "streamableHttp", value: { endpoint: "https://receiver.example.test/mcp" } } });
  expect(refreshed.find(server => server.mcpServerId === "portable-events")).toEqual(recorded.result?.payload.value);
  const originalClient = destination.clients(browserPair.authKey);
  const again = (await originalClient.operation.getOperation({ operationId: recorded.operationId })).operation!;
  expect(again).toMatchObject({ mutation: recorded.mutation, requestSha256Hex: recorded.requestSha256Hex, result: recorded.result });
  expect((await change({ ...to, clients: owner }, { case: "deleteMcpServer", value: { mcpServerId: "portable-events" } })).state).toBe(OperationState.SUCCEEDED);
  expect((await originalClient.operation.getOperation({ operationId: recorded.operationId })).operation).toMatchObject({
    state: OperationState.SUCCEEDED, mutation: recorded.mutation, requestSha256Hex: recorded.requestSha256Hex,
    result: { payload: { case: "acknowledgement", value: { accepted: true } } }
  });
});

mounted("imports reviewed browser placement through its lifecycle owner without moving project grants or browser data", { timeout: 150_000 }, async () => {
  const externalBrowserExecutable = process.env.JOKO_BROWSER_EXECUTABLE!, targetId = "workspace-real-pi";
  const receiver = await RealPiSystemFixture.start({ externalBrowserExecutable, webDirectory: process.env.JOKO_MOUNTED_WEB_DIR });
  fixtures.push(receiver);
  const source = await RealPiSystemFixture.start({ externalBrowserExecutable, corsOrigins: [receiver.baseUrl] }); fixtures.push(source);
  const from = await source.pair("Source browser settings"), to = await receiver.pair("Target browser settings");
  const portable = async (client: PairedClient) => (await client.clients.settings.getSetupSettingsOverrides({})).overrides?.browserBackend;
  expect(await portable(to)).toEqual(create(SetupBrowserBackendSchema));
  const incoming = { automationTarget: BrowserAutomationTarget.SIDEBAR, useRealProfile: false };
  expect((await change(from, { case: "updateBrowserSettings", value: { patch: {
    browserProviderId: "browser", ...incoming, targetId, enabled: false, profileDisplayName: "Source profile", allowUploads: false
  } } })).state).toBe(OperationState.SUCCEEDED);
  expect(await portable(from)).toEqual(create(SetupBrowserBackendSchema, incoming));
  const browser = await launchSettingsBrowser(), context = await browser.newContext();
  await routeFixtureDiscovery(context, receiver.baseUrl);
  const page = await context.newPage();
  await page.goto(receiver.baseUrl + "/#/tasks");
  await pairMountedNode(page, source, "Source settings");
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await pairMountedNode(page, receiver, "Receiving settings");
  await page.goto(receiver.baseUrl + "/#/settings/general");
  const card = page.locator("section.settings-card").filter({ has: page.getByRole("heading", { name: "Migrate settings", exact: true }) });
  await card.getByRole("combobox").selectOption({ index: 1 });
  await card.getByRole("button", { name: "Preview source settings" }).click();
  const group = card.getByRole("checkbox", { name: "Automation browser target", exact: true });
  expect(await group.isChecked()).toBe(false);
  await card.getByText(/Browser data stays on each computer/u).waitFor();
  await group.check();
  expect((await change(to, { case: "updateBrowserSettings", value: { patch: { browserProviderId: "browser", useRealProfile: false } } })).state)
    .toBe(OperationState.SUCCEEDED);
  await card.getByRole("button", { name: "Apply selected groups" }).click();
  await card.getByText(/Automation browser target.*1 copied.*1 kept/u).waitFor();
  expect(await portable(to)).toEqual(create(SetupBrowserBackendSchema, incoming));
  const owner = receiver.application.browserSettings!;
  expect(owner.snapshot()).toMatchObject({ automationTarget: BrowserAutomationTarget.SIDEBAR, useRealProfile: false, allowUploads: true,
    profileDisplayName: "Joko", pageControlKey: "" });
  expect(owner.enabled(targetId)).toBe(true);
  const id = randomUUID(), body: Payload = { case: "applySetupSettingsGroup", value: { group: { case: "browserBackend", value: incoming } } };
  const kept = await change(to, body, id);
  expect(kept.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 0, retainedFields: 2 } });
  await owner.setAutomationTarget("external");
  expect((await change(to, body, id)).result).toEqual(kept.result);
  expect(owner.automationTarget()).toBe("external");
});

mounted.each([false, true])("imports only a selected built-in tool into new native tasks and preserves a later explicit choice and the original receipt (include language tools: %s)", { timeout: 180_000 }, async includeLanguage => {
  const targetId = "workspace-real-pi";
  const receiver = await RealPiSystemFixture.start({ enableInternalServer: true, webDirectory: process.env.JOKO_MOUNTED_WEB_DIR });
  fixtures.push(receiver);
  const source = await RealPiSystemFixture.start({ corsOrigins: [receiver.baseUrl] }); fixtures.push(source);
  const originalOwner = await source.pair("Source tool owner"), targetOwner = await receiver.pair("Target tool owner");
  const documentPolicy = "joko-document-tools-policy", hostPolicy = "joko-remote-host-policy", collabPolicy = "joko-collaboration-tools";
  const set = (actor: PairedClient, toolProviderId: string, enabled: boolean, targetId = "") =>
    change(actor, { case: "updateToolPolicySettings", value: { patch: { toolProviderId, enabled, targetId } } });
  expect((await set(originalOwner, documentPolicy, false)).state).toBe(OperationState.SUCCEEDED);
  expect((await set(originalOwner, hostPolicy, false)).state).toBe(OperationState.SUCCEEDED);
  expect((await set(originalOwner, collabPolicy, false, targetId)).state).toBe(OperationState.SUCCEEDED);
  if (includeLanguage) expect((await change(originalOwner, { case: "updateLanguageToolSettings", value: { patch: { enabled: true } } })).state).toBe(OperationState.SUCCEEDED);
  const language = includeLanguage ? [{ tool: SetupBuiltinTool.LANGUAGE_TOOLS, enabled: true }] : [];
  const { overrides } = await originalOwner.clients.settings.getSetupSettingsOverrides({ inspectComputer: true });
  expect(overrides?.builtinTools?.entries).toMatchObject([{ tool: SetupBuiltinTool.DOCUMENTS, enabled: false }, { tool: SetupBuiltinTool.SSH, enabled: false },
    ...language]);
  expect(overrides?.builtinTools?.entries.every(row => row.productDefaultEnabled === undefined)).toBe(true);

  expect((await change(targetOwner, { case: "setWorkspaceTrust", value: { workspaceId: targetId, trusted: true } })).state).toBe(OperationState.SUCCEEDED);
  const newTask = async (label: string) => {
    const id = sessionIdFrom(await submit(targetOwner.clients.operation, targetOwner.connectionId,
      createSessionMutation({ backendId: "pi", targetId, displayName: label,
        providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effortId: "off" })));
    const generation = (await targetOwner.clients.session.getSession({ sessionId: id })).session!.nativeBinding!.runtimeGeneration;
    return { id, generation };
  };
  if (includeLanguage) await writeFile(join(receiver.workspaceDirectory, "tsconfig.json"), "{}");
  const before = await newTask("Before built-in tool migration");
  const browser = await launchSettingsBrowser();
  const context = await browser.newContext();
  await routeFixtureDiscovery(context, receiver.baseUrl);
  const page = await context.newPage();
  await page.goto(`${receiver.baseUrl}/#/tasks`);
  await pairMountedNode(page, source, "Source settings");
  await page.getByRole("button", { name: "Disconnect", exact: true }).click({ timeout: 20_000 });
  await pairMountedNode(page, receiver, "Receiving settings");
  await page.goto(`${receiver.baseUrl}/#/settings/general`);
  const section = page.locator("section.settings-card").filter({ has: page.getByRole("heading", { name: "Migrate settings", exact: true }) });
  await section.getByRole("combobox").selectOption({ index: 1 });
  await section.getByRole("button", { name: "Preview source settings" }).click();
  await section.getByRole("checkbox", { name: "Document tools", exact: true }).check();
  if (includeLanguage) await section.getByRole("checkbox", { name: "Language intelligence (Beta)", exact: true }).check();
  expect(await section.getByRole("checkbox", { name: "Remote Host", exact: true }).isChecked()).toBe(false);
  const attempts: SubmitOperationRequest[] = [];
  await page.route("**/joko.v1.OperationService/SubmitOperation", async route => {
    const body = route.request().postDataBuffer();
    const request = body && fromBinary(SubmitOperationRequestSchema, body);
    if (request && request.mutation?.payload.case === "applySetupSettingsGroup") attempts.push(request);
    await route.continue();
  });
  await section.getByRole("button", { name: "Apply selected groups" }).click();
  await section.getByText(includeLanguage ? /Built-in tools.*2 copied.*0 kept/u : /Built-in tools.*1 copied.*0 kept/u).waitFor();
  expect(attempts[0]?.mutation?.payload).toMatchObject({ case: "applySetupSettingsGroup", value: { group: {
    case: "builtinTools", value: { entries: [{ tool: SetupBuiltinTool.DOCUMENTS, enabled: false }, ...language] }
  } } });
  const choices = async () => (await targetOwner.clients.settings.getSetupSettingsOverrides({ includeBuiltinToolDefaults: true })).overrides!.builtinTools!.entries;
  expect(await choices()).toMatchObject([{ tool: SetupBuiltinTool.DOCUMENTS, enabled: false },
    { tool: SetupBuiltinTool.SSH, productDefaultEnabled: true }, { tool: SetupBuiltinTool.COLLABORATION, productDefaultEnabled: true },
    { tool: SetupBuiltinTool.LANGUAGE_TOOLS, ...(includeLanguage && { enabled: true }), productDefaultEnabled: false }]);
  expect((await choices()).filter(row => row.tool !== SetupBuiltinTool.DOCUMENTS && (!includeLanguage || row.tool !== SetupBuiltinTool.LANGUAGE_TOOLS))
    .every(row => row.enabled === undefined)).toBe(true);

  const after = await newTask("After built-in tool migration");
  for (const [task, hasDocumentTools] of [[before, true], [after, false]] as const) {
    const marker = `Read the tool availability for ${task.id}.`;
    const operation = await submit(targetOwner.clients.operation, targetOwner.connectionId, sendInputMutation(task.id, task.generation, marker));
    const runId = queueRunIdFrom(operation);
    await expect.poll(async () => (await targetOwner.clients.run.getRun({ runId })).run?.state, { timeout: 30_000 }).toBe(RunState.SUCCEEDED);
    const request = receiver.providerRequests.find(call => JSON.stringify(call.body["messages"]).includes(marker))!;
    expect((JSON.stringify(request.body["tools"]) ?? "").includes("make_docx")).toBe(hasDocumentTools);
    expect((JSON.stringify(request.body["tools"]) ?? "").includes("goto_definition")).toBe(includeLanguage && !hasDocumentTools);
  }
  const body: Payload = { case: "applySetupSettingsGroup", value: { group: { case: "builtinTools",
    value: { entries: [{ tool: SetupBuiltinTool.SSH, enabled: false }] } } } };
  expect((await set(targetOwner, hostPolicy, true)).state).toBe(OperationState.SUCCEEDED);
  const id = randomUUID(), kept = await change(targetOwner, body, id);
  expect(kept.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 0, retainedFields: 1 } });
  expect((await set(targetOwner, hostPolicy, false)).state).toBe(OperationState.SUCCEEDED);
  expect((await change(targetOwner, body, id)).result).toEqual(kept.result);
});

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

it("copies the original node's saved Provider order and retains the receiving node's explicit order across restart", async () => {
  const start = async (serverId: string, ids: string[], rootDirectory?: string) => {
    const node = await OrchestratorE2eFixture.start({ serverId, rootDirectory, keepRoot: true, profiles: [{ ...PI_LIKE_PROFILE,
      models: ids.map(providerId => ({ ...PI_LIKE_PROFILE.models[0]!, providerId })) }],
      createAuxiliaryServices: async store => ({ runtimeGovernance: new RuntimeGovernanceSettingsRepository({ store }) }) });
    fixtures.push(node);
    return node;
  };
  const ids = ["alpha", "hidden", "omega"];
  const source = await start("order-source", ids), dest = await start("order-destination", ["alpha", "omega"]);
  const from = await source.pair("Source operator"), to = await dest.pair("Receiving operator");
  const read = async (actor: PairedClient) => (await actor.clients.settings.getSettings({})).settings!.providerOrder!;
  const portable = async (actor: PairedClient) => (await actor.clients.settings.getSetupSettingsOverrides({})).overrides!.providerOrder!;
  const routes = (names: readonly string[]) => names.map(providerId => ({ providerId, backendId: PI_LIKE_PROFILE.id }));
  const set = (serverId: string, names: string[], revision: bigint, appendOnly = false): Payload => ({ case: "setProviderDisplayOrder",
    value: { serverId, expectedRevision: { value: revision }, visibleProviders: routes(names), appendOnly } });
  const first = set("order-source", ids, 0n, true);
  await expect(source.anonymous.operation.submitOperation({ operationId: randomUUID(), connectionId: from.connectionId,
    mutation: create(OperationMutationSchema, { payload: first }) })).rejects.toMatchObject({ code: Code.Unauthenticated });
  await expect(change(to, first)).rejects.toMatchObject({ code: Code.InvalidArgument });
  const observed = await change(from, first);
  expect(observed.state).toBe(OperationState.SUCCEEDED);
  const revision = (await read(from)).revision!.value;
  await expect(change(from, set("order-source", ["missing"], revision))).rejects.toBeDefined();
  await change(from, set("order-source", ["omega", "alpha"], revision));
  await expect(change(from, set("order-source", ["alpha", "omega"], revision))).rejects.toBeDefined();
  const ordered = ["omega", "hidden", "alpha"];
  expect((await portable(from)).entries).toMatchObject(routes(ordered));
  expect((await portable(to)).entries).toEqual([]);
  const sourceOrder = await portable(from);
  const group: Payload = { case: "applySetupSettingsGroup", value: { group: { case: "providerOrder", value: sourceOrder } } };
  const operationId = randomUUID(), imported = await change(to, group, operationId);
  expect(imported.result?.payload).toMatchObject({ case: "setupSettingsGroup", value: { appliedFields: 1, retainedFields: 0 } });
  expect((await read(to)).order!.entries).toMatchObject(routes(ordered));
  await expect(change(to, set("order-destination", ["hidden"], (await read(to)).revision!.value))).rejects.toBeDefined();
  await change(to, set("order-destination", ["alpha", "omega"], (await read(to)).revision!.value));
  expect((await change(to, group)).result?.payload).toMatchObject({ value: { appliedFields: 0, retainedFields: 1 } });
  await dest.close(); fixtures.splice(fixtures.indexOf(dest), 1);
  const restored = await start("order-destination", ["alpha", "omega"], dest.rootDirectory);
  const recovered = { ...to, clients: restored.clients(to.authKey) };
  expect((await change(recovered, group, operationId)).result).toEqual(imported.result);
  expect((await read(recovered)).order?.entries).toMatchObject(routes(ids));
  expect((await portable(from)).entries).toMatchObject(routes(ordered));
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
    maxConcurrentCommands: 4, maxDelegationDepth: 0, capToolchainThreads: true, processPriority: ManagedProcessPriority.LOW
  } } });
  await change(owner, { case: "updateGitSafetySettings", value: { patch: { mode: GitSafetyMode.OFF } } });
  await change(owner, { case: "updateMemorySettings", value: { patch: { makerEnabled: false, backendId: "pi", backendEnabled: false } } });
  await change(owner, { case: "updatePersonalizationSettings", value: { patch: { sessionRuntimeFallbackEnabled: false } } });
  await change(owner, { case: "updatePersonalizationSettings", value: { patch: { silentEncryptedRetryEnabled: false } } });
  const sourceAuxiliary = (await owner.clients.settings.getSettings({})).settings!.auxiliaryText!;
  await change(owner, { case: "updateAuxiliaryTextSettings", value: { expectedRevision: sourceAuxiliary.revision, models: [auxiliaryRoute] } });
  await change(receiver, { case: "updateAgentResourceSettings", value: { patch: { processPriority: ManagedProcessPriority.LOWEST } } });

  const browser = await launchSettingsBrowser();
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 900 } });
  await routeFixtureDiscovery(context, destination.baseUrl);
  const page = await context.newPage();
  await page.goto(`${destination.baseUrl}/#/tasks`);
  await pairMountedNode(page, source, "Source settings connection");
  await page.getByRole("button", { name: "Disconnect", exact: true }).click({ timeout: 20_000 });
  await pairMountedNode(page, destination, "Receiving settings connection");
  page.setDefaultTimeout(20_000);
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
  await page.locator(".connection-card").waitFor({ state: "hidden" });
  if (new URL(page.url()).hash !== "#/settings/general") await page.goto(`${destination.baseUrl}/#/settings/general`);
  for (const [title, counts] of [["Agent Resource Usage", "2 copied · 1 kept"], ["Memory", "1 copied · 1 kept"],
    ["Automatically fall back task models", "0 copied · 1 kept"], ["Silently drop protocol-encrypted content and retry", "1 copied · 0 kept"],
    ["Auxiliary text models", "1 copied · 0 kept"]]) {
    await section.locator(".setting-row").filter({ hasText: title }).getByRole("button", { name: "Check original receipt" }).click();
    await section.getByText(`${title} · ${counts} locally during apply`, { exact: true }).waitFor();
  }
  const applied = (await receiver.clients.settings.getSettings({})).settings!;
  expect(applied.setupOverrides?.agentResource).toMatchObject({ maxConcurrentCommands: 9, maxDelegationDepth: 0,
    capToolchainThreads: true, processPriority: ManagedProcessPriority.LOWEST });
  expect(applied.agentResource?.maxDelegationDepth).toBe(0);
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
  await page.locator(".connection-card").waitFor({ state: "hidden" });
  if (new URL(page.url()).hash !== "#/settings/general") await page.goto(`${destination.baseUrl}/#/settings/general`);
  await select.selectOption({ index: 1 });
  await section.getByRole("button", { name: "Preview source settings" }).click();
  await section.getByText("Selecting this group checks the original operation and retries it if the destination has no record of it.").waitFor();
  await section.getByRole("checkbox", { name: "Git Safety" }).check();
  await section.getByRole("button", { name: "Apply selected groups" }).click();
  await section.getByText("Git Safety · 1 copied · 0 kept locally during apply", { exact: true }).waitFor();
  expect(attempts).toEqual([attempts[0], attempts[0]]);
  expect((await receiver.clients.settings.getSetupSettingsOverrides({})).overrides?.gitSafety?.mode).toBe(GitSafetyMode.OFF);
  expect(sourceReads).toBe(6);

  const image = (await owner.clients.backend.getModelImageInputOverride({ routes: [auxiliaryRoute] })).imageInput!;
  await owner.clients.backend.setModelImageInputOverride({ operationId: randomUUID(), routes: [auxiliaryRoute], expectedRevision: image.revision,
    expectedSourceRevision: image.sourceRevision, choice: { case: "enabled", value: false } });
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
  await change(owner, { case: "setClaudeCompactionPreference", value: { choice: { case: "pct", value: 75 } } });
  await section.getByRole("button", { name: "Preview source settings" }).click();
  await section.getByRole("checkbox", { name: "Saved Claude Code compaction preference" }).check();
  await section.getByRole("button", { name: "Apply selected groups" }).click();
  await section.getByText("Saved Claude Code compaction preference · 1 copied · 0 kept locally during apply", { exact: true }).waitFor();
  expect((await receiver.clients.settings.getSettings({})).settings?.claudeCompactionPreference).toMatchObject({ pct: 75, customized: true });
  expect((await owner.clients.settings.getSetupSettingsOverrides({})).overrides?.compaction?.claudeCodeAutoCompactPct).toBe(75);
  expect(sourceReads).toBe(14);

  await page.evaluate(id => {
    localStorage.setItem("joko:model-picker-owner:v1:" + encodeURIComponent(id), JSON.stringify({ version: 1, favorites: [], visibility: {},
      seeded: false, configurations: {}, providerOrder: [JSON.stringify(["pi", "browser-cache-only"])] }));
  }, source.application.serverId);
  const saved = (await owner.clients.settings.getSettings({})).settings!.providerOrder!;
  await change(owner, { case: "setProviderDisplayOrder", value: { serverId: source.application.serverId, expectedRevision: saved.revision,
    visibleProviders: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID }] } });
  await section.getByRole("button", { name: "Preview source settings" }).click();
  await section.getByRole("checkbox", { name: "Provider display order" }).check();
  expect(await section.getByText("browser-cache-only", { exact: false }).count()).toBe(0);
  await section.getByRole("button", { name: "Apply selected groups" }).click();
  await section.getByText("Provider display order · 1 copied · 0 kept locally during apply", { exact: true }).waitFor();
  expect((await receiver.clients.settings.getSettings({})).settings?.providerOrder?.order?.entries).toMatchObject([
    { backendId: "pi", providerId: REAL_PI_PROVIDER_ID }]);
  expect(sourceReads).toBe(16);
  await writeFile(join(source.application.config.dataDirectory, "silent-stop-auto-resume-settings.json"), '{"enabled":false}');
  await section.getByRole("button", { name: "Preview source settings" }).click();
  await section.getByRole("checkbox", { name: "Automatically continue after a silent stop" }).check();
  await section.getByRole("button", { name: "Apply selected groups" }).click();
  await section.getByText("Automatically continue after a silent stop · 1 copied · 0 kept locally during apply", { exact: true }).waitFor();
  expect(JSON.parse(await readFile(join(destination.application.config.dataDirectory, "silent-stop-auto-resume-settings.json"), "utf8"))).toEqual({ enabled: false });
  expect(sourceReads).toBe(18);
  await section.getByRole("button", { name: "Preview source settings" }).click();
  await section.getByRole("checkbox", { name: "Model catalog corrections" }).check();
  await section.getByText(`pi / ${REAL_PI_PROVIDER_ID} / ${REAL_PI_MODEL_ID} (Unsupported)`, { exact: false }).waitFor();
  await section.getByRole("button", { name: "Apply selected groups" }).click();
  await section.getByText("Model catalog corrections · 1 copied · 0 kept locally during apply", { exact: true }).waitFor();
  expect((await receiver.clients.settings.getSetupSettingsOverrides({})).overrides?.modelCatalogOverrides?.patches)
    .toMatchObject([{ target: auxiliaryRoute, supportsImageInput: false }]);
  expect(sourceReads).toBe(20);
  await writeFile(catalogFile(source), JSON.stringify({ version: 1, localModels: localCatalog }));
  await section.getByRole("button", { name: "Preview source settings" }).click();
  await section.getByRole("checkbox", { name: "Model catalog corrections" }).check();
  await section.getByText("Selected for the study.", { exact: false }).waitFor();
  await section.getByRole("button", { name: "Apply selected groups" }).click();
  await section.getByText("Model catalog corrections · 1 copied · 0 kept locally during apply", { exact: true }).waitFor();
  expect(JSON.parse(await readFile(catalogFile(destination), "utf8")).localModels).toEqual(localCatalog);
  expect(sourceReads).toBe(22);
  await writeFile(catalogFile(source), JSON.stringify({ version: 1, localModels: sourcePackageCatalog }));
  await rm(catalogFile(destination));
  await section.getByRole("button", { name: "Preview source settings" }).click();
  await section.getByRole("checkbox", { name: "Model catalog corrections" }).check();
  await section.getByText("study/model:q4", { exact: false }).waitFor();
  await section.getByText("lab/Study-GGUF/weights/study.Q4.gguf", { exact: false }).waitFor();
  expect(await section.getByText("owner-only-evidence", { exact: false }).count()).toBe(0);
  await section.getByRole("button", { name: "Apply selected groups" }).click();
  await section.getByText("Model catalog corrections · 1 copied · 0 kept locally during apply", { exact: true }).waitFor();
  expect(JSON.parse(await readFile(catalogFile(destination), "utf8")).localModels).toEqual(packageCatalog);
  expect(sourceReads).toBe(24);
  await writeFile(catalogFile(source), JSON.stringify({ version: 1, baseModels: publicNames, localModels: sourcePackageCatalog }));
  await section.getByRole("button", { name: "Preview source settings" }).click();
  await section.getByRole("checkbox", { name: "Model catalog corrections" }).check();
  await section.getByText("Public model names and descriptions", { exact: false }).first().waitFor();
  await section.getByText("Selected for evaluations.", { exact: false }).waitFor();
  await section.getByRole("button", { name: "Apply selected groups" }).click();
  await section.getByText("Model catalog corrections · 1 copied · 0 kept locally during apply", { exact: true }).waitFor();
  expect(JSON.parse(await readFile(catalogFile(destination), "utf8"))).toEqual({ version: 1, localModels: packageCatalog, baseModels: publicNames });
  expect(sourceReads).toBe(26);
});
