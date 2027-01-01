import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { promises as fs } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { Code } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";
import { afterEach, expect, it, vi } from "vitest";
import { createPartnerImportApi, importSelectionInput, PartnerImportCategory, PartnerImportCheckStatus, PartnerImportStatus, PartnerInitializationErrorCode,
  PartnerInitializationState, OperationMutationSchema, OperationState, PermissionDecisionKind, PermissionMode,
  ProviderApiCompatibility, ProviderConfigurationSchema, ProviderKind, RoutineRunStatus } from "@joko/contracts";
import { RealPiSystemFixture, REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID } from "./real-pi-fixture.js";
import { waitFor } from "./fixture.js";
import { createSessionMutation, queueItemIdFrom, queueRunIdFrom, resolvePermissionMutation, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { installLocalSkill } from "./skill-system-fixture.js";
import { TELEGRAM_SYSTEM_OWNER_ID, TELEGRAM_SYSTEM_TOKEN, TelegramSystemFixture } from "./telegram-system-fixture.js";
import { DISCORD_SYSTEM_DM_ID, DISCORD_SYSTEM_OWNER_ID, DISCORD_SYSTEM_TOKEN, DiscordSystemFixture } from "./discord-system-fixture.js";

let fixture: RealPiSystemFixture | undefined;
afterEach(async () => {
  try { await fixture?.close({ removeRoot: true }); }
  finally { fixture = undefined; vi.unstubAllEnvs(); }
});

const verifiedCodex = process.env.GITHUB_ACTIONS === "true" ? process.env.JOKO_CODEX_HOSTED_TEST_BINARY : undefined;
const claudeFixtureModel = "claude-sonnet-4-6";

it.each([
  { backendId: "pi", native: "published Pi" },
  { backendId: "claude-code", native: "bundled Claude SDK" }
] as const)("imports selected local Agent entries from the $native tool with the original Owner's approval and durable receipt",
  { timeout: 100_000 }, async ({ backendId }) => exerciseAgentImport(backendId));

it.skipIf(verifiedCodex === undefined)("imports selected local Agent entries from the published Codex tool with the original Owner's approval and durable receipt",
  { timeout: 120_000 }, async () => exerciseAgentImport("codex"));

async function exerciseAgentImport(backendId: "pi" | "claude-code" | "codex"): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "joko-command-import-"));
  const source = join(root, ".hermes");
  const secret = "fixture-command-import-secret-abcdef012345";
  await mkdir(join(source, "memories"), { recursive: true });
  await writeFile(join(source, "config.yaml"), "name: Local analyst\n");
  await writeFile(join(source, ".env"), `ACCESS_TOKEN=${secret}\n`);
  await writeFile(join(source, "SOUL.md"), `Source identity ${secret}\nPRIVATE_IDENTITY_MARKER`);
  await writeFile(join(source, "memories", "notes.md"), "UNSELECTED_MEMORY_MARKER");
  const claude = backendId === "claude-code";
  const codex = backendId === "codex";
  if (claude || codex) {
    const profile = join(root, claude ? "claude-config" : "codex-home");
    await mkdir(profile);
    vi.stubEnv(claude ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME", profile);
  }
  const modelId = claude ? claudeFixtureModel : REAL_PI_MODEL_ID;
  const providerId = backendId === "pi" ? REAL_PI_PROVIDER_ID : "fixture-native-import";
  const serverId = "joko_partner_import";
  const mcpName = claude ? `joko_${createHash("sha256").update(serverId).digest("hex").slice(0, 24)}` : serverId;
  const toolName = `mcp__${mcpName}__import_agent`;
  let toolArguments: Readonly<Record<string, unknown>> | undefined;
  let catalogToolName: string | undefined;
  let searchedForCodexTool = false;
  fixture = await RealPiSystemFixture.start({ rootDirectory: root, enableInternalServer: true,
    ...(claude ? { providerApi: "anthropic-messages" as const } : {}),
    ...(codex ? { codexExecutable: verifiedCodex! } : {}),
    agentImportSources: { home: root, environment: {} }, providerResponder: ({ request }) => {
      const messages = request.body["messages"] as readonly { role: string }[];
      if (toolArguments === undefined) return { kind: "text", text: "The local import tool returned." };
      type ImportSchema = { properties?: { operation?: { enum: string[] } } };
      let requestedToolName = toolName;
      if (codex) {
        const tools = request.body["tools"] as readonly { function?: { name: string; parameters?: ImportSchema } }[];
        const advertised = tools?.find(item => item.function?.name.endsWith("__import_agent"))?.function;
        if (!advertised && !searchedForCodexTool && tools?.some(item => item.function?.name === "tool_search")) {
          searchedForCodexTool = true;
          return { kind: "tool", name: "tool_search", arguments: { query: "import_agent: import a local Hermes or OpenClaw agent as a Partner", limit: 5 } };
        }
        expect(advertised?.parameters?.properties?.operation?.enum).toEqual(["sources", "preview", "start", "status"]);
        requestedToolName = catalogToolName = advertised!.name;
      }
      if (claude) {
        const definitions = request.body["tools"] as readonly { name: string; input_schema?: ImportSchema }[];
        if (!definitions?.length) return { kind: "text", text: "Local import" };
        const tool = definitions?.find(definition => definition.name === toolName);
        expect(tool?.input_schema?.properties?.operation?.enum).toEqual(["sources", "preview", "start", "status"]);
        catalogToolName = toolName;
      }
      if (backendId === "pi" && messages.at(-1)?.role === "tool") return { kind: "text", text: "The local import tool returned." };
      const args = toolArguments;
      toolArguments = undefined;
      return { kind: "tool", name: requestedToolName, arguments: args };
    } });
  const { store, providers } = fixture.application;
  const owner = await fixture.pair("Original import Owner");
  const other = await fixture.pair("Other paired controller");
  const { clients, connectionId } = owner;
  if (backendId !== "pi") {
    const provider = providers!.resolveInferenceRoute("pi", REAL_PI_PROVIDER_ID, REAL_PI_MODEL_ID);
    expect(provider?.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+(?:\/v1)?$/u);
    const configuration = create(ProviderConfigurationSchema, {
      providerId, version: { revision: { value: 0n } }, displayName: "Local import fixture", kind: ProviderKind.LOCAL_KEYLESS, enabled: true,
      runtimes: [{ backendId, endpoint: provider!.baseUrl, keyless: true,
        apiCompatibility: claude ? ProviderApiCompatibility.ANTHROPIC_MESSAGES : ProviderApiCompatibility.OPENAI_COMPLETIONS,
        models: [{ modelId, displayName: "Local import fixture model",
          ...(claude ? { contextWindowTokens: 64_000n, maximumOutputTokens: 4_096n } : {}) }] }]
    });
    const configured = await submit(clients.operation, connectionId, create(OperationMutationSchema, {
      payload: { case: "upsertProvider", value: { provider: configuration } }
    }));
    expect(configured.state, configured.error?.message).toBe(OperationState.SUCCEEDED);
    expect(providers!.resolveInferenceRoute(backendId, providerId, modelId)).toMatchObject({
      modelId, api: claude ? "anthropic-messages" : "openai-completions", baseUrl: provider!.baseUrl
    });
  }
  const directory = (await clients.partner.getPartnerDirectory({})).directory!;
  await clients.partner.updatePartnerDefaults({ expectedDirectoryRevision: directory.revision, capabilities: {
    modelChain: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, fastMode: false }],
    permissionMode: PermissionMode.ASK, planMode: false
  } });
  const targetId = backendId === "pi" ? "workspace-real-pi" : "workspace-real-pi:" + backendId;
  const target = store.getTarget(targetId);
  store.upsertTarget({ ...target.descriptor, trusted: true }, target.metadata);
  const createTask = async () => {
    const created = await submit(clients.operation, connectionId, createSessionMutation({ targetId, backendId,
      providerId, modelId, permissionMode: backendId === "pi" ? PermissionMode.BYPASS_PERMISSIONS : PermissionMode.ASK,
      // The selected managed Claude and Codex models advertise no reasoning levels.
      effortId: backendId === "pi" ? "off" : "" }));
    expect(created.state, JSON.stringify({ backendId, modelId, error: created.error?.code,
      message: created.error?.message, phase: created.error?.phase, nativeSessionImpact: created.error?.nativeSessionImpact,
      loopbackRequests: fixture!.providerRequests.length })).toBe(OperationState.SUCCEEDED);
    return sessionIdFrom(created);
  };
  const sessionId = await createTask(), otherSessionId = await createTask();
  const invoke = async (args: Readonly<Record<string, unknown>>, taskId = sessionId) => {
    toolArguments = args;
    searchedForCodexTool = false;
    const providerStart = fixture!.providerRequests.length;
    const generation = BigInt(store.getSession(taskId).descriptor.binding.generation);
    const accepted = await submit(clients.operation, connectionId, sendInputMutation(taskId, generation, `Use the local import tool to ${args.operation}.`));
    const runId = queueRunIdFrom(accepted);
    const result = async () => {
      const read = async () => store.getRun(runId).descriptor;
      const diagnostics = () => {
        const run = store.getRun(runId).descriptor;
        const queue = store.getQueueItem(queueItemIdFrom(accepted));
        return JSON.stringify({ backendId, runState: run.state, runError: run.error?.code, queueState: queue.state,
          queueError: queue.error?.code, queueErrorPhase: queue.error?.phase, stateMayHaveChanged: queue.error?.stateMayHaveChanged,
          dispatchRecorded: queue.dispatchedAt !== undefined, backendAccepted: queue.backendAcceptedAt !== undefined,
          attempts: store.listAttempts(runId).map(({ descriptor }) => ({ generation: descriptor.generation,
            ended: descriptor.endedAt !== undefined, error: descriptor.error?.code, phase: descriptor.error?.phase })),
          interactions: store.listInteractions({ sessionId: taskId, runId, status: "open" }).map(({ payload }) => ({
            kind: payload.kind,
            ...(payload.kind === "permission" ? { title: payload.title, tool: payload.toolName } : {})
          })),
          events: store.listEvents({ sessionId: taskId }).filter(item => item.runId === runId).map(item => item.payload.type),
          provider: fixture!.providerRequests.slice(providerStart).map(({ body, url }) => {
            const tools = Array.isArray(body["tools"]) ? body["tools"] as readonly { name?: string; function?: { name?: string } }[] : [];
            const names = tools.map(tool => tool.function?.name ?? tool.name);
            return { path: url.split("?")[0], tools: tools.length, namespaced: tools.some(tool => tool.function !== undefined),
              exposesImport: names.some(name => name?.endsWith("__import_agent")), exposesToolSearch: names.includes("tool_search"),
              messageCount: Array.isArray(body["messages"]) ? body["messages"].length : undefined,
              inputCount: Array.isArray(body["input"]) ? body["input"].length : undefined };
          }) });
      };
      const terminal = await waitFor(read, ({ state }) => state === "completed" || state === "failed" || state === "dispatch_unknown",
        "the original import tool turn", 25_000).catch(error => {
        throw new Error(`The native import turn did not settle. ${diagnostics()}`, { cause: error });
      });
      if (terminal.state !== "completed") throw new Error(`The native import turn did not complete. ${diagnostics()}`);
      const event = store.listEvents({ sessionId: taskId }).find(item => item.runId === runId && item.payload.type === "tool_result"
        && (codex ? /^joko_[^/]+\/import_agent$/u.test(item.payload.name) : item.payload.name === toolName));
      if (event?.payload.type !== "tool_result") throw new Error(`The native import result is absent. ${diagnostics()}`);
      // The native translator already projects the original MCP text. A second
      // unwrap would mistake the import tool's JSON for a protocol envelope.
      expect(event.payload.output.trim()).not.toBe("");
      if (codex && !event.payload.isError) {
        const receipt: unknown = JSON.parse(event.payload.output);
        if (args.operation === "sources") expect(Array.isArray(receipt)).toBe(true);
        else expect(receipt).toEqual(expect.objectContaining({ requestId: expect.any(String) }));
      }
      return event.payload;
    };
    return { runId, result };
  };
  const call = async <T>(args: Readonly<Record<string, unknown>>): Promise<T> => {
    const result = await (await invoke(args)).result();
    expect(result.isError, result.output).toBe(false);
    return JSON.parse(result.output) as T;
  };
  const [listed] = await call<Array<{ id: string; kind: string; name: string }>>({ operation: "sources" });
  expect(listed).toMatchObject({ kind: "hermes", name: "Local analyst" });
  const crossPreview = await (await invoke({ operation: "preview", sourceId: listed!.id }, otherSessionId)).result();
  expect(crossPreview).toMatchObject({ isError: true, output: expect.stringContaining("PREVIEW_EXPIRED") });
  const preview = await call<{ id: string; requestId: string; entries: Array<{ id: string; index: number; category: string }> }>({ operation: "preview", sourceId: listed!.id });
  expect(JSON.stringify(preview)).not.toMatch(/PRIVATE_IDENTITY_MARKER|UNSELECTED_MEMORY_MARKER|avatar|base64/iu);
  const identity = preview.entries.find(entry => entry.category === "personality")!;
  const selection = { previewId: preview.id, requestId: preview.requestId, name: "Selected local analyst",
    entryRanges: [[identity.index, identity.index]], takeover: false };

  const start = async () => {
    const started = await invoke({ operation: "start", selection });
    const open = () => store.listInteractions({ sessionId, runId: started.runId, status: "open" });
    const [confirmation] = await waitFor(async () => open(), rows => rows.length === 1, "the original import selection approval", 10_000);
    expect(confirmation?.payload).toMatchObject({ kind: "permission", title: "Import the selected entries?",
      summary: expect.stringContaining(`(${identity.id})`) });
    expect(JSON.stringify(confirmation?.payload)).not.toContain(secret);
    const answer = (device: typeof owner, decision: PermissionDecisionKind) => submit(device.clients.operation, device.connectionId,
      resolvePermissionMutation({ connectionId: device.connectionId, interactionId: confirmation!.id,
        generation: BigInt(confirmation!.generation), decision }));
    return { answer, opened: open, result: started.result };
  };
  const denied = await start();
  let denial: Awaited<ReturnType<typeof denied.answer>> | undefined;
  let deniedResult: Awaited<ReturnType<typeof denied.result>> | undefined;
  try {
    await expect(denied.answer(other, PermissionDecisionKind.ALLOW_ONCE)).rejects.toMatchObject({
      code: Code.Unauthenticated, rawMessage: "This approval belongs to the connection that started the task."
    });
    expect(denied.opened()).toHaveLength(1);
  } finally {
    if (denied.opened().length === 1) {
      denial = await denied.answer(owner, PermissionDecisionKind.DENY_ONCE);
      deniedResult = await denied.result();
    }
  }
  expect(denial?.state).toBe(OperationState.SUCCEEDED);
  expect(deniedResult).toMatchObject({ isError: true, output: expect.stringContaining("IMPORT_SELECTION_DENIED") });
  expect((await clients.partnerImport.getPartnerImportStatus({ requestId: preview.requestId })).result).toBeUndefined();

  const approved = await start();
  expect((await approved.answer(owner, PermissionDecisionKind.ALLOW_ONCE)).state).toBe(OperationState.SUCCEEDED);
  expect(await approved.result()).toMatchObject({ isError: false });
  const read = () => clients.partnerImport.getPartnerImportStatus({ requestId: preview.requestId });
  const saved = (await waitFor(read, value => value.result !== undefined && value.result.status !== PartnerImportStatus.RUNNING,
    "the same durable import receipt", 30_000)).result!;
  const imported = fixture.application.partners?.listPartners().find(profile => profile.id === saved.partnerId);
  const canonicalFailures = store.listOperations({ status: "failed", limit: 100 })
    .filter(operation => operation.id.startsWith(`partner-session:${saved.partnerId}:`))
    .map(operation => {
      const error = operation.error as { code?: unknown; phase?: unknown } | undefined;
      return { code: error?.code, phase: error?.phase };
    });
  expect(saved.status, JSON.stringify({ checks: saved.checks.map(check => check.message),
    phase: imported?.initializationState, error: imported?.initializationErrorCode, canonicalFailures,
    hasNativeTask: imported?.canonicalSessionId !== undefined })).toBe(PartnerImportStatus.COMPLETE);
  expect(saved).toMatchObject({ saved: true, savedEntryIds: [identity.id] });
  expect((await clients.partner.getPartner({ partnerId: saved.partnerId })).partner).toMatchObject({ displayName: selection.name });

  // Retire the original preview and recover the accepted job through its original receipt.
  await call({ operation: "preview", sourceId: listed!.id });
  expect(await call({ operation: "status", requestId: preview.requestId })).toMatchObject({ partnerId: saved.partnerId, status: "complete" });
  expect(await call({ operation: "start", selection })).toMatchObject({ partnerId: saved.partnerId, status: "complete" });
  const wrongTask = await (await invoke({ operation: "status", requestId: preview.requestId }, otherSessionId)).result();
  expect(wrongTask).toMatchObject({ isError: true, output: expect.stringContaining("IMPORT_RECEIPT_MISSING") });
  const requests = JSON.stringify(fixture.providerRequests.map(({ body }) => body));
  if (backendId !== "pi") expect(catalogToolName).toBeDefined();
  expect(requests).toContain(catalogToolName ?? toolName);
  expect(requests).not.toContain(secret);
}

it.skipIf(process.platform !== "linux")("moves the approved original Telegram bot to the same ready Partner and consumes an Owner message",
  { timeout: 120_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-real-pi-system-e2e-"));
    const native = join(root, ".hermes");
    const bin = join(root, ".local", "bin");
    await Promise.all([mkdir(native), mkdir(bin, { recursive: true })]);
    const file = join(native, "config.yaml");
    await writeFile(file, JSON.stringify({ name: "Messaging agent", platforms: { telegram: { enabled: true } } }));
    await writeFile(join(native, ".env"), `TELEGRAM_BOT_TOKEN=${TELEGRAM_SYSTEM_TOKEN}\nTELEGRAM_ALLOWED_USERS=${TELEGRAM_SYSTEM_OWNER_ID}\n`);
    await writeFile(join(bin, "hermes"), `#!${process.execPath}
const { readFileSync, writeFileSync, appendFileSync } = require("node:fs");
const { join } = require("node:path");
const [command, verb, field, value] = process.argv.slice(2);
if (process.cwd() !== process.env.HERMES_HOME || command !== "config" || verb !== "set" || field !== "platforms.telegram.enabled" || !["false", "true"].includes(value)) process.exit(2);
const file = join(process.cwd(), "config.yaml");
const config = JSON.parse(readFileSync(file));
config.platforms.telegram.enabled = value === "true";
writeFileSync(file, JSON.stringify(config));
appendFileSync(join(process.cwd(), "owned-switches.log"), value + "\\n");
`, { mode: 0o700 });
    const sourceIsEnabled = async () => (JSON.parse(await readFile(file, "utf8")) as { platforms: { telegram: { enabled: boolean } } }).platforms.telegram.enabled;
    const telegram = await TelegramSystemFixture.start();
    try {
      const sources = { home: root, environment: { PATH: process.env.PATH } };
      fixture = await RealPiSystemFixture.start({ rootDirectory: root, keepRoot: true, enableInternalServer: true, agentImportSources: sources,
        telegramApiBaseUrl: telegram.baseUrl, messagingPollTimeoutSeconds: 1, messagingRetryDelayMs: 20 });
      const paired = await fixture.pair("Original Messaging import owner");
      const directory = (await paired.clients.partner.getPartnerDirectory({})).directory!;
      await paired.clients.partner.updatePartnerDefaults({ expectedDirectoryRevision: directory.revision, capabilities: {
        modelChain: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, fastMode: false }],
        permissionMode: PermissionMode.ASK, planMode: false
      } });
      const api = createPartnerImportApi({ rpc: paired.clients.partnerImport, ownerKey: paired.connectionId, controllerId: "messaging-import",
        assertCurrent() {}, newRequestId: randomUUID });
      const signal = new AbortController().signal;
      const preview = await api.preview((await api.sources(signal))[0]!.id, signal);
      const bot = preview.entries.find(entry => entry.category === PartnerImportCategory.BOTS)!;
      expect(bot).toMatchObject({ selected: false, name: "Telegram · default" });
      expect(JSON.stringify(preview)).not.toContain(TELEGRAM_SYSTEM_TOKEN);
      const selected = new Set([bot.id]);
      const selection = importSelectionInput(preview, selected, { requestId: "owned_bot_transfer_0001", name: "Imported Messenger",
        takeover: false, deferSetup: true });
      await expect(api.start(selection, signal)).rejects.toThrow();
      expect(await sourceIsEnabled()).toBe(true);
      const approved = { ...selection, takeoverBots: true };
      await api.start(approved, signal);
      const settled = (label: string) => waitFor(() => api.status(approved.requestId, signal),
        value => value !== undefined && value.status !== PartnerImportStatus.RUNNING, label, 45_000);
      const saved = await settled("the original Partner before the approved bot handover");
      expect(saved?.canonicalSessionId).toBeTruthy();
      expect(saved?.checks).toContainEqual(expect.objectContaining({ entryId: bot.id, message: "IMPORT_SETUP_DEFERRED" }));
      expect(await sourceIsEnabled()).toBe(true);
      expect(telegram.methodCount("getUpdates")).toBe(0);

      telegram.failNextPollWithConflict();
      await api.retry(approved.requestId, true, signal);
      const failed = await settled("the owned source to become available again");
      expect(failed?.checks).toContainEqual(expect.objectContaining({ entryId: bot.id, message: "IMPORT_IM_BOT_CONNECT_FAILED" }));
      expect(await sourceIsEnabled()).toBe(true);
      expect(fixture.application.messaging!.listConnections().map(connection => connection.enabled)).toEqual([false]);

      await api.retry(approved.requestId, true, signal);
      const connected = await settled("the same original bot after successful native polling");
      expect(connected?.status).toBe(PartnerImportStatus.COMPLETE);
      expect(connected?.canonicalSessionId).toBe(saved?.canonicalSessionId);
      expect(connected?.checks).toContainEqual(expect.objectContaining({ entryId: bot.id, status: PartnerImportCheckStatus.TAKEN_OVER }));
      expect(await sourceIsEnabled()).toBe(false);
      expect((await readFile(join(native, "owned-switches.log"), "utf8")).split("\n").filter(Boolean)).toEqual(["false", "true", "false"]);
      const [connection] = fixture.application.messaging!.listConnections();
      expect(connection).toMatchObject({ channel: "telegram", enabled: true, ownerProviderUserId: String(TELEGRAM_SYSTEM_OWNER_ID) });
      expect(fixture.application.partnerMessaging!.binding(connection!.id).partnerId).toBe(saved?.partnerId);

      telegram.enqueueDirectMessage({ updateId: 1, messageId: 1, text: "Reply to the approved imported bot." });
      await waitFor(async () => fixture!.providerRequests.some(request => JSON.stringify(request.body).includes("Reply to the approved imported bot.")),
        value => value === true, "the original Owner message in the published Pi task", 30_000);
      await waitFor(async () => fixture!.application.store.listRuns({ sessionId: saved!.canonicalSessionId! }).some(run => run.descriptor.state === "completed"),
        value => value === true, "the original bot message to finish on the same canonical task", 30_000);
      expect(await api.start(approved, signal)).toEqual(connected);
      expect((await readFile(join(root, "data", "orchestrator.db"))).includes(Buffer.from(TELEGRAM_SYSTEM_TOKEN))).toBe(false);
    } finally {
      try { await fixture?.close({ removeRoot: true }); }
      finally { fixture = undefined; await telegram.close(); }
    }
  });

it.skipIf(process.platform !== "linux")("hands over the exact OpenClaw Discord bot, resumes the same Partner and retires its connection", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-agent-import-discord-"));
  const native = join(root, ".openclaw"), bin = join(root, ".local", "bin");
  await Promise.all([mkdir(join(native, "workspace"), { recursive: true }), mkdir(bin, { recursive: true })]);
  const config = join(native, "openclaw.json");
  await writeFile(config, JSON.stringify({ agents: { list: [{ id: "main", default: true }, { id: "other" }] },
    channels: { discord: { defaultAccount: "owned", accounts: {
      owned: { enabled: true, token: DISCORD_SYSTEM_TOKEN, allowFrom: [DISCORD_SYSTEM_OWNER_ID] },
      separate: { enabled: true, token: "independent-fixture-discord-token", allowFrom: ["999999999999999999"] }
    } } }, bindings: [{ agentId: "main", match: { channel: "discord", accountId: "owned" } },
      { agentId: "other", match: { channel: "discord", accountId: "separate" } }] }));
  await writeFile(join(bin, "openclaw"), `#!${process.execPath}
const { readFileSync, writeFileSync, appendFileSync } = require("node:fs");
const { join } = require("node:path");
const path = join(process.cwd(), "openclaw.json");
if (process.env.OPENCLAW_CONFIG_PATH !== path || process.env.OPENCLAW_STATE_DIR !== process.cwd()) process.exit(2);
const config = JSON.parse(readFileSync(path, "utf8"));
const args = process.argv.slice(2).join(" ");
const owned = config.channels.discord.accounts.owned;
if (args === "gateway call channels.status --json") {
  const running = owned.enabled;
  appendFileSync(join(process.cwd(), "channel-receipts.log"), "observed:" + running + "\\n");
  process.stdout.write(JSON.stringify({ channelAccounts: { discord: [{ accountId: "owned", running, connected: running },
    { accountId: "separate", running: true, connected: true }] } }));
} else if (args === "config patch --stdin") {
  const patch = JSON.parse(readFileSync(0, "utf8"));
  if (JSON.stringify(patch) !== '{"channels":{"discord":{"accounts":{"owned":{"enabled":false}}}}}') process.exit(3);
  owned.enabled = false;
  writeFileSync(path, JSON.stringify(config));
  appendFileSync(join(process.cwd(), "channel-receipts.log"), "owned:false\\n");
} else process.exit(4);
`, { mode: 0o700 });
  const discord = await DiscordSystemFixture.start();
  const options = { rootDirectory: root, keepRoot: true, enableInternalServer: true,
    agentImportSources: { home: root, environment: { PATH: process.env.PATH } }, discordApiBaseUrl: discord.apiBaseUrl, messagingPollTimeoutSeconds: 1 };
  try {
    fixture = await RealPiSystemFixture.start(options);
    const paired = await fixture.pair("Original Discord import Owner");
    const directory = (await paired.clients.partner.getPartnerDirectory({})).directory!;
    await paired.clients.partner.updatePartnerDefaults({ expectedDirectoryRevision: directory.revision, capabilities: {
      modelChain: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, fastMode: false }],
      permissionMode: PermissionMode.ASK, planMode: false
    } });
    const api = (client: typeof paired.clients.partnerImport) => createPartnerImportApi({ rpc: client, ownerKey: paired.connectionId,
      controllerId: "discord-import", assertCurrent() {}, newRequestId: randomUUID });
    const importer = api(paired.clients.partnerImport);
    const signal = new AbortController().signal;
    const source = (await importer.sources(signal)).find(candidate => candidate.name === "main")!;
    const preview = await importer.preview(source.id, signal);
    const bot = preview.entries.find(entry => entry.category === PartnerImportCategory.BOTS)!;
    expect(bot).toMatchObject({ name: "Discord · owned", description: DISCORD_SYSTEM_OWNER_ID, selected: false });
    expect(JSON.stringify(preview)).not.toContain(DISCORD_SYSTEM_TOKEN);
    const request = importSelectionInput(preview, new Set([bot.id]), { requestId: "owned_discord_import_0001",
      name: "Discord Partner", takeover: false, takeoverBots: true, deferSetup: false });
    await importer.start(request, signal);
    const saved = await waitFor(() => importer.status(request.requestId, signal),
      value => value !== undefined && value.status !== PartnerImportStatus.RUNNING, "the original Discord receiving connection", 45_000);
    expect(saved).toMatchObject({ status: PartnerImportStatus.COMPLETE });
    expect(saved?.checks).toContainEqual(expect.objectContaining({ entryId: bot.id, status: PartnerImportCheckStatus.TAKEN_OVER }));
    const original = fixture.application.messaging!.listConnections()[0]!;
    expect(original).toMatchObject({ ownerProviderUserId: DISCORD_SYSTEM_OWNER_ID, channel: "discord", enabled: true });
    expect((await readFile(join(native, "channel-receipts.log"), "utf8")).split("\n").filter(Boolean)).toEqual(
      ["observed:true", "owned:false", "observed:false"]);
    expect(JSON.parse(await readFile(config, "utf8")).channels.discord.accounts.separate.enabled).toBe(true);

    await fixture.close();
    const resumes = discord.resumeSequences.length;
    fixture = await RealPiSystemFixture.start(options);
    const clients = fixture.clients(paired.authKey);
    expect(await api(clients.partnerImport).status(request.requestId, signal)).toEqual(saved);
    await waitFor(async () => discord.resumeSequences.length, value => value > resumes, "the same Discord Gateway cursor after restart", 20_000);
    const messageId = "900000000000000011";
    const text = "Reply to the original Discord Owner after restart.";
    discord.enqueueMessage({ messageId, channelId: DISCORD_SYSTEM_DM_ID, text });
    await waitFor(async () => fixture!.application.store.listMessagingInboundRequests().find(record => record.providerMessageId === messageId),
      value => value?.status === "completed", "the original Discord message to finish", 45_000);
    expect(fixture.application.store.listMessagingConversations({ connectionId: original.id })[0]?.sessionId).toBe(saved?.canonicalSessionId);
    expect(fixture.providerRequests.some(record => JSON.stringify(record.body).includes(text))).toBe(true);

    const partner = (await clients.partner.getPartner({ partnerId: saved!.partnerId })).partner!;
    await clients.partner.deletePartner({ requestId: "owned_discord_partner_delete", partnerId: partner.partnerId,
      expectedRevision: partner.revision, keepLocalProject: false, confirmName: partner.displayName });
    expect(fixture.application.messaging!.listConnections().find(connection => connection.id === original.id)?.enabled).toBe(false);
    expect(fixture.application.partnerMessaging!.binding(original.id).partnerId).toBeUndefined();
  } finally {
    try { await fixture?.close({ removeRoot: true }); }
    finally { fixture = undefined; await discord.close(); }
  }
});

it("keeps omitted Discord credentials out of the restored Partner profile, skill and memory", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-real-pi-system-e2e-"));
  const native = join(root, ".openclaw"), workspace = join(native, "workspace");
  const channel = "fixture-discord-channel-" + randomUUID(), other = "fixture-discord-other-" + randomUUID();
  const fromEnv = "fixture-discord-env-" + randomUUID(), publicName = "Cedar conference board";
  await mkdir(join(workspace, "skills", "records"), { recursive: true });
  const config = JSON.stringify({
    agents: { entries: [{ id: "main", default: true, name: `Analyst ${channel}` }, { id: "other" }] },
    channels: { discord: { token: channel, accounts: { inherited: {}, separate: { token: other },
      environment: { token: { source: "env", id: "BOT_NAME" } } }, metadata: { token: publicName } } },
    bindings: [{ agentId: "other", match: { channel: "discord", accountId: "separate" } }]
  });
  await writeFile(join(native, "openclaw.json"), config);
  await writeFile(join(native, ".env"), `BOT_NAME=${fromEnv}\n`);
  await writeFile(join(workspace, "SOUL.md"), `Analyst notes for ${publicName}. ${channel}`);
  await writeFile(join(workspace, "MEMORY.md"), `Retained records for ${publicName}. ${other} ${fromEnv}`);
  await writeFile(join(workspace, "skills", "records", "SKILL.md"),
    `---\nname: Records\ndescription: Check ${fromEnv}\n---\nUse records for ${publicName}. ${channel} ${other}\n`);
  const options = { rootDirectory: root, keepRoot: true, enableInternalServer: true,
    agentImportSources: { home: root, environment: {} } };
  fixture = await RealPiSystemFixture.start(options);
  const paired = await fixture.pair("Knowledge owner");
  const { directory } = await paired.clients.partner.getPartnerDirectory({});
  await paired.clients.partner.updatePartnerDefaults({ expectedDirectoryRevision: directory!.revision, capabilities: {
    modelChain: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, fastMode: false }],
    permissionMode: PermissionMode.ASK, planMode: false
  } });
  const importer = (rpc: typeof paired.clients.partnerImport) => createPartnerImportApi({ rpc, ownerKey: paired.connectionId,
    controllerId: "knowledge-import", assertCurrent() {}, newRequestId: randomUUID });
  const api = importer(paired.clients.partnerImport);
  const signal = new AbortController().signal;
  const sources = await api.sources(signal);
  const preview = await api.preview(sources.find(source => source.name.startsWith("Analyst "))!.id, signal);
  expect(preview.entries).toContainEqual(expect.objectContaining({ category: PartnerImportCategory.BOTS, selected: false }));
  const selected = [PartnerImportCategory.PERSONALITY, PartnerImportCategory.MEMORY, PartnerImportCategory.SKILLS];
  const ids = preview.entries.filter(entry => selected.includes(entry.category)).map(entry => entry.id);
  const selection = importSelectionInput(preview, new Set(ids), { requestId: "discord_knowledge_only_0001",
    name: "Analyst", takeover: false, deferSetup: true });
  await api.start(selection, signal);
  const saved = await waitFor(() => api.status(selection.requestId, signal),
    value => value !== undefined && value.status !== PartnerImportStatus.RUNNING, "knowledge without a channel", 45_000);
  expect(saved).toMatchObject({ status: PartnerImportStatus.COMPLETE });
  expect(fixture.application.messaging!.listConnections()).toEqual([]);
  expect(await readFile(join(native, "openclaw.json"), "utf8")).toBe(config);
  await fixture.close();
  fixture = await RealPiSystemFixture.start(options);
  const clients = fixture.clients(paired.authKey);
  const partnerId = saved!.partnerId;
  expect(await importer(clients.partnerImport).status(selection.requestId, signal)).toEqual(saved);
  const { partner } = await clients.partner.getPartner({ partnerId });
  const skills = await clients.partner.listPartnerSkills({ partnerId, limit: 10 });
  const skill = await clients.partner.readPartnerSkill({ partnerId, skillId: skills.skills[0]!.id });
  const memories = await clients.partner.listPartnerMemories({ partnerId });
  const entries = memories.groups.flatMap(group => group.entries);
  const bodies = await Promise.all(entries.map(({ entryId }) => clients.partner.readPartnerMemory({ partnerId, entryId })));
  expect(partner!.identitySource).toContain(`Analyst notes for ${publicName}`);
  expect(skill.skill!.body).toContain(`Use records for ${publicName}`);
  expect(bodies.some(row => row.entry!.body.includes(`Retained records for ${publicName}`))).toBe(true);
  const published = JSON.stringify([sources, preview, saved, partner, skills, skill, memories, bodies],
    (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value);
  for (const token of [channel, other, fromEnv]) expect(published).not.toContain(token);
  expect(fixture.application.messaging!.listConnections()).toEqual([]);
});

it("pauses the original monitor through its own CLI and runs only the approved address after restart", { timeout: 120_000 }, async () => {
  const reads: string[] = [];
  const server = createServer((request, response) => {
    reads.push(request.method + " " + request.url);
    response.writeHead(200, { "content-type": "text/plain" }).end("Cedar observation " + reads.length);
  });
  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", ready);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing the test monitor address.");
    const root = await mkdtemp(join(tmpdir(), "joko-real-pi-system-e2e-"));
    const native = join(root, ".hermes"), bin = join(root, ".local", "bin");
    const jobs = join(native, "cron", "jobs.json");
    await mkdir(dirname(jobs), { recursive: true });
    await mkdir(bin, { recursive: true });
    await writeFile(join(native, "config.yaml"), "name: Orchard\n");
    const monitor = { id: "original", name: "Original monitor", prompt: "Report the local observation.", enabled: true,
      schedule: { kind: "cron", expr: "0 9 1 1 *" }, monitor_url: `http://127.0.0.1:${address.port}/cedar` };
    await writeFile(jobs, JSON.stringify([monitor]));
    const cli = `const fs = require("node:fs");
if (process.cwd() !== process.env.HERMES_HOME || process.argv.slice(2).join(" ") !== "cron pause original") process.exit(1);
const jobs = JSON.parse(fs.readFileSync("cron/jobs.json", "utf8"));
if (jobs.length !== 1 || jobs[0].id !== "original" || !jobs[0].enabled) process.exit(2);
jobs[0].enabled = false;
fs.writeFileSync("cron/jobs.json", JSON.stringify(jobs));
fs.appendFileSync("pause.log", "original\\n");`;
    if (process.platform === "win32") {
      await writeFile(join(bin, "hermes.cjs"), cli);
      await writeFile(join(bin, "hermes.cmd"), `@"${process.execPath}" "%~dp0hermes.cjs" %*\r\n`);
    } else await writeFile(join(bin, "hermes"), `#!${process.execPath}\n${cli}\n`, { mode: 0o700 });
    const options = { rootDirectory: root, keepRoot: true, enableInternalServer: true,
      agentImportSources: { home: root, environment: { PATH: bin, SYSTEMROOT: process.env.SYSTEMROOT } },
      providerResponder: () => ({ kind: "text" as const, text: JSON.stringify({ localReminder: true, reads: [] }) }) };
    fixture = await RealPiSystemFixture.start(options);
    const paired = await fixture.pair("Monitor owner"), { clients, connectionId } = paired;
    const model = { backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID };
    const { directory } = await clients.partner.getPartnerDirectory({});
    await clients.partner.updatePartnerDefaults({ expectedDirectoryRevision: directory!.revision, capabilities: {
      modelChain: [{ ...model, fastMode: false }], permissionMode: PermissionMode.BYPASS_PERMISSIONS, planMode: false } });
    const auxiliary = (await clients.settings.getSettings({})).settings!.auxiliaryText!;
    await submit(clients.operation, connectionId, create(OperationMutationSchema, { payload: { case: "updateAuxiliaryTextSettings",
      value: { expectedRevision: auxiliary.revision, models: [model] } } }));
    const api = createPartnerImportApi({ rpc: clients.partnerImport, ownerKey: connectionId,
      controllerId: "monitor-import", assertCurrent() {}, newRequestId: randomUUID });
    const signal = new AbortController().signal;
    const [source] = await api.sources(signal);
    const preview = await api.preview(source!.id, signal);
    const schedule = preview.entries.find(entry => entry.category === PartnerImportCategory.AUTOMATIONS)!;
    expect(schedule.enabled).toBe(true);
    const selection = importSelectionInput(preview, new Set([schedule.id]), {
      requestId: "owner_import_monitor_0001", name: "Orchard", takeover: true, deferSetup: false
    });
    expect(reads).toEqual([]);
    await api.start(selection, signal);
    const saved = await waitFor(() => api.status(selection.requestId, signal),
      value => value !== undefined && value.status !== PartnerImportStatus.RUNNING, "monitor takeover", 45_000);
    expect(saved, JSON.stringify(saved?.checks)).toMatchObject({ status: PartnerImportStatus.COMPLETE });
    expect(saved!.checks).toContainEqual(expect.objectContaining({ entryId: schedule.id, status: PartnerImportCheckStatus.TAKEN_OVER }));
    expect(reads).toEqual(["GET /cedar"]);
    expect(JSON.parse(await readFile(jobs, "utf8"))).toEqual([{ ...monitor, enabled: false }]);
    expect(JSON.stringify(fixture.providerRequests)).not.toContain(monitor.monitor_url);
    await fixture.close();
    fixture = await RealPiSystemFixture.start(options);
    const partnerId = saved!.partnerId;
    const routines = (await fixture.pair("Restored owner")).clients.partnerRoutine;
    const catalog = await routines.listPartnerRoutines({ partnerId });
    const imported = catalog.routines.filter(item => !item.builtin);
    expect(imported).toMatchObject([{ definition: { name: monitor.name, enabled: true } }]);
    const { id: routineId, revision } = imported[0]!;
    await routines.runPartnerRoutine({ partnerId, routineId, expectedPartnerRevision: catalog.partnerRevision,
      expectedRevision: revision, requestId: "monitor_first_read_0001" });
    const history = await waitFor(() => routines.listPartnerRoutineRuns({ partnerId, routineId }),
      result => result.runs[0]?.status === RoutineRunStatus.SUCCESS || result.runs[0]?.status === RoutineRunStatus.FAILED,
      "approved monitor delivery", 45_000);
    expect(history.runs[0]?.status).toBe(RoutineRunStatus.SUCCESS);
    expect(reads).toEqual(["GET /cedar", "GET /cedar"]);
    expect(await readFile(join(native, "pause.log"), "utf8")).toBe("original\n");
    const prompts = JSON.stringify(fixture.providerRequests.map(row => row.body));
    expect(prompts).toContain("Cedar observation 2");
    expect(prompts).not.toContain(monitor.monitor_url);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it("imports into the production HTTP/SQLite/published runtime, uses its full redacted resources and routines without a UI and restores the same task after restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-real-pi-system-e2e-")); const native = join(root, ".hermes");
  await mkdir(join(native, "skills", "reports"), { recursive: true }); await mkdir(join(native, "memories")); await mkdir(join(native, "cron"));
  const secret = "fixture-native-import-secret-abcdef012345";
  const identity = `You are a local analyst. ${secret}\n` + "Retain complete identity context.\n".repeat(400) + "IDENTITY_END_MARKER";
  await writeFile(join(native, "config.yaml"), "name: Analyst\n"); await writeFile(join(native, ".env"), `ACCESS_TOKEN=${secret}\n`);
  await writeFile(join(native, "SOUL.md"), identity); await writeFile(join(native, "memories", "notes.md"), `Retain source notes. ${secret}`);
  await writeFile(join(native, "skills", "reports", "SKILL.md"), "---\nname: Reports\ndescription: Read complete reports\n---\n" + "Full skill instructions.\n".repeat(14000));
  await writeFile(join(native, "cron", "jobs.json"), JSON.stringify([{ id: "weekly", name: "Review", enabled: false, prompt: "Review the retained import context.", schedule: { kind: "cron", expr: "0 9 * * 1" } }]));
  const sources = { home: root, environment: {} };
  fixture = await RealPiSystemFixture.start({ rootDirectory: root, keepRoot: true, enableInternalServer: true, agentImportSources: sources });
  const paired = await fixture.pair("Import manager"); let clients = paired.clients;
  const directory = (await clients.partner.getPartnerDirectory({})).directory!;
  await clients.partner.updatePartnerDefaults({ expectedDirectoryRevision: directory.revision, capabilities: {
    modelChain: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, fastMode: false }], permissionMode: PermissionMode.AUTO, planMode: false } });
  const api = createPartnerImportApi({ rpc: clients.partnerImport, ownerKey: paired.connectionId, controllerId: "import-sheet", assertCurrent() {}, newRequestId: randomUUID });
  const signal = new AbortController().signal; const preview = await api.preview((await api.sources(signal))[0]!.id, signal);
  expect(new Set(preview.entries.map(entry => entry.category)).size).toBe(5);
  const selection = importSelectionInput(preview, new Set(preview.entries.map(entry => entry.id)), { requestId: "product_import_request_0001", name: "Imported analyst", takeover: true, deferSetup: true });
  await api.start(selection, signal);
  const saved = await waitFor(() => api.status(selection.requestId, signal), value => value?.status !== PartnerImportStatus.RUNNING, "the complete saved import", 45000);
  expect(saved, JSON.stringify({ checks: saved?.checks, profiles: fixture.application.partners?.listPartners().map(profile => ({ state: profile.initializationState, error: profile.initializationErrorCode })) })).toMatchObject({ saved: true, status: PartnerImportStatus.COMPLETE }); const taskId = saved!.canonicalSessionId!;
  const partner = (await clients.partner.getPartner({ partnerId: saved!.partnerId })).partner!;
  const home = fixture.application.store.getTarget(partner.homeTargetId).descriptor.workspaceRoot;
  const resources = fixture.application.piResources!.list({ targetId: partner.homeTargetId, kind: "skill" }); expect(resources[0]?.enabled).toBe(true);
  const generation = fixture.application.store.getSession(taskId).descriptor.binding.generation;
  const bridge = fixture.application.mcpRouter!.createPiBridgeSnapshot({ endpoint: `${fixture.application.config.internalOrigin}/internal/mcp`, sessionId: taskId,
    targetId: partner.homeTargetId, expectedPiGeneration: generation });
  expect(bridge.mcpBridge.tools.some(tool => tool.serverId === "joko_imported_connections" && tool.name === "setup_status")).toBe(true);
  const call = async (toolName: string, args: Record<string, unknown>) => {
    const response = await fetch(bridge.mcpBridge.endpoint, { method: "POST", headers: { authorization: `Bearer ${bridge.mcpBridge.token}`, "content-type": "application/json", "x-joko-pi-generation": String(generation) },
      body: JSON.stringify({ requestId: randomUUID(), sessionId: taskId, targetId: partner.homeTargetId, generation, serverId: "joko_imported_connections", toolName, arguments: args }) });
    expect(response.ok).toBe(true); const result = await response.json() as { isError: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(false); return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
  };
  expect(await call("setup_status", {})).toMatchObject({ saved: true, status: "complete" });
  const identityId = preview.entries.find(entry => entry.category === PartnerImportCategory.PERSONALITY)!.id;
  const document = await call("read_document", { document_id: identityId }); expect(document.text).toContain("IDENTITY_END_MARKER"); expect(document.text).not.toContain(secret);
  const execution = await submit(clients.operation, paired.connectionId, sendInputMutation(taskId, BigInt(generation), "Review the full imported context. Do not run any command."));
  const runId = queueRunIdFrom(execution);
  await waitFor(async () => fixture!.application.store.getRun(runId).descriptor.state, value => ["completed", "failed", "aborted"].includes(value), "the published runtime", 45000);
  expect(fixture.application.store.getRun(runId).descriptor.state).toBe("completed");
  expect(JSON.stringify(fixture.providerRequests.map(request => request.body))).toContain("IDENTITY_END_MARKER"); expect(JSON.stringify(fixture.providerRequests)).not.toContain(secret);
  const catalog = await clients.partnerRoutine.listPartnerRoutines({ partnerId: partner.partnerId });
  const imported = catalog.routines.filter(routine => !routine.builtin); expect(imported).toHaveLength(1);
  const routine = imported[0]!; expect(routine.definition).toMatchObject({ name: "Review", prompt: "Review the retained import context.", enabled: false });
  expect(catalog.routines).toEqual(imported);
  await clients.partnerRoutine.runPartnerRoutine({ partnerId: partner.partnerId, expectedPartnerRevision: catalog.partnerRevision, routineId: routine.id, expectedRevision: routine.revision, requestId: "product_import_routine_run" });
  const history = await waitFor(() => clients.partnerRoutine.listPartnerRoutineRuns({ partnerId: partner.partnerId, routineId: routine.id }), value => value.runs[0]?.status === RoutineRunStatus.SUCCESS || value.runs[0]?.status === RoutineRunStatus.FAILED, "the imported routine", 45000);
  expect(history.runs[0]?.status).toBe(RoutineRunStatus.SUCCESS);
  expect((await readFile(join(root, "data", "orchestrator.db"))).includes(Buffer.from(secret))).toBe(false);
  await expect(fixture.anonymous.partnerImport.getPartnerImportStatus({ requestId: selection.requestId })).rejects.toMatchObject({ code: Code.Unauthenticated });
  const unselectedBody = "Authorization: <PLACEHOLDER>\nUNSELECTED_TEMPLATE_BODY";
  const unselected = await installLocalSkill(fixture, paired, "unselected-template", unselectedBody);
  const connections = await clients.partner.getPartnerConnections({ partnerId: partner.partnerId });
  expect(connections.connections?.entries.find(entry => entry.id === unselected.skill.skillId)).toMatchObject({ available: true });
  expect(connections.connections?.skills?.ids).not.toContain(unselected.skill.skillId);
  expect(JSON.stringify(connections, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value)).not.toContain("UNSELECTED_TEMPLATE_BODY");
  const beforeRestart = await clients.partnerRoutine.listPartnerRoutines({ partnerId: partner.partnerId });
  const port = Number(new URL(fixture.baseUrl).port); const internalPort = Number(new URL(fixture.application.config.internalOrigin).port);
  await fixture.close(); fixture = await RealPiSystemFixture.start({ rootDirectory: root, keepRoot: true, port, internalPort, enableInternalServer: true, agentImportSources: sources }); clients = fixture.clients(paired.authKey);
  expect((await clients.partnerImport.getPartnerImportStatus({ requestId: selection.requestId })).result).toEqual(saved);
  expect((await clients.partner.getPartner({ partnerId: partner.partnerId })).partner?.canonicalSessionId).toBe(taskId);
  const restoredCatalog = await clients.partnerRoutine.listPartnerRoutines({ partnerId: partner.partnerId });
  expect(restoredCatalog.routines).toEqual(beforeRestart.routines);
  expect(restoredCatalog.routines.filter(value => value.id === routine.id)).toHaveLength(1);
  expect(restoredCatalog.routines.find(value => value.id === routine.id)?.definition).toEqual(routine.definition);
  expect(restoredCatalog.routines.filter(value => value.builtin)).toEqual([]);
  expect((await clients.partnerRoutine.listPartnerRoutineRuns({ partnerId: partner.partnerId, routineId: routine.id })).runs[0]?.id).toBe(history.runs[0]?.id);
  expect(fixture.application.store.getTarget(partner.homeTargetId).descriptor.workspaceRoot).toBe(home);
  const restoredConnections = await clients.partner.getPartnerConnections({ partnerId: partner.partnerId });
  expect(restoredConnections.connections?.entries.find(entry => entry.id === unselected.skill.skillId)).toMatchObject({ available: true });
  const restoredGeneration = fixture.application.store.getSession(taskId).descriptor.binding.generation;
  const continued = await submit(clients.operation, paired.connectionId,
    sendInputMutation(taskId, BigInt(restoredGeneration), "Continue using the imported Partner's own instructions."));
  const continuedRun = queueRunIdFrom(continued);
  await waitFor(async () => fixture!.application.store.getRun(continuedRun).descriptor.state,
    value => ["completed", "failed", "aborted"].includes(value), "the restored Partner with an unselected template", 45000);
  expect(fixture.application.store.getRun(continuedRun).descriptor.state).toBe("completed");
  expect((await clients.session.listRuntimeCommands({ sessionId: taskId })).commands.some(command => command.resourceId === unselected.skill.skillId)).toBe(false);
  expect(JSON.stringify(fixture.providerRequests)).not.toContain("UNSELECTED_TEMPLATE_BODY");
  await clients.partner.deletePartner({ requestId: "product_import_delete_request", partnerId: partner.partnerId, expectedRevision: (await clients.partner.getPartner({ partnerId: partner.partnerId })).partner!.revision, keepLocalProject: false, confirmName: partner.displayName });
  const deletedImport = await fixture.application.partnerImports?.status(selection.requestId, { ownerKey: "service-check", assertCurrent() {} });
  expect(deletedImport?.status).toBe("needs-attention");
}, 150000);

it("activates the already installed engineer Partner after the Owner configures the directory default", async () => {
  fixture = await RealPiSystemFixture.start({ keepRoot: true, enableInternalServer: true });
  const { application } = fixture;
  const paired = await fixture.pair("Package Owner");
  let clients = paired.clients;
  const importApi = (rpc: typeof clients.partnerImport) => createPartnerImportApi({ rpc, ownerKey: paired.connectionId,
    controllerId: "partner-discovery", assertCurrent() {}, newRequestId: randomUUID });
  const signal = new AbortController().signal;
  const api = importApi(clients.partnerImport);
  expect((await clients.partner.getPartnerDirectory({})).directory?.defaultCapabilities).toBeUndefined();
  const entry = (await api.packages("en", signal)).find(item => item.packageId === "engineer-bot")!;
  expect(entry).toMatchObject({ packageVersion: "0.1.0", packageHash: expect.stringMatching(/^[a-f0-9]{64}$/u) });
  const admitted = await api.invitePackage(entry, "en", signal);
  const saved = await application.partnerImports!.waitForRequest(admitted.requestId);
  expect(saved).toMatchObject({ saved: true, status: "complete" });
  expect(saved.canonicalSessionId).toBeUndefined();
  const pending = (await clients.partner.getPartner({ partnerId: saved.partnerId })).partner!;
  expect(pending).toMatchObject({ initializationState: PartnerInitializationState.ERROR, usesDirectoryDefaults: true,
    initializationErrorCode: PartnerInitializationErrorCode.MODEL_UNAVAILABLE });
  expect(application.store.listSessions({ targetId: pending.homeTargetId })).toHaveLength(0);
  const installedRoutine = application.partnerRoutines!.engine.list(pending.partnerId).find(routine => routine.builtin === undefined)!;
  expect(installedRoutine.enabled).toBe(false);

  const rootDirectory = fixture.rootDirectory;
  const port = Number(new URL(fixture.baseUrl).port);
  const internalPort = Number(new URL(application.config.internalOrigin).port);
  await fixture.close();
  fixture = await RealPiSystemFixture.start({ rootDirectory, port, internalPort, keepRoot: true, enableInternalServer: true });
  clients = fixture.clients(paired.authKey);
  const currentApi = importApi(clients.partnerImport);
  const directory = (await clients.partner.getPartnerDirectory({})).directory!;
  const capabilities = { modelChain: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, fastMode: false }],
    permissionMode: PermissionMode.ASK, planMode: false, inputHandoff: true };
  const changed = await clients.partner.updatePartnerDefaults({ expectedDirectoryRevision: directory.revision, capabilities });
  const ready = changed.affectedPartners.find(partner => partner.partnerId === pending.partnerId)!;
  expect(ready).toMatchObject({ partnerId: pending.partnerId, homeTargetId: pending.homeTargetId, displayName: pending.displayName,
    initializationState: PartnerInitializationState.READY, usesDirectoryDefaults: true, canonicalSessionId: expect.any(String) });
  const sessionId = ready.canonicalSessionId!;
  expect(await currentApi.status(admitted.requestId, signal)).toMatchObject({ requestId: admitted.requestId,
    partnerId: pending.partnerId, canonicalSessionId: sessionId, saved: true, status: PartnerImportStatus.COMPLETE });
  expect(fixture.application.piResources!.list({ targetId: pending.homeTargetId, kind: "skill" })).toHaveLength(3);
  expect(fixture.application.store.listMakerMemoryEntries({ targetId: pending.homeTargetId, kind: "reference" })).toHaveLength(1);
  expect((await clients.partnerRoutine.listPartnerRoutines({ partnerId: pending.partnerId })).routines.find(routine => routine.id === installedRoutine.id)
    ?.definition?.enabled).toBe(false);
  const digest = createHash("sha256").update(JSON.stringify([sessionId, `package-welcome-${admitted.requestId}`])).digest("hex");
  const opening = fixture.application.store.findEvent(`import-message-${digest}`);
  expect(opening).toMatchObject({ sessionId, payload: { type: "message_complete", role: "assistant", blocks: [
    { kind: "text", text: expect.stringMatching(/\S/u) }
  ] } });

  await clients.partner.updatePartnerDefaults({ expectedDirectoryRevision: changed.directory!.revision, capabilities });
  expect(fixture.application.store.listSessions({ targetId: pending.homeTargetId }).map(item => item.descriptor.id)).toEqual([sessionId]);
  expect(fixture.application.store.listEvents({ sessionId }).filter(event => event.id === opening?.id)).toHaveLength(1);
  expect(await currentApi.invitePackage(entry, "en", signal)).toMatchObject({ requestId: admitted.requestId, canonicalSessionId: sessionId });

  const original = (await clients.partner.getPartner({ partnerId: ready.partnerId })).partner!;
  await clients.partner.deletePartner({ requestId: randomUUID(), partnerId: original.partnerId, expectedRevision: original.revision,
    keepLocalProject: false, confirmName: original.displayName });
  expect(fixture.application.store.getSession(sessionId).descriptor.deletedAt).toBeDefined();
  const available = (await currentApi.packages("en", signal)).find(row => row.packageId === entry.packageId)!;
  expect(available.installation).toBeUndefined();
  const reinstall = await currentApi.invitePackage(available, "en", signal);
  expect(reinstall.requestId).not.toBe(admitted.requestId);
  const replacement = await fixture.application.partnerImports!.waitForRequest(reinstall.requestId);
  expect(replacement).toMatchObject({ status: "complete", saved: true, canonicalSessionId: expect.any(String) });
  expect(replacement.partnerId).not.toBe(original.partnerId);
  expect(replacement.canonicalSessionId).not.toBe(sessionId);
  const freshId = replacement.canonicalSessionId!;
  const fresh = createHash("sha256").update(JSON.stringify([freshId, `package-welcome-${reinstall.requestId}`])).digest("hex");
  expect(await currentApi.invitePackage(entry, "en", signal)).toMatchObject({ requestId: reinstall.requestId, canonicalSessionId: freshId });
  const messages = fixture.application.store.listEvents({ sessionId: freshId }).filter(event => event.payload.type === "message_complete");
  expect(messages).toMatchObject([{ id: `import-message-${fresh}`, sessionId: freshId, payload: { role: "assistant", blocks: [
    { kind: "text", text: expect.stringMatching(/\S/u) }
  ] } }]);
  expect(fixture.application.store.getSession(sessionId).descriptor.deletedAt).toBeDefined();
}, 150000);

it("retries the failed installed skill and writes one opening to the original ready Partner task", async () => {
  fixture = await RealPiSystemFixture.start({ enableInternalServer: true });
  const { application } = fixture;
  const { clients, connectionId } = await fixture.pair("Package retry Owner");
  const directory = (await clients.partner.getPartnerDirectory({})).directory!;
  await clients.partner.updatePartnerDefaults({ expectedDirectoryRevision: directory.revision, capabilities: {
    modelChain: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, fastMode: false }],
    permissionMode: PermissionMode.ASK, planMode: false, inputHandoff: true
  } });
  const api = createPartnerImportApi({ rpc: clients.partnerImport, ownerKey: connectionId,
    controllerId: "partner-discovery", assertCurrent() {}, newRequestId: randomUUID });
  const signal = new AbortController().signal;
  const entry = (await api.packages("en", signal)).find(item => item.packageId === "engineer-bot")!;
  const entryId = "skill-engineer-bot-ops";
  const slug = `engineer-bot-ops-${createHash("sha256").update(JSON.stringify(entryId)).digest("hex").slice(0, 16)}`;
  const homes = join(application.config.dataDirectory, "partner-homes");
  let failedDestination: string | undefined;
  const lstat = fs.lstat.bind(fs);
  // Fail the exact destination read once, before the original staging write.
  const denied = vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
    const [path] = args;
    if (typeof path === "string" && path.startsWith(homes + sep) && basename(path) === slug
      && dirname(path).endsWith(join(".agents", "skills")) && failedDestination === undefined) {
      failedDestination = path;
      throw Object.assign(new Error("Fixture skill destination is temporarily inaccessible."), { code: "EACCES" });
    }
    return lstat(...args);
  }) as typeof fs.lstat);
  let requestId: string;
  try {
    requestId = (await api.invitePackage(entry, "en", signal)).requestId;
    await application.partnerImports!.waitForRequest(requestId);
  } finally { denied.mockRestore(); }
  expect(failedDestination).toBeDefined();
  await expect(fs.lstat(failedDestination!)).rejects.toMatchObject({ code: "ENOENT" });
  const failed = (await api.status(requestId, signal))!;
  const sessionId = failed.canonicalSessionId!;
  expect(failed).toMatchObject({ saved: true, status: PartnerImportStatus.NEEDS_ATTENTION, canonicalSessionId: expect.any(String) });
  expect(failed.checks.filter(check => check.status === PartnerImportCheckStatus.NEEDS_ATTENTION)).toMatchObject([
    { entryId, message: "IMPORT_PERMISSION_DENIED" }
  ]);
  expect(failed.savedEntryIds).not.toContain(entryId);
  const partner = (await clients.partner.getPartner({ partnerId: failed.partnerId })).partner!;
  expect(partner).toMatchObject({ initializationState: PartnerInitializationState.READY, canonicalSessionId: sessionId });
  const installed = () => application.piResources!.list({ targetId: partner.homeTargetId, kind: "skill" });
  const otherSkills = installed().map(resource => resource.id);
  expect(otherSkills).toHaveLength(2);
  const routines = () => clients.partnerRoutine.listPartnerRoutines({ partnerId: partner.partnerId });
  const earlier = (await routines()).routines.find(routine => !routine.builtin)!;
  expect(earlier.definition?.enabled).toBe(false);
  const welcomeId = `import-message-${createHash("sha256").update(JSON.stringify([sessionId, `package-welcome-${requestId}`])).digest("hex")}`;
  expect(application.store.findEvent(welcomeId)).toBeUndefined();

  expect(await api.invitePackage(entry, "en", signal)).toMatchObject({ requestId });
  await application.partnerImports!.waitForRequest(requestId);
  const recovered = (await api.status(requestId, signal))!;
  expect(recovered).toMatchObject({ partnerId: failed.partnerId, canonicalSessionId: sessionId, status: PartnerImportStatus.COMPLETE });
  expect(recovered.checks.filter(check => check.entryId === entryId)).toMatchObject([{ status: PartnerImportCheckStatus.COPIED }]);
  expect(recovered.savedEntryIds.filter(id => id === entryId)).toEqual([entryId]);
  expect(installed().map(resource => resource.id)).toEqual(expect.arrayContaining(otherSkills));
  expect(installed()).toHaveLength(3);
  const resourceId = `imported_skill_${createHash("sha256").update(JSON.stringify([partner.partnerId, entryId])).digest("hex").slice(0, 40)}`;
  expect(installed().find(resource => resource.id === resourceId)).toMatchObject({ enabled: true });
  expect((await routines()).routines.find(routine => routine.id === earlier.id)?.definition?.enabled).toBe(false);
  expect(application.store.findEvent(welcomeId)).toMatchObject({ sessionId,
    payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: expect.stringMatching(/\S/u) }] } });
  expect(await api.invitePackage(entry, "en", signal)).toEqual(recovered);
  expect(application.store.listEvents({ sessionId }).filter(event => event.id === welcomeId)).toHaveLength(1);
}, 150000);
