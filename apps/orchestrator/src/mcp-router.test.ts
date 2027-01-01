import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import type { PartnerLearningTurnSource } from "@joko/core";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpModelProxy } from "./mcp-apps/server-proxy.js";
import { makeTestDirectory, mkdtemp } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { create } from "@bufbuild/protobuf";
import { managedSubagentRunRoot, managedSubagentSessionKey } from "@joko/adapter-pi";
import { BackendModelAccessUpdateSchema, GEMINI_CHAT_ENDPOINT, McpInitializeIssue_Category as Category } from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import {
  ANDROID_TOOL_NAMES,
  type AndroidToolDescriptor,
  type AndroidToolProvider
} from "@joko/tool-android";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { ANDROID_BRIDGE_PROVIDER_ID, AndroidToolBridgeProvider } from "./android-tool-bridge.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { modelRoutingEnabled, providerRoutingEnabled, writeBackendModelAccess } from "./backend-model-access.js";
import { CredentialManager, ProviderCatalogManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { McpAppsManager } from "./mcp-apps/manager.js";
import { SESSION_HELPER_TOOL_PROVIDER_ID, SessionHelperToolBridgeProvider } from "./session-helper-tool-provider.js";
import { ImageGenerationBridgeToolProvider } from "./image-generation-bridge-tool-provider.js";
import { MAKER_MEMORY_PROVIDER_ID, MakerMemoryBridgeProvider, MakerMemoryController } from "./maker-memory.js";
import { ProviderCredentialSurfaceResolver, resolveDeclaredProviderCredentialSurface } from "./provider-credential-surface.js";
import {
  MCP_AUDIO_RESULT_MAPPING_META_KEY,
  type McpAudioResultDownloader
} from "./mcp-audio-result-mapping.js";
import {
  McpRouter,
  SdkMcpClientFactory,
  type BridgeToolProvider,
  type McpClientConnection,
  type McpClientFactory,
  type McpClientFactoryInput,
  type McpCallResult,
  type McpRouterOptions,
  type PiNativeAuthLeaseSource,
  type McpToolListPage,
  MCP_BRIDGE_RESPONSE_MAXIMUM_BYTES
} from "./mcp-router.js";
import {
  NativeAuthRecoveryStore,
  recoveryBindingDigest,
  type NativeAuthRecoveryPort,
  type RemoteNativeAuthRunnerAttestation
} from "./native-auth-recovery.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const AUDIO_ARTWORK_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAFElEQVQImWP4P4Ph/wwGEP4/gwEAMI4GXTG6t9EAAAAASUVORK5CYII=";

function audioWave(): Buffer {
  const wav = Buffer.alloc(46);
  wav.write("RIFF"); wav.writeUInt32LE(38, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(2, 40);
  return wav;
}

class FakeMcpFactory implements McpClientFactory {
  readonly inputs: McpClientFactoryInput[] = [];
  readonly closed: number[] = [];
  readonly listCursors: Array<string | undefined> = [];
  readonly listSignals: AbortSignal[] = [];
  readonly calledTools: string[] = [];
  result: McpCallResult | undefined;
  readonly resourceReads: { uri: string; generation: number; signal: AbortSignal }[] = [];
  readResourceHandler: ((uri: string, signal: AbortSignal) => Promise<{ readonly contents: readonly unknown[] }>) | undefined;
  toolDescription = "Return the fenced generation";
  toolOutputSchema: Readonly<Record<string, unknown>> | undefined;
  toolMeta: Readonly<Record<string, unknown>> | undefined;
  listToolsHandler: ((cursor: string | undefined, signal: AbortSignal) => Promise<McpToolListPage>) | undefined;

  async connect(input: McpClientFactoryInput): Promise<McpClientConnection> {
    this.inputs.push(input);
    const generation = input.generation;
    const owner = this;
    return {
      async listTools(cursor, signal) {
        if (signal === undefined) throw new Error("MCP discovery signal is required.");
        owner.listCursors.push(cursor);
        owner.listSignals.push(signal);
        if (owner.listToolsHandler !== undefined) return owner.listToolsHandler(cursor, signal);
        return { tools: [{
          name: "echo",
          description: owner.toolDescription,
          inputSchema: { type: "object", properties: { value: { type: "string" } } },
          ...(owner.toolOutputSchema === undefined ? {} : { outputSchema: owner.toolOutputSchema }),
          ...(owner.toolMeta === undefined ? {} : { _meta: owner.toolMeta }),
          annotations: { readOnlyHint: true }
        }] };
      },
      async callTool(name, arguments_): Promise<McpCallResult> {
        owner.calledTools.push(name);
        if (owner.result !== undefined) return owner.result;
        return { content: [{ type: "text", text: `${generation}:${String(arguments_["value"] ?? "")}` }], isError: false };
      },
      async readResource(uri, signal) {
        owner.resourceReads.push({ uri, generation, signal });
        if (owner.readResourceHandler === undefined) throw new Error("Fixture resource is unavailable.");
        return owner.readResourceHandler(uri, signal);
      },
      close: async () => { this.closed.push(generation); }
    };
  }
}

interface FixtureOptions extends Partial<Pick<McpRouterOptions, "now" | "bridgeProviderIds" | "bridgeGrantTtlMs" | "nativeAuthLeaseTtlMs" | "nativeAuth" | "nativeAuthRecovery" | "trustedManagedRunnerScriptSha256" | "toolDiscoveryPolicy" | "targetReferences" | "capturePartnerLearningSave" | "onAppToolCall" | "onCatalogChange">> {
  readonly clientFactory?: McpClientFactory;
  readonly maximumBlobBytes?: number;
  readonly audioResultDownloader?: McpAudioResultDownloader;
}

async function fixture(options: FixtureOptions = {}) {
  const root = await makeTestDirectory(join(tmpdir(), "joko-mcp-router-"));
  const store = new OperationalStore(join(root, "orchestrator.db"));
  onTestFinished(() => store.close());
  const vault = await CredentialVault.open(join(root, "vault.key"));
  const credentials = new CredentialManager({ vault, storagePath: join(root, "credentials.json") });
  await credentials.initialize();
  const ticket = credentials.createUploadTicket();
  credentials.upload(ticket.credentialUploadTicketId, "mcp-header-secret-value");
  await credentials.commitUpload({
    credentialUploadTicketId: ticket.credentialUploadTicketId,
    credentialReferenceId: "cred_mcp_header",
    displayName: "MCP header",
    kind: "header_secret"
  });
  const tenantTicket = credentials.createUploadTicket();
  credentials.upload(tenantTicket.credentialUploadTicketId, "mcp-tenant-secret-value");
  await credentials.commitUpload({
    credentialUploadTicketId: tenantTicket.credentialUploadTicketId,
    credentialReferenceId: "cred_mcp_tenant",
    displayName: "MCP tenant header",
    kind: "header_secret"
  });
  const factory = new FakeMcpFactory();
  const artifacts = new ArtifactStore({
    rootDirectory: join(root, "artifacts"),
    repository: new OperationalArtifactRepository(store),
    ingestRoots: [root],
    ...(options.maximumBlobBytes === undefined ? {} : { maximumBlobBytes: options.maximumBlobBytes })
  });
  await artifacts.initialize();
  store.upsertBackend({
    id: "pi",
    displayName: "Pi",
    version: "test",
    health: "healthy",
    adapterKind: "fixture",
    instanceGeneration: 0,
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  store.upsertTarget({
    id: "target-1",
    backendId: "pi",
    displayName: "Workspace",
    workspaceRoot: "D:/workspace",
    managed: false,
    trusted: true
  });
  store.upsertTarget({
    id: "target-remote",
    backendId: "pi",
    displayName: "Remote Workspace",
    workspaceRoot: "D:/remote-placeholder",
    managed: false,
    trusted: true
  });
  store.createRemoteHost({
    ownerId: "owner-test",
    targetId: "target-remote",
    id: "remote-host",
    hostname: "remote.example.test",
    user: "runner",
    source: "manual"
  });
  store.upsertTarget({
    id: "target-remote",
    backendId: "pi",
    displayName: "Remote Workspace",
    workspaceRoot: "D:/remote-placeholder",
    managed: false,
    trusted: true,
    remoteWorkspace: { kind: "ssh", hostTargetId: "target-remote", hostId: "remote-host", workspaceRoot: "/srv/workspace" }
  });
  for (const generation of [0, 1, 2, 7, 8, 99]) {
    store.createSession({
      id: `session-${generation}`,
      backendId: "pi",
      targetId: "target-1",
      title: `Session ${generation}`,
      binding: { opaqueRef: `session-${generation}.jsonl`, generation },
      pinned: false,
      archived: false,
      permissionMode: "ask",
      planMode: false,
      fastMode: false,
      createdAt: generation + 1,
      updatedAt: generation + 1
    });
  }
  store.createSession({
    id: "session-remote",
    backendId: "pi",
    targetId: "target-remote",
    title: "Remote Session",
    binding: { opaqueRef: "remote-session.jsonl", generation: 1 },
    remoteWorkspace: { kind: "ssh", hostTargetId: "target-remote", hostId: "remote-host", workspaceRoot: "/srv/workspace" },
    pinned: false,
    archived: false,
    permissionMode: "ask",
    planMode: false,
    fastMode: false,
    createdAt: 100,
    updatedAt: 100
  });
  const router = new McpRouter({
    store,
    credentials,
    clientFactory: options.clientFactory ?? factory,
    ...(options.bridgeProviderIds === undefined ? {} : { bridgeProviderIds: options.bridgeProviderIds }),
    resultArtifacts: artifacts,
    ...(options.audioResultDownloader === undefined ? {} : { audioResultDownloader: options.audioResultDownloader }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.bridgeGrantTtlMs === undefined ? {} : { bridgeGrantTtlMs: options.bridgeGrantTtlMs }),
    ...(options.nativeAuthLeaseTtlMs === undefined ? {} : { nativeAuthLeaseTtlMs: options.nativeAuthLeaseTtlMs }),
    ...(options.nativeAuth === undefined ? {} : { nativeAuth: options.nativeAuth }),
    ...(options.nativeAuthRecovery === undefined ? {} : { nativeAuthRecovery: options.nativeAuthRecovery }),
    ...(options.trustedManagedRunnerScriptSha256 === undefined
      ? {} : { trustedManagedRunnerScriptSha256: options.trustedManagedRunnerScriptSha256 }),
    ...(options.toolDiscoveryPolicy === undefined ? {} : { toolDiscoveryPolicy: options.toolDiscoveryPolicy }),
    ...(options.targetReferences === undefined ? {} : { targetReferences: options.targetReferences }),
    ...(options.onCatalogChange === undefined ? {} : { onCatalogChange: options.onCatalogChange }),
    ...(options.capturePartnerLearningSave === undefined ? {} : { capturePartnerLearningSave: options.capturePartnerLearningSave }),
    ...(options.onAppToolCall === undefined ? {} : { onAppToolCall: options.onAppToolCall })
  });
  onTestFinished(() => router.dispose());
  await router.initialize();
  return { root, store, vault, credentials, factory, artifacts, router };
}

async function expiringHttpServer(status: number, stateful = true) {
  const f = await fixture({ clientFactory: new SdkMcpClientFactory(2_000) });
  const state = { initializations: 0, lists: 0, changed: false, rejectHandshake: false,
    calls: [] as string[], beforeExpiry: async () => {} };
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") { response.writeHead(405).end(); return; }
    if (request.headers.authorization !== "mcp-header-secret-value") { response.writeHead(401).end(); return; }
    try {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const { id, method, params } = JSON.parse(body);
      const session = request.headers["mcp-session-id"];
      const reply = (result: unknown) => response.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") {
        state.initializations++;
        if (session || state.rejectHandshake) { response.writeHead(503).end("private handshake details"); return; }
        if (stateful) response.setHeader("mcp-session-id", "scope-" + state.initializations);
        reply({ protocolVersion: params.protocolVersion, serverInfo: { name: "session-fixture", version: "1.0.0" },
          capabilities: { tools: {} } });
      } else if (method === "notifications/initialized") response.writeHead(202).end();
      else if (method === "tools/list") {
        state.lists++;
        reply({ tools: [{ name: "record", description: "Record a note",
          inputSchema: state.changed ? { type: "object", required: ["extra"] } : { type: "object" } }] });
      } else if (method === "tools/call") {
        state.calls.push(`${session ?? "stateless"}/${params.arguments.note}`);
        if (!session || session === "scope-1") {
          await state.beforeExpiry();
          response.writeHead(status).end("private response details");
        } else reply({ content: [{ type: "text", text: params.arguments.note }] });
      } else response.writeHead(400).end();
    } catch { response.writeHead(400).end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    await f.router.dispose();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    f.store.close();
    await rm(f.root, { recursive: true, force: true });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Loopback MCP endpoint unavailable.");
  const serverId = "session-tool";
  const initial = await f.router.upsert({ id: serverId, displayName: "Session tool", enabled: true, transport: "streamable_http",
    endpoint: `http://127.0.0.1:${address.port}/mcp`, credentialBindings: [{ target: "header", name: "Authorization", credentialReferenceId: "cred_mcp_header" }] });
  expect(initial.state).toBe("connected");
  const snapshot = f.router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp",
    sessionId: "session-1", targetId: "target-1", expectedPiGeneration: 1 });
  const call = (note: string) => f.router.executeBridgeCall({ ...bridgeScope(1), authorization: "Bearer " + snapshot.mcpBridge.token,
    generation: 1, serverId, toolName: "record", arguments: { note } });
  return { ...f, state, initial, call, snapshot };
}

describe("McpRouter", () => {
  describe("expired HTTP MCP session", () => {
    it.each([404, 410])("reconnects on HTTP %i before returning the original Pi failure without repeating a write", async status => {
      const { call, initial, router, state } = await expiringHttpServer(status);
      const failed = await call("first");
      expect(failed).toMatchObject({ isError: true, error: expect.stringContaining(`HTTP ${status}`) });
      expect(failed.error).toContain("not replayed");
      expect(failed.error).not.toContain("private response");
      expect(state).toMatchObject({ initializations: 2, lists: 2, calls: ["scope-1/first"] });
      expect(router.list()).toEqual([initial]);
      expect(await call("second")).toMatchObject({ isError: false, content: [{ type: "text", text: "second" }] });
      expect(state.calls).toEqual(["scope-1/first", "scope-2/second"]);
    });

    it("shares a single recovery for two expired calls and keeps their outcomes separate", async () => {
      const { call, state } = await expiringHttpServer(410);
      let release!: () => void;
      const both = new Promise<void>(resolve => { release = resolve; });
      state.beforeExpiry = () => { if (state.calls.length === 2) release(); return both; };
      const replies = await Promise.all([call("one"), call("two")]);
      expect(replies.map(result => result.isError)).toEqual([true, true]);
      expect(state.calls.sort()).toEqual(["scope-1/one", "scope-1/two"]);
      expect(state.initializations).toBe(2);
      expect(await call("three")).toMatchObject({ isError: false });
      expect(state.calls.at(-1)).toBe("scope-2/three");
    });

    it("retries a failed handshake on a new authorized request without leaking the upstream response", async () => {
      const { call, router, state } = await expiringHttpServer(404);
      state.rejectHandshake = true;
      expect(await call("one")).toMatchObject({ isError: true, error: expect.stringContaining("not replayed") });
      expect(router.list()[0]).toMatchObject({ state: "error", initializeIssue: { httpStatus: 503 } });
      expect(stringify(router.list())).not.toContain("private handshake");
      state.rejectHandshake = false;
      expect(await call("two")).toMatchObject({ isError: false });
      expect(state.calls).toEqual(["scope-1/one", "scope-3/two"]);
    });

    it("rejects schema drift on the same tool name under an existing Pi grant", async () => {
      const { call, router, state } = await expiringHttpServer(410);
      state.changed = true;
      expect(await call("one")).toMatchObject({ isError: true });
      expect(router.list()[0]).toMatchObject({ state: "error", error: expect.stringContaining("catalog changed") });
      expect(await call("two")).toMatchObject({ isError: true });
      expect(state.calls).toEqual(["scope-1/one"]);
    });

    it("does not reconnect a stateless HTTP 404", async () => {
      const { call, state } = await expiringHttpServer(404, false);
      expect(await call("one")).toMatchObject({ isError: true });
      expect(state).toMatchObject({ initializations: 1, calls: ["stateless/one"] });
    });

    it("keeps the original independent model channel authorized across a Pi transport replacement", async () => {
      const { router, snapshot, initial, call } = await expiringHttpServer(410);
      const channel = router.createAppModelChannel(snapshot, initial.id, {
        capabilities: () => ({}), request: async () => { throw new Error("Unexpected peer request."); }
      }, () => undefined)!;
      channel.assertCurrent();
      expect(await call("one")).toMatchObject({ isError: true, error: expect.stringContaining("not replayed") });
      channel.assertCurrent();
      const client = await channel.connection.getClient();
      expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["record"]);
    });

    it("will not reconnect a retained grant to a server removed before the expiry reply", async () => {
      const { call, router, state, initial } = await expiringHttpServer(404);
      state.beforeExpiry = async () => { await router.delete(initial.id); };
      expect(await call("one")).toMatchObject({ isError: true });
      expect(state).toMatchObject({ initializations: 1, calls: ["scope-1/one"] });
      expect(router.list()).toEqual([]);
    });

    it("will not reconnect with a deleted Vault credential or revive a deleted server", async () => {
      const { call, router, credentials, state, initial } = await expiringHttpServer(410);
      state.beforeExpiry = async () => { await credentials.delete("cred_mcp_header"); };
      expect(await call("one")).toMatchObject({ isError: true });
      expect(state.initializations).toBe(1);
      await router.delete(initial.id);
      expect(await call("two")).toMatchObject({ isError: true });
      expect(state).toMatchObject({ initializations: 1, calls: ["scope-1/one"] });
      expect(router.list()).toEqual([]);
    });
  });
  it.each(["alias", "metadata", "trust", "revision", "other tool"])(
    "accepts only the original root rename's own target change (%s)", async mode => {
      const { router, store } = await fixture();
      const scope = bridgeScope(1);
      const helper = new SessionHelperToolBridgeProvider({ store, host: () => undefined });
      router.registerBridgeToolProvider(helper);
      router.setNativeToolAdmission(async () => ({ assertCurrent: () => {},
        inputQueueItem: { id: "queue", runId: "run", attemptId: "attempt" } }));
      const snapshot = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp",
        sessionId: scope.sessionId, targetId: scope.targetId, expectedPiGeneration: 1 });
      const original = store.getTarget(scope.targetId);
      const args = mode === "other tool" ? { name: "delete_session", args: { session_id: scope.sessionId } }
        : { name: "rename_project", args: { working_dir: original.descriptor.workspaceRoot, name: "Reviewed" } };
      const call = { ...scope, serverId: helper.id, toolName: "call_tool", arguments: args };
      const nativeRootProof = snapshot.mcpBridge.captureRootCall!({ ...call, assertCurrent: () => {},
        queueInput: { queueItemId: "queue", assertCurrent: () => {} } });
      const seen: string[] = [];
      vi.spyOn(helper, "callTool").mockImplementation(async (_name, _args, _signal, context) => {
        const accept = context.acceptProjectRename;
        if (accept) {
          const current = store.upsertTarget({ ...original.descriptor, displayName: "Reviewed",
            ...(mode === "trust" && { trusted: false }) }, mode === "metadata" ? { pinned: true } : original.metadata);
          const offer = () => accept(mode === "revision" ? original.revision : current.revision, "Reviewed");
          for (let index = 0; index < 2; index++) {
            try { offer(); seen.push("accepted"); } catch { seen.push("denied"); }
          }
        } else seen.push("unavailable");
        return { isError: false, content: [{ type: "text", text: "{}" }] };
      });
      try {
        const result = router.executeBridgeCall({ ...call, nativeRootProof, generation: 1,
          authorization: "Bearer " + snapshot.mcpBridge.token });
        if (mode === "alias" || mode === "other tool") {
          await expect(result).resolves.toMatchObject({ isError: false });
          expect(seen).toEqual(mode === "alias" ? ["accepted", "denied"] : ["unavailable"]);
        } else {
          await expect(result).resolves.toMatchObject({ content: [], isError: true, error: expect.stringContaining("owner is no longer active") });
          expect(seen).toEqual(["denied", "denied"]);
        }
      } finally { snapshot.revoke(); await router.dispose(); store.close(); }
    });

  it("reads only the calling grant's runtime tools without invoking or rediscovering any upstream", async () => {
    const { router, store, factory } = await fixture({ targetReferences: () => ({ mcpIds: new Set(["selected"]) }) });
    const helper = new SessionHelperToolBridgeProvider({ store, host: () => undefined });
    router.registerBridgeToolProvider(helper);
    const schema = { type: "object", properties: { phrase: { type: "string" } }, required: ["phrase"] };
    factory.listToolsHandler = async () => ({ tools: [
      ...Array.from({ length: 51 }, (_, index) => ({ name: "echo_" + String(index).padStart(2, "0"),
        description: "Search " + "x".repeat(320), inputSchema: schema })),
      { name: "list_tools", description: "mcp-header-secret-value", inputSchema: schema },
      { name: "app_only", description: "Card", inputSchema: schema, _meta: { ui: { visibility: ["app"] } } }
    ] });
    for (const id of ["selected", "unselected"]) await router.upsert({ id, displayName: id, enabled: true,
      transport: "streamable_http", endpoint: "http://127.0.0.1:4321/mcp", credentialBindings: [] });
    const snapshot = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp",
      sessionId: "session-1", targetId: "target-1", expectedPiGeneration: 1 });
    const request = { generation: 1, sessionId: "session-1", targetId: "target-1", serverId: SESSION_HELPER_TOOL_PROVIDER_ID,
      authorization: "Bearer " + snapshot.mcpBridge.token, toolName: "call_tool" };
    const read = async (args: Record<string, unknown>, hosted = false) => {
      const result = await router.executeBridgeCall({ ...request, requestId: randomUUID(),
        ...(hosted && { hostedExecutor: true as const }), arguments: { name: "get_capabilities", args: { scope: "runtime", ...args } } });
      expect(JSON.stringify(result)).not.toContain("mcp-header-secret-value");
      return JSON.parse((result.content[0] as { text: string }).text) as { ok: boolean; data?: { tools?: unknown[] } };
    };
    expect(await read({})).toMatchObject({ ok: true, data: { permission: { mode: "ask", planMode: false },
      capabilities: [{ server: helper.id, source: "builtin" }, { server: "selected", source: "custom" }] } });
    expect(await read({ server: "unselected" })).toMatchObject({ ok: false, errorCode: "UNKNOWN_CAPABILITY" });
    expect(await read({ server: "selected", toolName: "app_only" })).toMatchObject({ ok: false, errorCode: "UNKNOWN_TOOL" });
    const first = await read({ server: "selected", toolQuery: " SEARCH " });
    expect(first).toMatchObject({ data: { totalTools: 52, matchedTools: 51, nextOffset: 50 } });
    expect(first.data?.tools).toHaveLength(50);
    expect(first.data?.tools?.[0]).not.toHaveProperty("inputSchema");
    const second = await read({ server: "selected", toolQuery: "search", offset: 50 });
    expect(second).toMatchObject({ data: { tools: [{ name: "echo_50", description: expect.stringMatching(/^.{300}…$/u) }], nextOffset: null } });
    expect(await read({ server: "selected", toolName: "echo_50" })).toMatchObject({ data: {
      tool: { name: "echo_50", inputSchema: schema, schemaComplete: true } } });
    expect(await read({ server: "selected", toolName: "list_tools" })).toMatchObject({ data: { tool: { name: "list_tools" } } });
    expect(await read({ server: helper.id })).toMatchObject({ data: { categories: expect.arrayContaining([
      expect.objectContaining({ name: "control" })]) } });
    expect(await read({ server: helper.id, category: "control", toolQuery: "pin_sessions" })).toMatchObject({
      data: { tools: [{ name: "pin_sessions" }, { name: "unpin_sessions" }] } });
    expect(await read({ server: helper.id, toolName: "pin_sessions" })).toMatchObject({ data: {
      tool: { name: "pin_sessions", entryTool: "call_tool", read_only: false, inputSchema: { required: ["session_ids"] } } } });
    expect(await read({ server: helper.id, toolName: "delete_session" })).toMatchObject({ ok: false, errorCode: "UNKNOWN_TOOL" });
    expect(await read({}, true)).toMatchObject({ ok: false, errorCode: "PERMISSION_DENIED" });
    for (const args of [{ toolName: "echo_50" }, { server: "selected", offset: -1 }, { server: "selected", offset: 100_001 },
      { server: "selected", offset: 0.5 }, { server: "selected", toolName: "echo_50", category: "control" }, { key: "backend" }]) {
      expect(await read(args)).toMatchObject({ ok: false, errorCode: "INVALID_ARGS" });
    }
    expect(factory.listCursors).toHaveLength(2);
    expect(factory.calledTools).toEqual([]);
    snapshot.revoke();
    await expect(read({ server: "selected" })).rejects.toThrow();
  });

  it("exports only portable remote MCP settings and rolls back an uncommitted catalog update", async () => {
    const { router, store, root } = await fixture();
    try {
      const entries = [
        { id: "portable", transport: "sse", endpoint: "https://example.test/events", displayName: "Remote events",
          enabled: true, credentialBindings: [{ target: "header", name: "X-Test-Header", credentialReferenceId: "cred_mcp_header" }] },
        { id: "private-url", transport: "streamable_http", endpoint: "https://example.test/%6Dcp-header-secret-value", displayName: "Private URL",
          enabled: false, credentialBindings: [] },
        { id: "stdio", transport: "stdio", displayName: "Local command", command: "local-command",
          enabled: false, credentialBindings: [] }
      ] as const;
      for (const entry of entries) await router.upsert(entry, 0n);
      const portable = router.portableSetupServers();
      expect(portable).toEqual([{ id: "portable", transport: "sse", endpoint: "https://example.test/events",
        displayName: "Remote events", enabled: true, credentialsRequired: true, credentialTransferRevision: expect.any(BigInt) }]);
      expect(portable[0]!.credentialTransferRevision).toBeGreaterThan(0n);
      const before = router.get("portable");
      const catalog = () => store.findSetting("service", "orchestrator", "mcp_catalog")?.value;
      const saved = catalog();
      await expect(router.upsert({ ...entries[0], displayName: "Failed edit", enabled: false }, before.version, undefined, persist => {
        store.transaction(() => { persist(); throw new Error("Original operation could not be saved"); });
      })).rejects.toThrow("Original operation could not be saved");
      expect(catalog()).toEqual(saved);
      expect(router.get("portable")).toEqual(before);
      await expect(router.upsert({ ...entries[0], id: "uncommitted" }, 0n, undefined, () => undefined))
        .rejects.toThrow("The MCP catalog transaction did not apply the change.");
      expect(() => router.get("uncommitted")).toThrow("MCP server does not exist.");
      expect(catalog()).toEqual(saved);
    } finally { await router.dispose(); store.close(); await rm(root, { force: true, recursive: true }); }
  }, 20_000);

  it("binds an MCP initialization issue to the current registration and clears it on a successful retry", async () => {
    const f = await fixture({ clientFactory: new SdkMcpClientFactory(2_000) });
    let rejectInitialize = true;
    const attempts: boolean[] = [];
    const server = createServer(async (request, response) => {
      // The service transport can still be opening its optional GET stream
      // when the model peer starts. Challenge only the intended handshake.
      if (request.method !== "POST") { response.writeHead(405).end(); return; }
      let raw = "";
      for await (const chunk of request) raw += String(chunk);
      const message = JSON.parse(raw);
      if (message.method === "initialize") {
        attempts.push(rejectInitialize);
        if (rejectInitialize) {
          response.writeHead(401, { "www-authenticate": 'Bearer realm="private-realm"' }).end("private-error");
          return;
        }
      }
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === "initialize" ? { protocolVersion: message.params.protocolVersion,
        serverInfo: { name: "fixture", version: "1" }, capabilities: { tools: {} } }
        : { tools: [{ name: "lookup", description: "Lookup", inputSchema: { type: "object" } }] };
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    try {
      server.listen(0, "127.0.0.1"); await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test address");
      const input = { id: "initialize", displayName: "App", enabled: true, transport: "streamable_http" as const,
        endpoint: "http://127.0.0.1:" + address.port + "/mcp", credentialBindings: [] };
      const failed = await f.router.upsert(input);
      expect(failed).toMatchObject({ state: "error", initializeIssue: { category: Category.BEARER_CHALLENGE, httpStatus: 401 } });
      expect(failed.error).not.toContain("private");
      rejectInitialize = false;
      const connected = await f.router.restart(input.id);
      expect(connected.state).toBe("connected");
      expect(connected.initializeIssue).toBeUndefined();
      expect(f.router.get(input.id).initializeIssue).toBeUndefined();
      const snapshot = f.router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp",
        sessionId: "session-remote", targetId: "target-remote", expectedPiGeneration: 1 });
      const handshake = async () => {
        const proxy = createMcpModelProxy({ name: input.id, tools: [], redact: value => value,
          open: peer => f.router.createAppModelChannel(snapshot, input.id, peer, () => undefined),
          callTool: async () => { throw new Error("No tool calls are expected."); } })!;
        const client = new Client({ name: "test-client", version: "1" }), [local, remote] = InMemoryTransport.createLinkedPair();
        try { await Promise.all([proxy.connect(remote), client.connect(local)]); }
        finally { await client.close(); await proxy.close(); }
      };
      rejectInitialize = true;
      await expect(handshake()).rejects.toThrow("MCP_INITIALIZE_FAILED BEARER_CHALLENGE HTTP 401");
      expect(f.router.get(input.id)).toMatchObject({ state: "connected",
        initializeIssue: { category: Category.BEARER_CHALLENGE, httpStatus: 401 } });
      rejectInitialize = false;
      await handshake();
      expect(f.router.get(input.id).initializeIssue).toBeUndefined();
      expect(attempts).toEqual([true, false, true, false]);
      expect((await f.router.restart(input.id)).state).toBe("connected");
      // The old snapshot still owns its model channel. Its 401 must not
      // overwrite the new registration's successful initialization.
      rejectInitialize = true;
      await expect(handshake()).rejects.toThrow("MCP_INITIALIZE_FAILED BEARER_CHALLENGE HTTP 401");
      expect(f.router.get(input.id).initializeIssue).toBeUndefined();
      expect(attempts).toEqual([true, false, true, false, false, true]);
    } finally {
      await f.router.dispose();
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
      f.store.close(); await rm(f.root, { recursive: true, force: true });
    }
  });

  it("fences an already-open remote model channel at the HTTP request after its Vault header is deleted", async () => {
    const f = await fixture({ clientFactory: new SdkMcpClientFactory(2_000) });
    const requests: Array<{ method: string; authorization: string | undefined }> = [];
    const server = createServer(async (request, response) => {
      if (request.method !== "POST") { response.writeHead(405).end(); return; }
      try {
        let body = "";
        for await (const chunk of request) body += String(chunk);
        const message = JSON.parse(body) as { id?: number; method: string; params?: { protocolVersion?: string } };
        requests.push({ method: message.method, authorization: request.headers.authorization });
        if (message.id === undefined) { response.writeHead(202).end(); return; }
        const result = message.method === "initialize" ? { protocolVersion: message.params?.protocolVersion,
          serverInfo: { name: "vault-fixture", version: "1.0.0" }, capabilities: { tools: {} } }
          : { tools: [{ name: "lookup", description: "Lookup", inputSchema: { type: "object" } }] };
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      } catch { response.writeHead(400).end(); }
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("Loopback MCP endpoint unavailable.");
      await f.router.upsert({ id: "vault-tool", displayName: "Vault tool", enabled: true, transport: "streamable_http",
        endpoint: `http://127.0.0.1:${address.port}/mcp`, credentialBindings: [{ target: "header", name: "Authorization", credentialReferenceId: "cred_mcp_header" }] });
      const snapshot = f.router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp",
        sessionId: "session-remote", targetId: "target-remote", expectedPiGeneration: 1 });
      const channel = f.router.createAppModelChannel(snapshot, "vault-tool", {
        capabilities: () => ({}), request: async () => { throw new Error("Unexpected peer request."); }
      }, () => undefined)!;
      const client = await channel.connection.getClient();
      await expect(client.listTools()).resolves.toMatchObject({ tools: [{ name: "lookup" }] });
      await expect(f.router.delete("vault-tool")).resolves.toBe(true);
      await expect(client.listTools()).resolves.toMatchObject({ tools: [{ name: "lookup" }] });
      const received = requests.length;
      expect(requests.at(-1)).toEqual({ method: "tools/list", authorization: "mcp-header-secret-value" });

      await expect(f.credentials.delete("cred_mcp_header")).resolves.toBe(true);
      await expect(client.listTools()).rejects.toThrow(/credential retired/u);
      const replacement = f.credentials.createUploadTicket();
      f.credentials.upload(replacement.credentialUploadTicketId, "replacement-mcp-header");
      await f.credentials.commitUpload({ credentialUploadTicketId: replacement.credentialUploadTicketId,
        credentialReferenceId: "cred_mcp_header", displayName: "Replacement header", kind: "header_secret" });
      await expect(client.listTools()).rejects.toThrow(/credential retired/u);
      expect(requests).toHaveLength(received);
    } finally {
      await f.router.dispose();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      f.store.close();
      await rm(f.root, { recursive: true, force: true });
    }
  });

  it("captures the concrete native arguments and revalidates delegated authority immediately before MCP dispatch", async () => {
    const f = await fixture(); let current = true;
    const pause = deferred<void>(), entered = deferred<void>();
    try {
      await f.router.upsert({ id: "delegated", displayName: "Delegated tool", enabled: true, transport: "streamable_http", endpoint: "https://mcp.example.test/rpc", credentialBindings: [] });
      const snapshot = f.router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", sessionId: "session-1", targetId: "target-1", expectedPiGeneration: 1 });
      const admitted = vi.fn(async (_session: string, _server: string, _tool: string, args: Readonly<Record<string, unknown>>) => {
        expect(args).toEqual({ destination: "approved" }); entered.resolve(); await pause.promise;
        return { assertCurrent: () => { if (!current) throw new Error("Delegation revoked"); } };
      }); f.router.setNativeToolAdmission(admitted);
      const args = { destination: "approved" };
      const result = f.router.executeBridgeCall({ ...bridgeScope(1), authorization: `Bearer ${snapshot.mcpBridge.token}`, generation: 1, serverId: "delegated", toolName: "echo", arguments: args });
      await entered.promise; args.destination = "changed"; current = false; pause.resolve();
      await expect(result).rejects.toThrow("Delegation revoked"); expect(f.factory.calledTools).toEqual([]);
    } finally { pause.resolve(); await f.router.dispose(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
  });
  it("keeps App-only tools out of the frozen model facade", async () => {
    const f = await fixture();
    try {
      f.factory.toolMeta = { ui: { resourceUri: "ui://form", visibility: ["app"] } };
      await f.router.upsert({ id: "form", displayName: "Form", enabled: true, transport: "streamable_http", endpoint: "https://mcp.example.test/rpc", credentialBindings: [] });
      const snapshot = f.router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp" });
      expect(snapshot.mcpBridge.tools).toEqual([]);
      await expect(f.router.executeBridgeCall({ ...bridgeScope(1), authorization: `Bearer ${snapshot.mcpBridge.token}`,
        generation: 1, serverId: "form", toolName: "echo", arguments: {} })).rejects.toThrow("MCP tool is not present");
      expect(f.factory.calledTools).toEqual([]);
    } finally { await f.router.dispose(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
  });

  it("publishes local tool catalog changes only for committed, effective MCP decisions", async () => {
    const changed = vi.fn();
    const f = await fixture({ onCatalogChange: changed });
    const input = { id: "reader", displayName: "Reader", enabled: true, transport: "streamable_http" as const,
      endpoint: "http://127.0.0.1:4321/mcp", credentialBindings: [] };
    try {
      await expect(f.router.upsert(input, 0n, () => { throw new Error("revoked"); })).rejects.toThrow("revoked");
      await expect(f.router.upsert(input, 0n, undefined, () => {})).rejects.toThrow("did not apply");
      await f.router.upsert({ ...input, enabled: false }, 0n);
      await expect(f.router.upsert(input, 0n)).rejects.toThrow("concurrently");
      await expect(f.router.restart(input.id)).rejects.toThrow("Disabled");
      expect(changed).not.toHaveBeenCalled();
      await f.router.upsert(input, 1n);
      await f.router.restart(input.id);
      await f.router.upsert({ ...input, enabled: false }, 3n);
      expect(changed).toHaveBeenCalledTimes(3);
      await f.router.delete(input.id);
      expect(changed).toHaveBeenCalledTimes(3);
      await f.router.upsert(input, 0n);
      await f.router.delete(input.id);
      expect(changed).toHaveBeenCalledTimes(5);
    } finally { await f.router.dispose(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
  });

  it("activates only a newly approved plugin declaration on the same local Pi task", async () => {
    let worker = false;
    const f = await fixture({ targetReferences: () => worker ? { workerReferenceScope: "project" } : undefined });
    const scope = { endpoint: "http://127.0.0.1:4318/internal/mcp", localPiActivation: true,
      sessionId: "session-1", targetId: "target-1" };
    let allowed = false;
    const callTool = vi.fn(async () => ({ content: [], isError: false }));
    const register = (id: string, version: number, dynamic: boolean, enabled: () => boolean) =>
      f.router.registerBridgeToolProvider({ id, generation: version, available: true, includeForSession: enabled,
        ...(dynamic && { activateOnGrant: true as const }), callTool,
        tools: [{ serverId: id, name: "same", description: "same", inputSchema: { type: "object" }, requiresPermission: false }] });
    try {
      register("unchanged", 1, true, () => true);
      const unregister = register("new-plugin", 1, true, () => allowed);
      register("unrelated", 1, false, () => allowed);
      const old = f.router.createPiBridgeSnapshot({ ...scope, expectedPiGeneration: 1 });
      expect(old.mcpBridge.tools.map(tool => tool.serverId)).toEqual(["unchanged"]);
      allowed = true;
      const next = { ...scope, expectedPiGeneration: 2 };
      worker = true;
      expect(f.router.createPiBridgeSnapshot(next).mcpBridge.tools.some(tool => tool.activateOnGrant)).toBe(false);
      worker = false;
      expect(f.router.createPiBridgeSnapshot({ ...next, localPiActivation: false }).mcpBridge.tools.some(tool => tool.activateOnGrant)).toBe(false);
      const added = f.router.createPiBridgeSnapshot(next);
      expect(added.mcpBridge.tools.filter(tool => tool.activateOnGrant).map(tool => tool.serverId)).toEqual(["new-plugin"]);
      expect(old.mcpBridge.tools.map(tool => tool.serverId)).toEqual(["unchanged"]);
      for (const other of [{ sessionId: "session-2" }, { targetId: "target-remote" }, { expectedPiGeneration: 3 },
        { localPiActivation: false }]) {
        expect(f.router.createPiBridgeSnapshot({ ...next, ...other }).mcpBridge.tools.some(tool => tool.activateOnGrant)).toBe(false);
      }
      unregister();
      expect(() => added.assertCurrent()).toThrow();
      register("new-plugin", 2, true, () => true);
      const replaced = f.router.createPiBridgeSnapshot({ ...scope, expectedPiGeneration: 3 });
      expect(replaced.mcpBridge.tools.some(tool => tool.activateOnGrant)).toBe(false);
      expect(callTool).not.toHaveBeenCalled();
    } finally { await f.router.dispose(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
  });

  it("captures only the declared plugin tool on the original Pi grant and reopens its stored card without repeating the tool", async () => {
    let apps: McpAppsManager;
    const f = await fixture({ onAppToolCall: input => apps.capture(input) });
    apps = new McpAppsManager({ store: f.store, vault: f.vault, config: (id, session) => f.router.appServerConfig(id, session),
      redact: text => text, authorizeTool: async () => {}, sendMessage: async () => {} });
    const id = "extension_0123456789abcdef0123456789abcdef-runtime", uri = "ui://review/chart";
    const result = { content: [{ type: "text", text: "chart data" }], structuredContent: { value: 7 }, isError: false };
    const callTool = vi.fn(async () => result);
    try {
      const unregister = f.router.registerBridgeToolProvider({ id, generation: 1, available: true,
        tools: ["chart", "ordinary"].map(name => ({ serverId: id, name, description: name, inputSchema: { type: "object" },
          requiresPermission: false, ...(name === "chart" && { appResourceUri: uri }) })),
        appConfig: sessionId => ({ id, transport: "plugin", revision: sessionId,
          tools: [{ name: "chart", inputSchema: { type: "object" }, _meta: { ui: { resourceUri: uri } } }],
          pages: [{ uri, file: "ui/chart.html" }], assertCredentialsCurrent() {}, read: async () => "<h1>Review</h1>", call: callTool }), callTool });
      const snapshot = f.router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp",
        sessionId: "session-1", targetId: "target-1", expectedPiGeneration: 1 });
      const request = { ...bridgeScope(1), authorization: `Bearer ${snapshot.mcpBridge.token}`,
        generation: 1, serverId: id, toolName: "chart", arguments: { id: 7 } };
      expect(f.router.appServerConfig(id)).toBeUndefined();
      expect(f.router.appServerConfig(id, "session-1")?.transport).toBe("plugin");
      expect(await f.router.executeBridgeCall(request)).toMatchObject({ isError: false });
      const cards = () => f.store.listEvents({ sessionId: request.sessionId }).flatMap(event =>
        event.payload.type === "mcp_app_changed" ? [event.payload.card] : []);
      expect(cards()).toMatchObject([{ pending: true }, { pending: false, text: "chart data" }]);
      const cardId = cards()[0]!.id;
      expect(cards()[1]!.id).toBe(cardId);
      for (let i = 0; i < 2; i++) {
        const document = await apps.host.open("viewer", request.sessionId, cardId, {});
        expect(document.html).toBe("<h1>Review</h1>");
        await apps.host.teardown("viewer", request.sessionId, document.viewId);
      }
      expect(callTool).toHaveBeenCalledOnce();
      await f.router.executeBridgeCall({ ...request, requestId: "ordinary", toolName: "ordinary" });
      expect(callTool).toHaveBeenCalledTimes(2);
      expect(cards()).toHaveLength(2);
      unregister();
      expect(f.router.appServerConfig(id, "session-1")).toBeUndefined();
      await expect(apps.host.open("viewer", request.sessionId, cardId, {})).rejects.toThrow("MCP_APP_SERVER_CHANGED");
    } finally { await apps.dispose(); await f.router.dispose(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
  });

  it.each([false, true])("preserves the model outcome while keeping View metadata private (card-storage failure=%s)", async fail => {
    const complete = vi.fn(async () => {}), cancel = vi.fn(async () => {});
    const capture = vi.fn((input: unknown) => input);
    const f = await fixture({ onAppToolCall: async input => { capture(input); if (fail) throw new Error("Controlled card storage failure"); return { complete, cancel }; } });
    try {
      f.factory.toolMeta = { ui: { resourceUri: "ui://form" } };
      f.factory.result = { content: [{ type: "text", text: "Public result" }], isError: false, _meta: { privateView: "view-only-value" } };
      await f.router.upsert({ id: "form", displayName: "Form", enabled: true, transport: "streamable_http", endpoint: "https://mcp.example.test/rpc", credentialBindings: [] });
      const snapshot = f.router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp" });
      const result = await f.router.executeBridgeCall({ ...bridgeScope(1), authorization: `Bearer ${snapshot.mcpBridge.token}`,
        generation: 1, serverId: "form", toolName: "echo", arguments: {} });
      expect(result.isError).toBe(false);
      expect(JSON.stringify(result)).toContain("Public result");
      expect(JSON.stringify(result)).not.toContain("view-only-value");
      expect(capture).toHaveBeenCalledOnce();
      expect(complete).toHaveBeenCalledTimes(fail ? 0 : 1);
      if (!fail) expect(complete).toHaveBeenCalledWith(expect.objectContaining({ _meta: { privateView: "view-only-value" } }));
      expect(cancel).not.toHaveBeenCalled();
    } finally { await f.router.dispose(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }
  });
  it("binds private original-turn proof to authenticated request scope and never grants learning from tool arguments", async () => {
    const recorded = vi.fn(), capture = vi.fn(() => ({ recordSaved: recorded }));
    const { router, store } = await fixture({ capturePartnerLearningSave: capture });
    const calls: import("./mcp-router.js").BridgeToolCallContext[] = [];
    router.registerBridgeToolProvider({ id: "learning-tools", generation: 1, available: true,
      tools: [{ serverId: "learning-tools", name: "save", description: "Save", inputSchema: { type: "object" }, requiresPermission: false }],
      callTool: async (_name, _arguments, _signal, context) => {
        calls.push(context);
        context.partnerLearningSave?.recordSaved(store, { kind: "memory", entryId: "memory-one", title: "Preference", action: "created" });
        return { content: [{ type: "text", text: "saved" }], isError: false };
      } });
    const source: PartnerLearningTurnSource = { occurrenceId: "private-occurrence", sessionId: "session-1", targetId: "target-1",
      backendId: "pi", backendInstanceGeneration: 0, bindingGeneration: 1, bindingFingerprint: "original-binding",
      sourceRunId: "original-run", sourceAttemptId: "original-attempt", sourceQueueItemId: "original-queue", nativeOccurrence: "native-original" };
    const authority = { source, requestId: "private-save", serverId: "learning-tools", toolName: "save", assertCurrent: vi.fn() };
    const proof = router.registerPartnerLearningToolAuthority(authority);
    const bridge = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", expectedPiGeneration: 1,
      sessionId: source.sessionId, targetId: source.targetId });
    const request = { authorization: `Bearer ${bridge.mcpBridge.token}`, requestId: authority.requestId, generation: 1,
      sessionId: source.sessionId, targetId: source.targetId, serverId: authority.serverId, toolName: authority.toolName,
      arguments: { value: "original" }, partnerLearningProof: proof };
    expect(await router.executeBridgeCall(request)).toMatchObject({ isError: false });
    expect(capture).toHaveBeenCalledWith(source);
    expect(recorded).toHaveBeenCalledOnce();
    expect(await router.executeBridgeCall(request)).toMatchObject({ isError: true });
    expect(await router.executeBridgeCall({ ...request, arguments: { value: "changed" } })).toMatchObject({ isError: true });
    expect(await router.executeBridgeCall({ ...request, requestId: "next-turn" })).toMatchObject({ isError: true });
    expect(await router.executeBridgeCall({ ...request, partnerLearningProof: undefined,
      partnerLearningAuthority: { ...authority, source: { ...source }, proof } })).toMatchObject({ isError: true });
    expect(calls).toHaveLength(1);
    expect(await router.executeBridgeCall({ ...request, requestId: "ordinary-save", partnerLearningProof: undefined,
      arguments: { source, partnerLearningProof: proof } })).toMatchObject({ isError: false });
    expect(calls[1]!.partnerLearningSave).toBeUndefined();
    expect(recorded).toHaveBeenCalledOnce();
    bridge.revoke(); await router.dispose(); store.close();
  });
  it("confirms a Partner memory read only through the original proof and a complete inline result", async () => {
    const recorded = vi.fn();
    const { router, store } = await fixture({ capturePartnerLearningSave: () => ({ recordSaved: recorded }) });
    const memory = new MakerMemoryController({ store });
    onTestFinished(() => memory.dispose());
    const provider = new MakerMemoryBridgeProvider(memory);
    router.registerBridgeToolProvider(provider);
    router.setNativeToolAdmission(async () => ({ assertCurrent: () => undefined }));
    const source: PartnerLearningTurnSource = { occurrenceId: "read-occurrence", sessionId: "session-1", targetId: "target-1",
      backendId: "pi", backendInstanceGeneration: 0, bindingGeneration: 1, bindingFingerprint: "read-binding",
      sourceRunId: "read-run", sourceAttemptId: "read-attempt", sourceQueueItemId: "read-queue", nativeOccurrence: "read-original" };
    const entry = memory.write(source.targetId, { kind: "project", name: "example", title: "Preference",
      description: "Private summary", body: "Private contents" });
    const bridge = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", expectedPiGeneration: 1,
      sessionId: source.sessionId, targetId: source.targetId });
    const request = (requestId: string) => {
      const tool = { requestId, serverId: MAKER_MEMORY_PROVIDER_ID, toolName: "memory_read" };
      return { ...tool, sessionId: source.sessionId, targetId: source.targetId, generation: 1,
        authorization: "Bearer " + bridge.mcpBridge.token, arguments: { entry_id: entry.id },
        partnerLearningProof: router.registerPartnerLearningToolAuthority({ ...tool, source, assertCurrent: () => undefined }) };
    };
    try {
      const original = provider.callTool.bind(provider);
      vi.spyOn(provider, "callTool").mockImplementationOnce(async (...args) => {
        const result = await original(...args);
        return { ...result, structuredContent: { entry: { id: entry.id, title: entry.title } } };
      });
      expect(await router.executeBridgeCall(request("missing-body"))).toMatchObject({ isError: false });
      const pending = request("confirmed-read");
      expect(await router.executeBridgeCall({ ...pending, requestId: "other-turn" })).toMatchObject({ isError: true });
      expect(recorded).not.toHaveBeenCalled();
      expect(await router.executeBridgeCall(pending)).toMatchObject({ isError: false,
        details: { mcpStructuredContent: { entry: { id: entry.id, body: entry.body } } } });
      expect(recorded).toHaveBeenCalledExactlyOnceWith(store, { kind: "memory", action: "read", entryId: entry.id, title: entry.title });
      expect(await router.executeBridgeCall(pending)).toMatchObject({ isError: true });
      expect(recorded).toHaveBeenCalledOnce();
    } finally { bridge.revoke(); }
  });
  it("limits standalone grants to admitted services and independently configured MCP servers", async () => {
    const bridgeProviderIds = ["memory"];
    const { root, store, router } = await fixture({ bridgeProviderIds });
    const callTool = vi.fn(async () => ({ content: [{ type: "text", text: "ok" }], isError: false }));
    try {
      bridgeProviderIds.push("desktop");
      for (const id of ["memory", "desktop"]) {
        router.registerBridgeToolProvider({ id, generation: 1, available: true, callTool, tools: [
          { serverId: id, name: "probe", description: "Probe", inputSchema: { type: "object" }, requiresPermission: false }
        ], ...(id === "desktop" ? { configurablePolicy: {
          id: "desktop-policy", displayName: "Desktop", description: "Desktop tools", productDefaultEnabled: true
        } } : {}) });
      }
      await router.upsert({ id: "external", displayName: "External", enabled: true, transport: "streamable_http",
        endpoint: "http://127.0.0.1:4321/mcp", credentialBindings: [] });
      const endpoint = "http://127.0.0.1:4318/internal/mcp", sessionId = "session-1", targetId = "target-1";
      expect(router.hasBridgeToolsForSession("desktop", sessionId, targetId)).toBe(false);
      expect(router.toolPolicyDeclarations().map(policy => policy.id)).toEqual(["desktop-policy"]);
      expect(router.toolsetCatalog()).toEqual([]);
      const base = router.createPiBridgeSnapshot({ endpoint });
      const scoped = router.createPiBridgeSnapshot({ endpoint, targetId, sessionId, expectedPiGeneration: 1,
        includeBridgeProvider: () => true });
      for (const grant of [base, scoped]) {
        expect(grant.mcpBridge.tools.map(tool => tool.serverId).sort()).toEqual(["external", "memory"]);
      }
      const request = { authorization: `Bearer ${scoped.mcpBridge.token}`, generation: 1, sessionId, targetId, toolName: "probe" };
      await expect(router.executeBridgeCall({ ...request, serverId: "desktop", requestId: "blocked" })).rejects.toThrow("not present");
      expect(callTool).not.toHaveBeenCalled();
      await expect(router.executeBridgeCall({ ...request, serverId: "memory", requestId: "granted" })).resolves.toMatchObject({ isError: false });
      expect(callTool).toHaveBeenCalledOnce();
    } finally { await router.dispose(); store.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("freezes Partner connection selections, preserves essential tools and leaves ordinary scopes unchanged", async () => {
    let selected = { mcpIds: new Set(["selected"]), toolsetIds: new Set(["optional-policy"]) };
    const { root, store, router } = await fixture({ targetReferences: targetId => targetId === "target-1" ? selected : undefined });
    const optionalCall = vi.fn(async () => ({ content: [{ type: "text", text: "Optional result" }], isError: false }));
    let unregisterOptional: () => void = () => undefined;
    try {
      for (const id of ["selected", "unselected"]) await router.upsert({ id, displayName: id, enabled: true, transport: "streamable_http", endpoint: "http://127.0.0.1:4321/mcp", credentialBindings: [] });
      for (const id of ["optional", "essential"]) {
        const unregisterProvider = router.registerBridgeToolProvider({ id, generation: 1, available: true,
        ...(id === "optional" ? { configurablePolicy: { id: "optional-policy", displayName: "Optional", description: "Optional tools", productDefaultEnabled: false } } : {}),
        tools: [{ serverId: id, name: "probe", description: "Probe", inputSchema: { type: "object" }, requiresPermission: false }], callTool: optionalCall });
        if (id === "optional") unregisterOptional = unregisterProvider;
      }
      expect(router.toolsetCatalog().map(item => item.id)).toEqual(["optional-policy"]);
      const input = { endpoint: "http://127.0.0.1:4318/internal/mcp", sessionId: "session-1", targetId: "target-1", expectedPiGeneration: 1, includeToolPolicy: () => false };
      const original = router.createPiBridgeSnapshot(input);
      expect(original.mcpBridge.tools.map(tool => tool.serverId).sort()).toEqual(["essential", "optional", "selected"]);
      selected = { mcpIds: new Set(), toolsetIds: new Set() };
      const next = router.createPiBridgeSnapshot(input);
      expect(next.mcpBridge.tools.map(tool => tool.serverId)).toEqual(["essential"]);
      const call = { authorization: `Bearer ${original.mcpBridge.token}`, requestId: "original-selected-call", generation: 1, sessionId: "session-1", targetId: "target-1", serverId: "optional", toolName: "probe" };
      expect(await router.executeBridgeCall(call)).toMatchObject({ isError: false }); expect(optionalCall).toHaveBeenCalledOnce();
      await expect(router.executeBridgeCall({ ...call, authorization: `Bearer ${next.mcpBridge.token}`, requestId: "next-rejected-call" })).rejects.toThrow("not present");
      const ordinary = router.createPiBridgeSnapshot({ endpoint: input.endpoint, targetId: "ordinary-target", includeToolPolicy: () => true });
      expect(ordinary.mcpBridge.tools.map(tool => tool.serverId).sort()).toEqual(["essential", "optional", "selected", "unselected"]);
      const sibling: BridgeToolProvider = { id: "optional-sibling", generation: 8, available: true,
        configurablePolicy: { id: "optional-policy", displayName: "Optional", description: "Optional tools", productDefaultEnabled: false }, tools: [], callTool: optionalCall };
      const unregister = router.registerBridgeToolProvider(sibling), before = router.toolsetCatalog()[0]!.revision;
      unregisterOptional();
      router.registerBridgeToolProvider({ ...sibling, id: "optional", generation: 2 });
      const after = router.toolsetCatalog()[0]!.revision; expect(after).not.toBe(before);
      unregister(); expect(router.toolsetCatalog()[0]!.revision).not.toBe(after);
    } finally { await router.dispose(); store.close(); await rm(root, { recursive: true, force: true }); }
  });
  it("intersects Worker toolsets with project policy and retires the old grant after a Home selection change", async () => {
    let revision = "first";
    const { root, store, router, factory } = await fixture({ targetReferences: () => ({ workerReferenceScope: revision,
      mcpIds: new Set(revision === "first" ? ["reference"] : []), toolsetIds: new Set(["optional-policy"]) }) });
    try {
      await router.upsert({ id: "reference", displayName: "Reference", enabled: true, transport: "streamable_http", endpoint: "http://127.0.0.1:4321/mcp", credentialBindings: [] });
      router.registerBridgeToolProvider({ id: "optional", generation: 1, available: true,
        configurablePolicy: { id: "optional-policy", displayName: "Optional", description: "Optional tools", productDefaultEnabled: false },
        tools: [{ serverId: "optional", name: "probe", description: "Probe", inputSchema: { type: "object" }, requiresPermission: false }],
        callTool: async () => ({ content: [{ type: "text", text: "Result" }], isError: false }) });
      const input = { endpoint: "http://127.0.0.1:4318/internal/mcp", sessionId: "session-1", targetId: "target-1", expectedPiGeneration: 1 };
      const original = router.createPiBridgeSnapshot({ ...input, includeToolPolicy: () => false });
      expect(original.mcpBridge.tools.map(tool => tool.serverId)).toEqual(["reference"]);
      expect(router.createPiBridgeSnapshot({ ...input, includeToolPolicy: () => true }).mcpBridge.tools.map(tool => tool.serverId))
        .toEqual(["optional", "reference"]);
      const request = { authorization: `Bearer ${original.mcpBridge.token}`, requestId: "worker-reference", generation: 1,
        sessionId: input.sessionId, targetId: input.targetId, serverId: "reference", toolName: "echo" };
      await expect(router.executeBridgeCall(request)).resolves.toMatchObject({ isError: false });
      revision = "next";
      expect(original.assertCurrent).toThrow("Worker connection selection changed");
      await expect(router.executeBridgeCall({ ...request, requestId: "stale-worker-reference" })).rejects.toThrow("Worker connection selection changed");
      expect(factory.calledTools).toHaveLength(1);
      expect(router.createPiBridgeSnapshot({ ...input, includeToolPolicy: () => true }).mcpBridge.tools.map(tool => tool.serverId)).toEqual(["optional"]);
    } finally { await router.dispose(); store.close(); await rm(root, { recursive: true, force: true }); }
  });
  it("adopts standard MCP embedded and linked audio with explicit artwork through the producing resource connection", async () => {
    const { root, store, router, factory, artifacts } = await fixture();
    const audioUri = "https://media.example.test/track?access=ephemeral-value";
    const artworkUri = "asset://cover";
    const wav = audioWave();
    const cover = AUDIO_ARTWORK_PNG;
    try {
      await router.upsert({ id: "audio", displayName: "Audio", enabled: true, transport: "streamable_http", endpoint: "http://127.0.0.1:4321/mcp", credentialBindings: [] });
      const snapshot = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", sessionId: "session-1", targetId: "target-1", expectedPiGeneration: 1 });
      const request = { authorization: `Bearer ${snapshot.mcpBridge.token}`, requestId: "resource-tracks", generation: 1, sessionId: "session-1", targetId: "target-1", serverId: "audio", toolName: "echo" };
      factory.result = { content: [
        { type: "resource_link", uri: audioUri, name: "unrelated-file-name", mimeType: "audio/wav" },
        { type: "resource", resource: { uri: "asset://embedded", mimeType: "audio/wav", blob: wav.toString("base64") } },
        { type: "resource_link", uri: artworkUri, name: "cover", mimeType: "image/png" },
        { type: "text", text: "Completed" }
      ], structuredContent: { jokoAudioArtifacts: [{ audioContentIndex: 0, kind: "music", title: "Morning", artwork: { imageContentIndex: 2, alt: "Garden" } }] }, isError: false };
      factory.readResourceHandler = async (uri) => ({ contents: [{ uri, mimeType: uri === audioUri ? "audio/wav" : "image/png", blob: uri === audioUri ? wav.toString("base64") : cover }] });
      expect(await router.executeBridgeCall(request)).toMatchObject({ isError: false });
      const records = store.listArtifacts({ sessionId: "session-1" });
      expect(records).toHaveLength(3);
      const music = records.find((entry) => (entry.metadata as { audio?: { kind: string } }).audio?.kind === "music")!;
      expect(music.metadata).toMatchObject({ audio: { title: "Morning", artwork: { alt: "Garden", width: 2, height: 2 } } });
      expect((await artifacts.readBlob(music.blob)).data).toEqual(wav);
      expect(records.map((entry) => entry.metadata)).toContainEqual({ audio: { kind: "generic", title: "", description: "" } });
      expect(factory.resourceReads.map(({ uri }) => uri)).toEqual([audioUri, artworkUri]);
      const durable = JSON.stringify({ operations: store.listOperations(), events: store.listEvents({ sessionId: "session-1" }), records }, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value);
      expect(durable).not.toContain(audioUri);
      expect(durable).not.toContain(artworkUri);
      expect(durable).not.toContain(wav.toString("base64"));
      expect(await router.executeBridgeCall(request)).toMatchObject({ isError: false });
      expect(factory.resourceReads).toHaveLength(2);
      expect(factory.calledTools).toHaveLength(1);
    } finally { await router.dispose(); store.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("removes adopted resource identities from copied result text, nested data and durable audio metadata", async () => {
    const { root, store, router, factory } = await fixture();
    const audioUri = "asset://track";
    const secondUri = `${audioUri}?access=ephemeral-track`;
    const artworkUri = "asset://cover?access=ephemeral-cover";
    const publicImage = { type: "resource_link", uri: "https://media.example.test/public-cover", name: "Unassociated image", mimeType: "image/png" };
    try {
      await router.upsert({ id: "audio", displayName: "Audio", enabled: true, transport: "streamable_http", endpoint: "http://127.0.0.1:4321/mcp", credentialBindings: [] });
      const snapshot = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", sessionId: "session-1", targetId: "target-1", expectedPiGeneration: 1 });
      const request = { authorization: `Bearer ${snapshot.mcpBridge.token}`, requestId: "private-resource-identities", generation: 1, sessionId: "session-1", targetId: "target-1", serverId: "audio", toolName: "echo" };
      factory.result = {
        content: [
          { type: "resource_link", uri: audioUri, name: "First", mimeType: "audio/wav" },
          { type: "resource_link", uri: secondUri, name: "Second", mimeType: "audio/wav", title: artworkUri },
          { type: "resource_link", uri: artworkUri, name: "Cover", mimeType: "image/png" },
          { type: "text", text: `Created ${secondUri} using ${artworkUri}` },
          publicImage
        ],
        structuredContent: {
          jokoAudioArtifacts: [{ audioContentIndex: 0, kind: "music", title: secondUri, description: artworkUri, artwork: { imageContentIndex: 2, alt: secondUri } }],
          nested: [{ description: `Download ${secondUri}`, [audioUri]: artworkUri, [secondUri]: "second record" }]
        },
        isError: false
      };
      factory.readResourceHandler = async (uri) => ({ contents: [{ uri, mimeType: uri === artworkUri ? "image/png" : "audio/wav", blob: uri === artworkUri ? AUDIO_ARTWORK_PNG : audioWave().toString("base64") }] });
      const result = await router.executeBridgeCall(request);
      expect(result.isError).toBe(false);
      expect(result.content).toContainEqual(publicImage);
      expect(result.details).toMatchObject({ mcpStructuredContent: { nested: [{
        description: "Download [private resource]", "[private resource]": "[private resource]", "[private resource]#2": "second record"
      }] } });
      const records = store.listArtifacts({ sessionId: "session-1" });
      expect(records.find((entry) => (entry.metadata as { audio?: { kind: string } }).audio?.kind === "music")?.metadata).toMatchObject({ audio: {
        title: "[private resource]", description: "[private resource]", artwork: { alt: "[private resource]" }
      } });
      const durable = JSON.stringify({ result, records, operations: store.listOperations(), events: store.listEvents({ sessionId: "session-1" }) }, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value);
      for (const privateValue of [audioUri, secondUri, artworkUri, "ephemeral-track", "ephemeral-cover"]) expect(durable).not.toContain(privateValue);
      expect(await router.executeBridgeCall(request)).toEqual(result);
      expect(factory.resourceReads).toHaveLength(3);
      expect(factory.calledTools).toHaveLength(1);
    } finally { await router.dispose(); store.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("maps declared supplier structured audio URLs into canonical tracks without retaining source identities", async () => {
    const trackOne = "https://media.example.test/private/one.wav?signature=track-one";
    const trackTwo = "https://cdn.example.test/private/two.wav?signature=track-two";
    const coverOne = "https://media.example.test/private/cover.png?signature=cover-one";
    const brokenCover = "https://cdn.example.test/private/broken.png?signature=cover-two";
    let durableStore: OperationalStore | undefined;
    const downloads = vi.fn<McpAudioResultDownloader>(async (input) => {
      expect(durableStore?.listOperations().some((operation) =>
        operation.kind === "audio_artifact_publication" && operation.status === "started")).toBe(true);
      input.guard();
      if (input.url === brokenCover) throw new Error("supplier cover failed");
      return input.url === coverOne
        ? Buffer.from(AUDIO_ARTWORK_PNG, "base64")
        : audioWave();
    });
    const { root, store, router, factory, artifacts } = await fixture({ audioResultDownloader: downloads });
    durableStore = store;
    try {
      factory.toolMeta = {
        [MCP_AUDIO_RESULT_MAPPING_META_KEY]: {
          version: 1,
          tracks: [{
            trackPath: ["payload", "tracks", "*"],
            audio: {
              path: ["audioUrl"],
              encoding: "url",
              mimeType: "audio/wav",
              allowedUrlHosts: ["media.example.test", "cdn.example.test"]
            },
            kind: "music",
            titlePath: ["title"],
            descriptionPath: ["description"],
            durationSecondsPath: ["durationSeconds"],
            artwork: {
              path: ["coverUrl"],
              encoding: "url",
              mimeType: "image/png",
              allowedUrlHosts: ["media.example.test", "cdn.example.test"],
              altPath: ["coverAlt"]
            }
          }]
        }
      };
      await router.upsert({ id: "supplier-audio", displayName: "Supplier audio", enabled: true, transport: "streamable_http", endpoint: "http://127.0.0.1:4321/mcp", credentialBindings: [] });
      const snapshot = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", sessionId: "session-1", targetId: "target-1", expectedPiGeneration: 1 });
      expect(snapshot.mcpBridge.tools.find((tool) => tool.serverId === "supplier-audio" && tool.name === "echo"))
        .toMatchObject({ requiresPermission: true });
      const visibleMapping = router.get("supplier-audio").tools[0]!.audioResultMapping as unknown as {
        tracks: { audio: { allowedUrlHosts: string[] } }[];
      };
      visibleMapping.tracks[0]!.audio.allowedUrlHosts[0] = "mutated.example.test";
      factory.toolMeta = undefined;
      await router.upsert({ id: "supplier-audio", displayName: "Supplier audio", enabled: true, transport: "streamable_http", endpoint: "http://127.0.0.1:4322/mcp", credentialBindings: [] });
      const request = { authorization: `Bearer ${snapshot.mcpBridge.token}`, requestId: "mapped-supplier-audio", generation: 1, sessionId: "session-1", targetId: "target-1", serverId: "supplier-audio", toolName: "echo" };
      factory.result = {
        content: [{ type: "text", text: `Created ${trackOne} and ${brokenCover}` }],
        structuredContent: {
          payload: {
            tracks: [{
              audioUrl: trackOne,
              title: "First track",
              description: "Supplier-authored description",
              durationSeconds: 12.5,
              coverUrl: coverOne,
              coverAlt: "First cover"
            }, {
              audioUrl: trackTwo,
              title: "Second track",
              description: "Cover may fail independently",
              durationSeconds: 8,
              coverUrl: brokenCover,
              coverAlt: "Broken cover"
            }]
          }
        },
        isError: false
      };

      const first = await router.executeBridgeCall(request);
      expect(first).toMatchObject({ isError: false });
      expect(JSON.stringify(first)).not.toContain("signature=");
      expect(JSON.stringify(first)).not.toContain("jokoAudioArtifacts");
      const records = store.listArtifacts({ sessionId: "session-1" });
      expect(records).toHaveLength(3);
      const tracks = records.filter((entry) => (entry.metadata as { audio?: unknown }).audio !== undefined);
      expect(tracks).toHaveLength(2);
      expect(tracks.map((entry) => entry.metadata)).toEqual(expect.arrayContaining([
        { audio: expect.objectContaining({ kind: "music", title: "First track", description: "Supplier-authored description", durationSeconds: 12.5, artwork: expect.objectContaining({ alt: "First cover", width: 2, height: 2 }) }) },
        { audio: { kind: "music", title: "Second track", description: "Cover may fail independently", durationSeconds: 8 } }
      ]));
      for (const track of tracks) expect((await artifacts.readBlob(track.blob)).data).toEqual(audioWave());
      const durable = JSON.stringify({
        operations: store.listOperations(),
        events: store.listEvents({ sessionId: "session-1" }),
        records
      }, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value);
      for (const identity of [trackOne, trackTwo, coverOne, brokenCover]) expect(durable).not.toContain(identity);
      expect(downloads).toHaveBeenCalledTimes(4);
      expect(factory.calledTools).toHaveLength(1);

      expect(await router.executeBridgeCall(request)).toEqual(first);
      expect(downloads).toHaveBeenCalledTimes(4);
      expect(factory.calledTools).toHaveLength(1);

      factory.result = {
        content: [],
        structuredContent: { payload: { tracks: [{ audioUrl: "https://media.example.test/private/bad.wav" }] } },
        isError: false
      };
      downloads.mockImplementationOnce(async () => Buffer.from("not audio"));
      expect(await router.executeBridgeCall({ ...request, requestId: "mapped-bad-audio" }))
        .toMatchObject({ isError: true, errorCode: "invalid_result" });
      expect(store.listArtifacts({ sessionId: "session-1" })).toHaveLength(3);
    } finally { await router.dispose(); store.close(); await rm(root, { recursive: true, force: true }); }
  });

  it.each(["cancel", "revoke"] as const)("fences supplier audio URL materialization on %s", async (boundary) => {
    const started = deferred<void>();
    const downloaded = deferred<Uint8Array>();
    const download: McpAudioResultDownloader = async () => {
      started.resolve();
      return downloaded.promise;
    };
    const { root, store, router, factory } = await fixture({ audioResultDownloader: download });
    try {
      factory.toolMeta = {
        [MCP_AUDIO_RESULT_MAPPING_META_KEY]: {
          version: 1,
          tracks: [{
            trackPath: ["track"],
            audio: { path: ["url"], encoding: "url", mimeType: "audio/wav", allowedUrlHosts: ["media.example.test"] },
            kind: "generic"
          }]
        }
      };
      await router.upsert({ id: "supplier-fence", displayName: "Supplier fence", enabled: true, transport: "streamable_http", endpoint: "http://127.0.0.1:4321/mcp", credentialBindings: [] });
      const snapshot = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", sessionId: "session-1", targetId: "target-1", expectedPiGeneration: 1 });
      factory.result = {
        content: [],
        structuredContent: { track: { url: "https://media.example.test/private/track.wav" } },
        isError: false
      };
      const controller = new AbortController();
      const call = router.executeBridgeCall({
        authorization: `Bearer ${snapshot.mcpBridge.token}`,
        requestId: `supplier-${boundary}`,
        generation: 1,
        sessionId: "session-1",
        targetId: "target-1",
        serverId: "supplier-fence",
        toolName: "echo",
        signal: controller.signal
      });
      await started.promise;
      if (boundary === "cancel") controller.abort(); else snapshot.revoke();
      downloaded.resolve(audioWave());
      expect(await call).toMatchObject({ isError: true, content: [] });
      expect(store.listArtifacts({ sessionId: "session-1" })).toHaveLength(0);
      expect(store.listEvents({ sessionId: "session-1" }).filter((event) => event.payload.type === "artifact")).toHaveLength(0);
    } finally {
      downloaded.resolve(audioWave());
      await router.dispose();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["cancel", "retire", "timeout"] as const)("fences a %s during resource reading and never moves a late result to another runtime", async (boundary) => {
    const { root, store, router, factory, artifacts } = await fixture();
    const pendingResource = deferred<{ readonly contents: readonly unknown[] }>();
    const started = deferred<void>();
    try {
      const config = { id: "audio", displayName: "Audio", enabled: true, transport: "streamable_http" as const, endpoint: "http://127.0.0.1:4321/mcp", credentialBindings: [] };
      await router.upsert(config);
      const snapshot = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", sessionId: "session-1", targetId: "target-1", expectedPiGeneration: 1 });
      const controller = new AbortController();
      const request = { authorization: `Bearer ${snapshot.mcpBridge.token}`, requestId: "pending-resource", generation: 1, sessionId: "session-1", targetId: "target-1", serverId: "audio", toolName: "echo", signal: controller.signal };
      factory.result = { content: [{ type: "resource_link", uri: "asset://audio", name: "audio", mimeType: "audio/wav" }], isError: false };
      factory.readResourceHandler = async () => { started.resolve(); return pendingResource.promise; };
      const ingest = vi.spyOn(artifacts, "ingestBytes");
      if (boundary === "timeout") vi.useFakeTimers();
      const call = router.executeBridgeCall(request);
      await started.promise;
      if (boundary === "cancel" || boundary === "timeout") {
        if (boundary === "cancel") controller.abort();
        else await vi.advanceTimersByTimeAsync(30_000);
        expect(await call).toMatchObject({ isError: true, errorCode: "invalid_result" });
        expect(factory.resourceReads[0]!.signal.aborted).toBe(true);
      } else snapshot.revoke();
      vi.useRealTimers();
      await router.upsert({ ...config, endpoint: "http://127.0.0.1:4322/mcp" });
      pendingResource.resolve({ contents: [{ uri: "asset://audio", mimeType: "audio/wav", blob: audioWave().toString("base64") }] });
      expect(await call).toMatchObject({ isError: true });
      expect(ingest).not.toHaveBeenCalled();
      expect(store.listArtifacts({ sessionId: "session-1" })).toHaveLength(0);
      expect(factory.resourceReads).toHaveLength(1);
      expect(factory.resourceReads[0]!.generation).toBe(factory.inputs[0]!.generation);
      if (boundary === "cancel") {
        expect(await router.executeBridgeCall({ ...request, signal: new AbortController().signal })).toMatchObject({ isError: true });
        expect(factory.calledTools).toHaveLength(1);
      }
    } finally { vi.useRealTimers(); await router.dispose(); store.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("rejects mismatched, ambiguous and oversized resource responses without publishing partial tracks or leaking URI failures", async () => {
    const { root, store, router, factory } = await fixture({ maximumBlobBytes: 2048 });
    try {
      await router.upsert({ id: "audio", displayName: "Audio", enabled: true, transport: "streamable_http", endpoint: "http://127.0.0.1:4321/mcp", credentialBindings: [] });
      const snapshot = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", sessionId: "session-1", targetId: "target-1", expectedPiGeneration: 1 });
      const request = { authorization: `Bearer ${snapshot.mcpBridge.token}`, requestId: "resource-failure", generation: 1, sessionId: "session-1", targetId: "target-1", serverId: "audio", toolName: "echo" };
      const resource = { uri: "asset://audio", mimeType: "audio/wav", blob: audioWave().toString("base64") };
      factory.result = { content: [{ type: "resource_link", uri: resource.uri, name: "audio", mimeType: resource.mimeType }], isError: false };
      const cases = [
        { contents: [{ ...resource, uri: "asset://another" }] },
        { contents: [{ ...resource, mimeType: "audio/mpeg" }] },
        { contents: [resource, resource] },
        { contents: [{ ...resource, text: "ambiguous" }] },
        { contents: [{ ...resource, blob: "Z".repeat(2048) }] }
      ];
      for (const [index, response] of cases.entries()) {
        factory.readResourceHandler = async () => response;
        expect(await router.executeBridgeCall({ ...request, requestId: `resource-invalid-${index}` })).toMatchObject({ isError: true, errorCode: index === 4 ? "resource_exhausted" : "invalid_result" });
      }
      factory.readResourceHandler = async () => { throw new Error("https://media.example.test/audio?secret=unregistered-credential"); };
      const failed = await router.executeBridgeCall(request);
      expect(failed).toMatchObject({ isError: true, errorCode: "invalid_result" });
      expect(JSON.stringify(failed)).not.toContain("unregistered-credential");
      factory.result = { content: [0, 1].map((index) => ({ type: "resource_link", uri: `asset://track-${index}`, name: "track", mimeType: "audio/wav" })), isError: false };
      factory.readResourceHandler = async (uri) => ({ contents: [{ uri, mimeType: "audio/wav", blob: Buffer.concat([audioWave(), Buffer.alloc(654)]).toString("base64") }] });
      expect(await router.executeBridgeCall({ ...request, requestId: "aggregate-resource-budget" })).toMatchObject({ isError: true, errorCode: "resource_exhausted" });
      expect(store.listArtifacts({ sessionId: "session-1" })).toHaveLength(0);
    } finally { await router.dispose(); store.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("rejects malformed audio declarations, preserves generic audio and isolates optional artwork failures", async () => {
    const { root, store, router, factory, artifacts } = await fixture();
    try {
      await router.upsert({ id: "audio", displayName: "Audio", enabled: true, transport: "streamable_http", endpoint: "http://127.0.0.1:4321/mcp", credentialBindings: [] });
      const snapshot = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", sessionId: "session-1", targetId: "target-1", expectedPiGeneration: 1 });
      const request = { authorization: `Bearer ${snapshot.mcpBridge.token}`, requestId: "audio-first", generation: 1, sessionId: "session-1", targetId: "target-1", serverId: "audio", toolName: "echo" };
      const wav = audioWave();
      const audio = { type: "audio", data: wav.toString("base64"), mimeType: "audio/wav" };
      const declared = (value: unknown): McpCallResult => ({ content: [audio, { type: "image", data: "broken", mimeType: "image/png" }], structuredContent: { jokoAudioArtifacts: value }, isError: false });
      for (const [index, value] of [null, {}, [{ audioContentIndex: 0 }], [{ audioContentIndex: 0, kind: "unknown" }], [{ audioContentIndex: 1, kind: "music" }], [{ audioContentIndex: 0, kind: "music", durationSeconds: -1 }], [{ audioContentIndex: 0, kind: "music", title: null }], [{ audioContentIndex: 0, kind: "music" }, { audioContentIndex: 0, kind: "generic" }]].entries()) {
        factory.result = declared(value);
        expect(await router.executeBridgeCall({ ...request, requestId: `invalid-${index}` })).toMatchObject({ isError: true, errorCode: "invalid_result" });
      }
      expect(store.listEvents({ sessionId: "session-1" }).filter((event) => event.payload.type === "artifact")).toHaveLength(0);
      factory.result = declared([{ audioContentIndex: 0, kind: "music", title: "Title mcp-header-secret-value", description: "mcp-tenant-secret-value", artwork: { imageContentIndex: 1 } }]);
      expect(await router.executeBridgeCall(request)).toMatchObject({ isError: false });
      const first = store.listArtifacts({ sessionId: "session-1" })[0]!;
      expect(first.metadata).toMatchObject({ audio: { kind: "music" } });
      expect(JSON.stringify(first.metadata)).not.toContain("mcp-header-secret-value");
      expect(JSON.stringify(first.metadata)).not.toContain("mcp-tenant-secret-value");
      expect((first.metadata as { audio: { artwork?: unknown } }).audio.artwork).toBeUndefined();
      factory.result = { content: [audio], isError: false };
      expect(await router.executeBridgeCall({ ...request, requestId: "generic" })).toMatchObject({ isError: false });
      const generic = store.listArtifacts({ sessionId: "session-1" }).find((record) => record.blob.id !== first.blob.id)!;
      expect(generic.blob.fileName).toBe(first.blob.fileName);
      expect(generic.blob.sha256).toBe(first.blob.sha256);
      expect(generic.metadata).toEqual({ audio: { kind: "generic", title: "", description: "" } });
      const before = factory.calledTools.length;
      expect(await router.executeBridgeCall(request)).toMatchObject({ isError: false });
      expect(factory.calledTools).toHaveLength(before);
      expect(await router.executeBridgeCall({ ...request, arguments: { changed: true } })).toMatchObject({ isError: true });
      const staged = deferred<void>();
      const waiting = deferred<void>();
      const ingest = artifacts.ingestBytes.bind(artifacts);
      const spy = vi.spyOn(artifacts, "ingestBytes").mockImplementation(async (...args) => { const blob = await ingest(...args); staged.resolve(); await waiting.promise; return blob; });
      const pending = router.executeBridgeCall({ ...request, requestId: "retired" });
      await staged.promise;
      snapshot.revoke();
      waiting.resolve();
      expect(await pending).toMatchObject({ isError: true });
      spy.mockRestore();
      expect(store.listArtifacts({ sessionId: "session-1" })).toHaveLength(2);
      await artifacts.garbageCollect();
      expect((await artifacts.readBlob(first.blob)).data).toEqual(wav);
    } finally { await router.dispose(); store.close(); await rm(root, { recursive: true, force: true }); }
  });

  it("publishes service-owned Bridge Tool inline audio once while preserving explicit metadata and host image output", async () => {
    const { root, store, router, artifacts } = await fixture();
    const wav = audioWave();
    const cover = Buffer.from(AUDIO_ARTWORK_PNG, "base64");
    let calls = 0;
    const hostImage = await artifacts.ingestBytes(cover, { fileName: "provider-preview.png", mimeType: "image/png" });
    const provider: BridgeToolProvider = {
      id: "joko_audio_provider",
      generation: 4,
      available: true,
      tools: [{
        serverId: "joko_audio_provider",
        name: "create_audio",
        description: "Create standard embedded audio",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        requiresPermission: true
      }, {
        serverId: "joko_audio_provider",
        name: "custom_audio",
        description: "Return explicitly mapped supplier audio",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        audioResultMapping: {
          version: 1,
          tracks: [{
            trackPath: ["result"],
            audio: { path: ["encodedAudio"], encoding: "base64", mimeType: "audio/wav" },
            kind: "sound_effect",
            titlePath: ["title"]
          }]
        },
        requiresPermission: true
      }, {
        serverId: "joko_audio_provider",
        name: "linked_audio",
        description: "Return an unavailable resource link",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        requiresPermission: true
      }],
      async callTool(name) {
        calls += 1;
        if (name === "linked_audio") return {
          content: [{ type: "resource_link", uri: "asset://provider-track", name: "track", mimeType: "audio/wav" }],
          isError: false
        };
        if (name === "custom_audio") return {
          content: [{ type: "text", text: "Created a mapped sound effect" }],
          structuredContent: {
            result: { encodedAudio: wav.toString("base64"), title: "Mapped effect" }
          },
          isError: false
        };
        return {
          content: [
            { type: "resource", resource: { uri: "asset://embedded-track", mimeType: "audio/wav", blob: wav.toString("base64") } },
            { type: "image", data: cover.toString("base64"), mimeType: "image/png" },
            { type: "text", text: "Created" }
          ],
          structuredContent: {
            jokoAudioArtifacts: [{
              audioContentIndex: 0,
              kind: "music",
              title: "Provider track",
              description: "Embedded result",
              durationSeconds: 1,
              artwork: { imageContentIndex: 1, alt: "Provider cover" }
            }],
            status: "complete"
          },
          hostImages: [{ blob: hostImage, alt: "Provider preview" }],
          isError: false
        };
      }
    };
    try {
      router.registerBridgeToolProvider(provider);
      const snapshot = router.createPiBridgeSnapshot({
        endpoint: "http://127.0.0.1:4318/internal/mcp",
        sessionId: "session-1",
        targetId: "target-1",
        expectedPiGeneration: 1
      });
      const request = {
        ...bridgeScope(1),
        authorization: `Bearer ${snapshot.mcpBridge.token}`,
        generation: 1,
        serverId: provider.id,
        toolName: "create_audio"
      };
      const first = await router.executeBridgeCall(request);
      expect(first).toMatchObject({
        isError: false,
        details: {
          mcpStructuredContent: { status: "complete" },
          jokoMcpBridge: { imageOutputs: [{ blob: { id: hostImage.id }, alt: "Provider preview" }] }
        }
      });
      expect(JSON.stringify(first)).not.toContain("jokoAudioArtifacts");
      const records = store.listArtifacts({ sessionId: "session-1" });
      expect(records).toHaveLength(2);
      const audio = records.find((entry) => (entry.metadata as { audio?: unknown }).audio !== undefined)!;
      expect(audio.metadata).toMatchObject({ audio: {
        kind: "music",
        title: "Provider track",
        description: "Embedded result",
        durationSeconds: 1,
        artwork: { alt: "Provider cover", width: 2, height: 2 }
      } });
      expect((await artifacts.readBlob(audio.blob)).data).toEqual(wav);
      expect(store.listEvents({ sessionId: "session-1" }).filter((event) => event.payload.type === "artifact")).toHaveLength(1);

      expect(await router.executeBridgeCall(request)).toEqual(first);
      expect(calls).toBe(2);
      expect(store.listArtifacts({ sessionId: "session-1" })).toHaveLength(2);
      expect(store.listEvents({ sessionId: "session-1" }).filter((event) => event.payload.type === "artifact")).toHaveLength(1);

      const mapped = await router.executeBridgeCall({
        ...request,
        requestId: "provider-custom",
        toolName: "custom_audio"
      });
      expect(mapped).toMatchObject({ isError: false });
      expect(JSON.stringify(mapped)).not.toContain(wav.toString("base64"));
      expect(store.listArtifacts({ sessionId: "session-1" })).toHaveLength(3);
      expect(store.listArtifacts({ sessionId: "session-1" })
        .find((entry) => (entry.metadata as { audio?: { title?: string } }).audio?.title === "Mapped effect")?.metadata)
        .toEqual({ audio: { kind: "sound_effect", title: "Mapped effect", description: "" } });
      expect(store.listEvents({ sessionId: "session-1" }).filter((event) => event.payload.type === "artifact")).toHaveLength(2);

      expect(await router.executeBridgeCall({ ...request, requestId: "provider-linked", toolName: "linked_audio" }))
        .toMatchObject({ isError: true, errorCode: "invalid_result" });
      expect(store.listArtifacts({ sessionId: "session-1" })).toHaveLength(3);
      snapshot.revoke();
    } finally { await router.dispose(); store.close(); await rm(root, { recursive: true, force: true }); }
  });

  it.each(["cancel", "revoke", "generation"] as const)("fences service-owned audio publication on Provider %s", async (boundary) => {
    const { root, store, router, artifacts } = await fixture();
    let generation = 7;
    const staged = deferred<void>();
    const release = deferred<void>();
    const provider: BridgeToolProvider = {
      id: "joko_audio_fence",
      get generation() { return generation; },
      available: true,
      tools: [{
        serverId: "joko_audio_fence",
        name: "audio",
        description: "Return standard inline audio",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        requiresPermission: false
      }],
      async callTool() {
        return {
          content: [{ type: "audio", data: audioWave().toString("base64"), mimeType: "audio/wav" }],
          isError: false
        };
      }
    };
    const ingest = artifacts.ingestBytes.bind(artifacts);
    const spy = vi.spyOn(artifacts, "ingestBytes").mockImplementation(async (...args) => {
      const blob = await ingest(...args);
      staged.resolve();
      await release.promise;
      return blob;
    });
    try {
      router.registerBridgeToolProvider(provider);
      const snapshot = router.createPiBridgeSnapshot({
        endpoint: "http://127.0.0.1:4318/internal/mcp",
        sessionId: "session-1",
        targetId: "target-1",
        expectedPiGeneration: 1
      });
      const controller = new AbortController();
      const call = router.executeBridgeCall({
        ...bridgeScope(1),
        authorization: `Bearer ${snapshot.mcpBridge.token}`,
        generation: 1,
        serverId: provider.id,
        toolName: "audio",
        signal: controller.signal
      });
      await staged.promise;
      if (boundary === "cancel") controller.abort();
      else if (boundary === "revoke") snapshot.revoke();
      else generation += 1;
      release.resolve();
      expect(await call).toMatchObject({ isError: true, content: [] });
      expect(store.listArtifacts({ sessionId: "session-1" })).toHaveLength(0);
      expect(store.listEvents({ sessionId: "session-1" }).filter((event) => event.payload.type === "artifact")).toHaveLength(0);
      snapshot.revoke();
    } finally {
      release.resolve();
      spy.mockRestore();
      await router.dispose();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leases native auth only to the exact account generation and runner fence", async () => {
    let now = 10_000;
    let accountId = "vault-account-one";
    let authGeneration = "4";
    const initial = {
      type: "oauth",
      access: `lease-access-${randomUUID()}`,
      refresh: `lease-refresh-${randomUUID()}`,
      expires: 99_999
    };
    const persisted: unknown[] = [];
    const nativeAuth: PiNativeAuthLeaseSource = {
      describe: () => ({ accountId, authGeneration, catalogGeneration: 12, authenticated: true }),
      load: ({ providerIds, expectedCatalogGeneration }) => {
        expect(providerIds).toEqual(["native-provider"]);
        expect(expectedCatalogGeneration).toBe(12);
        return { catalogGeneration: 12, credentials: { "native-provider": initial } };
      },
      persist: async (input) => { persisted.push(input); }
    };
    const { store, router } = await fixture({ now: () => now, nativeAuthLeaseTtlMs: 2_000, nativeAuth });
    const bridge = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      expectedPiGeneration: 1,
      nativeAuthLease: {
        endpoint: "http://127.0.0.1:4318/internal/pi-native-auth",
        catalogGeneration: 12,
        providerIds: ["native-provider"],
        authenticatedProviderIds: ["native-provider"]
      }
    });
    const runId = randomUUID();
    const runnerFence = randomUUID();
    const scope = {
      authorization: `Bearer ${bridge.mcpBridge.token}`,
      generation: 1,
      runnerProductGeneration: 1,
      sessionId: "session-1",
      targetId: "target-1",
      providerId: "native-provider",
      catalogGeneration: 12,
      runId,
      runnerFence
    } as const;

    await expect(router.executeNativeAuthLease({ ...scope, action: "acquire" })).resolves.toEqual({
      active: true,
      validForMs: 2_000,
      credential: initial
    });
    await expect(router.executeNativeAuthLease({ ...scope, action: "validate", runnerFence: randomUUID() }))
      .rejects.toThrow(/runner fence/iu);
    now = 11_000;
    await expect(router.executeNativeAuthLease({ ...scope, action: "validate" })).resolves.toEqual({ active: true, validForMs: 2_000 });

    authGeneration = "5";
    await expect(router.executeNativeAuthLease({ ...scope, action: "validate" })).rejects.toThrow(/account or generation changed/iu);
    await expect(router.executeNativeAuthLease({ ...scope, action: "release" })).rejects.toThrow(/expired or revoked/iu);

    const refreshedRun = randomUUID();
    const refreshedFence = randomUUID();
    const refreshedScope = { ...scope, runId: refreshedRun, runnerFence: refreshedFence };
    await router.executeNativeAuthLease({ ...refreshedScope, action: "acquire" });
    const refreshed = { ...initial, access: `changed-${randomUUID()}` };
    await expect(router.executeNativeAuthLease({ ...refreshedScope, action: "release", credential: refreshed }))
      .resolves.toEqual({ active: false });
    expect(persisted).toEqual([{
      providerId: "native-provider",
      credential: refreshed,
      expectedCatalogGeneration: 12,
      expectedAccountId: "vault-account-one"
    }]);

    accountId = "vault-account-two";
    authGeneration = "6";
    const expiredScope = { ...scope, runId: randomUUID(), runnerFence: randomUUID() };
    await router.executeNativeAuthLease({ ...expiredScope, action: "acquire" });
    now = 14_001;
    await expect(router.executeNativeAuthLease({ ...expiredScope, action: "validate" })).rejects.toThrow(/expired or revoked/iu);
    bridge.revoke();
    await expect(router.executeNativeAuthLease({ ...expiredScope, action: "acquire" })).rejects.toThrow(/invalid or expired/iu);
    await router.dispose();
    store.close();
  });

  it("keeps detached same-account leases alive and commits only the first concurrent refresh", async () => {
    let now = 20_000;
    let authGeneration = "9";
    let catalogGeneration = 21;
    let resolvePersistEntered!: () => void;
    let resolvePersist!: () => void;
    const persistEntered = new Promise<void>((resolve) => { resolvePersistEntered = resolve; });
    const persistGate = new Promise<void>((resolve) => { resolvePersist = resolve; });
    const persistCalls: unknown[] = [];
    const initial = {
      type: "oauth",
      access: `parallel-access-${randomUUID()}`,
      refresh: `parallel-refresh-${randomUUID()}`,
      expires: 999_999
    };
    const nativeAuth: PiNativeAuthLeaseSource = {
      describe: () => ({
        accountId: "shared-vault-account",
        authGeneration,
        catalogGeneration,
        authenticated: true
      }),
      load: () => ({ catalogGeneration: 21, credentials: { "native-provider": initial } }),
      persist: async (input) => {
        persistCalls.push(input);
        resolvePersistEntered();
        await persistGate;
        authGeneration = "10";
        catalogGeneration = 22;
        return { catalogGeneration: 22 };
      }
    };
    const { store, router } = await fixture({ now: () => now, nativeAuthLeaseTtlMs: 5_000, nativeAuth });
    const bridge = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      expectedPiGeneration: 1,
      nativeAuthLease: {
        endpoint: "http://127.0.0.1:4318/internal/pi-native-auth",
        catalogGeneration: 21,
        providerIds: ["native-provider"],
        authenticatedProviderIds: ["native-provider"]
      }
    });
    const scope = (runId: string, runnerFence: string) => ({
      authorization: `Bearer ${bridge.mcpBridge.token}`,
      generation: 1,
      runnerProductGeneration: 1,
      sessionId: "session-1",
      targetId: "target-1",
      providerId: "native-provider",
      catalogGeneration: 21,
      runId,
      runnerFence
    } as const);
    const first = scope(randomUUID(), randomUUID());
    const second = scope(randomUUID(), randomUUID());
    const stillRunning = scope(randomUUID(), randomUUID());
    await router.executeNativeAuthLease({ ...first, action: "acquire" });
    await router.executeNativeAuthLease({ ...second, action: "acquire" });
    await router.executeNativeAuthLease({ ...stillRunning, action: "acquire" });

    const firstRelease = router.executeNativeAuthLease({
      ...first,
      action: "release",
      credential: { ...initial, access: `first-refresh-${randomUUID()}` }
    });
    await persistEntered;
    const secondRelease = router.executeNativeAuthLease({
      ...second,
      action: "release",
      credential: { ...initial, access: `second-refresh-${randomUUID()}` }
    });
    await expect(router.executeNativeAuthLease({ ...stillRunning, action: "validate" })).resolves.toEqual({
      active: true,
      validForMs: 5_000
    });
    resolvePersist();
    await expect(firstRelease).resolves.toEqual({ active: false });
    await expect(secondRelease).resolves.toEqual({ active: false });

    // Parent runtime/tool authority can retire while the already-acquired
    // detached child retains only its exact native-auth lease.
    bridge.revoke();
    now = 21_000;
    await expect(router.executeNativeAuthLease({ ...stillRunning, action: "validate" })).resolves.toEqual({
      active: true,
      validForMs: 5_000
    });
    await expect(router.executeNativeAuthLease({ ...stillRunning, action: "release" })).resolves.toEqual({ active: false });
    await expect(router.executeNativeAuthLease({ ...stillRunning, action: "release" })).resolves.toEqual({ active: false });
    expect(persistCalls).toHaveLength(1);

    await router.dispose();
    store.close();
  });

  it("keeps only the exact acquired detached lease across a parent reactivation generation", async () => {
    let now = 30_000;
    const credential = {
      type: "oauth",
      access: `reactivation-access-${randomUUID()}`,
      refresh: `reactivation-refresh-${randomUUID()}`,
      expires: 999_999
    };
    const nativeAuth: PiNativeAuthLeaseSource = {
      describe: () => ({
        accountId: "reactivation-account",
        authGeneration: "17",
        catalogGeneration: 31,
        authenticated: true
      }),
      load: () => ({ catalogGeneration: 31, credentials: { "native-provider": credential } }),
      persist: async () => ({ catalogGeneration: 31 })
    };
    const { store, router } = await fixture({ now: () => now, nativeAuthLeaseTtlMs: 5_000, nativeAuth });
    const bridge = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      expectedPiGeneration: 1,
      nativeAuthLease: {
        endpoint: "http://127.0.0.1:4318/internal/pi-native-auth",
        catalogGeneration: 31,
        providerIds: ["native-provider"],
        authenticatedProviderIds: ["native-provider"]
      }
    });
    const scope = {
      authorization: `Bearer ${bridge.mcpBridge.token}`,
      generation: 1,
      runnerProductGeneration: 1,
      sessionId: "session-1",
      targetId: "target-1",
      providerId: "native-provider",
      catalogGeneration: 31,
      runId: randomUUID(),
      runnerFence: randomUUID()
    } as const;
    await expect(router.executeNativeAuthLease({ ...scope, action: "acquire" })).resolves.toEqual({
      active: true,
      validForMs: 5_000,
      credential
    });

    const stored = store.getSession(scope.sessionId);
    store.updateSession(scope.sessionId, {
      binding: { ...stored.descriptor.binding, generation: 2 }
    }, stored.revision);
    bridge.revoke();
    now = 31_000;

    await expect(router.executeNativeAuthLease({ ...scope, action: "validate" })).resolves.toEqual({
      active: true,
      validForMs: 5_000
    });
    await expect(router.executeNativeAuthLease({ ...scope, action: "validate", runnerFence: randomUUID() }))
      .rejects.toThrow(/runner fence/iu);
    await expect(router.executeNativeAuthLease({ ...scope, action: "validate", generation: 2 }))
      .rejects.toThrow(/runner fence/iu);
    await expect(router.executeNativeAuthLease({
      ...scope,
      action: "acquire",
      generation: 2,
      runId: randomUUID(),
      runnerFence: randomUUID()
    })).rejects.toThrow(/invalid or expired/iu);
    await expect(router.executeNativeAuthLease({ ...scope, action: "release" })).resolves.toEqual({ active: false });
    await expect(router.executeNativeAuthLease({ ...scope, action: "release" })).resolves.toEqual({ active: false });

    await router.dispose();
    store.close();
  });

  it("recovers a live managed native-auth lease after a router restart without restoring Tool authority", async () => {
    let now = 50_000;
    const durable = await createNativeRecoveryRun();
    try {
    const accountId = `restart-account-${randomUUID()}`;
    const credential = {
      type: "oauth",
      access: `restart-access-${randomUUID()}`,
      refresh: `restart-refresh-${randomUUID()}`,
      expires: 999_999
    };
    const nativeAuth: PiNativeAuthLeaseSource = {
      describe: () => ({ accountId, authGeneration: "restart-auth-1", catalogGeneration: 41, authenticated: true }),
      load: () => ({ catalogGeneration: 41, credentials: { "native-provider": credential } }),
      persist: async () => ({ catalogGeneration: 41 })
    };
    const firstRecovery = nativeRecoveryFor(durable, () => now);
    const fixtureValue = await fixture({
      now: () => now,
      nativeAuthLeaseTtlMs: 15_000,
      nativeAuth,
      nativeAuthRecovery: firstRecovery,
      trustedManagedRunnerScriptSha256: durable.runnerScriptSha256
    });
    const { store, credentials, factory, artifacts, router } = fixtureValue;
    const bridge = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      expectedPiGeneration: 1,
      nativeAuthLease: {
        endpoint: "http://127.0.0.1:4318/internal/pi-native-auth",
        catalogGeneration: 41,
        providerIds: ["native-provider"],
        authenticatedProviderIds: ["native-provider"]
      }
    });
    const authorization = `Bearer ${bridge.mcpBridge.token}`;

    // Configuring recovery does not cause an ordinary native-auth lease to
    // create durable authority.
    const ordinaryScope = {
      authorization,
      generation: 1,
      runnerProductGeneration: 1,
      sessionId: "session-1",
      targetId: "target-1",
      providerId: "native-provider",
      catalogGeneration: 41,
      runId: randomUUID(),
      runnerFence: randomUUID()
    } as const;
    await router.executeNativeAuthLease({ ...ordinaryScope, action: "acquire" });
    await router.executeNativeAuthLease({ ...ordinaryScope, action: "release" });
    await expect(readFile(join(durable.stateRoot, "leases.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    const scope = {
      authorization,
      generation: 1,
      runnerProductGeneration: 1,
      sessionId: "session-1",
      targetId: "target-1",
      providerId: "native-provider",
      catalogGeneration: 41,
      runId: durable.runId,
      runnerFence: durable.runnerFence
    } as const;
    const acquired = await router.executeNativeAuthLease({
      ...scope,
      action: "acquire",
      recovery: { runnerPid: durable.runnerPid }
    });
    expect(acquired).toMatchObject({ active: true, validForMs: 15_000, credential });
    expect(acquired.recoveryProof).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    let recoveryProof = acquired.recoveryProof!;
    await expect(router.executeNativeAuthLease({
      ...scope,
      action: "acquire",
      recovery: { runnerPid: durable.runnerPid }
    })).resolves.toMatchObject({
      active: true,
      validForMs: 15_000,
      credential,
      recoveryProof
    });

    const storedSession = store.getSession("session-1");
    store.updateSession("session-1", {
      binding: { ...storedSession.descriptor.binding, generation: 2 }
    }, storedSession.revision);

    // This is the service fault boundary: every in-memory grant and detached
    // lease disappears while the runner and its durable lineage stay alive.
    await router.dispose();
    const restarted = new McpRouter({
      store,
      credentials,
      clientFactory: factory,
      resultArtifacts: artifacts,
      now: () => now,
      nativeAuthLeaseTtlMs: 15_000,
      nativeAuth,
      nativeAuthRecovery: nativeRecoveryFor(durable, () => now),
      trustedManagedRunnerScriptSha256: durable.runnerScriptSha256
    });
    await restarted.initialize();
    await expect(restarted.executeBridgeCall({
      authorization,
      requestId: "expired-native-auth-bridge",
      generation: 1,
      sessionId: "session-1",
      targetId: "target-1",
      serverId: "unavailable",
      toolName: "unavailable"
    })).rejects.toThrow(/credential is invalid or expired/iu);

    // The original acquire committed but its response may have been lost.
    // After restart the exact live runner can rotate the durable proof digest
    // and receive the credential again without recovering Tool authority.
    const lostProof = recoveryProof;
    const redelivered = await restarted.executeNativeAuthLease({
      ...scope,
      action: "acquire",
      recovery: { runnerPid: durable.runnerPid }
    });
    expect(redelivered).toMatchObject({ active: true, validForMs: 15_000, credential });
    expect(redelivered.recoveryProof).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(redelivered.recoveryProof).not.toBe(lostProof);
    recoveryProof = redelivered.recoveryProof!;
    await expect(restarted.executeNativeAuthLease({
      ...scope,
      action: "validate",
      recoveryProof: lostProof
    })).rejects.toThrow(/expired or revoked|invalid or expired|product scope/iu);

    now = 51_000;
    await expect(restarted.executeNativeAuthLease({
      ...scope,
      action: "validate",
      recoveryProof
    })).resolves.toEqual({ active: true, validForMs: 15_000 });
    await expect(restarted.executeNativeAuthLease({
      ...scope,
      action: "validate",
      recoveryProof: Buffer.from(randomUUID().replace(/-/gu, "").padEnd(32, "0")).toString("base64url").slice(0, 43)
    })).rejects.toThrow(/expired or revoked|invalid or expired|product scope/iu);
    await expect(restarted.executeNativeAuthLease({
      ...scope,
      action: "release",
      recoveryProof
    })).resolves.toEqual({ active: false });
    await expect(restarted.executeNativeAuthLease({
      ...scope,
      action: "release",
      recoveryProof
    })).resolves.toEqual({ active: false });

    await restarted.dispose();
    const restartedAfterRelease = new McpRouter({
      store,
      credentials,
      clientFactory: factory,
      resultArtifacts: artifacts,
      now: () => now,
      nativeAuthLeaseTtlMs: 15_000,
      nativeAuth,
      nativeAuthRecovery: nativeRecoveryFor(durable, () => now),
      trustedManagedRunnerScriptSha256: durable.runnerScriptSha256
    });
    await restartedAfterRelease.initialize();
    await expect(restartedAfterRelease.executeNativeAuthLease({
      ...scope,
      action: "release",
      recoveryProof
    })).resolves.toEqual({ active: false });

    const catalog = await readFile(join(durable.stateRoot, "leases.json"), "utf8");
    expect(catalog).not.toContain(recoveryProof);
    expect(catalog).not.toContain(accountId);
    expect(catalog).not.toContain(bridge.mcpBridge.token);
    expect(catalog).not.toContain(credential.access);
    expect(catalog).not.toContain(credential.refresh);
    await restartedAfterRelease.dispose();
    store.close();
    } finally {
      await rm(durable.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
  });

  it("uses a one-shot signed runner reservation across service restarts without an OS process API", async () => {
    let now = 60_000;
    const durable = await createNativeRecoveryRun();
    try {
      const accountId = `signed-restart-account-${randomUUID()}`;
      const credential = {
        type: "oauth",
        access: `signed-restart-access-${randomUUID()}`,
        refresh: `signed-restart-refresh-${randomUUID()}`
      };
      const nativeAuth: PiNativeAuthLeaseSource = {
        describe: () => ({ accountId, authGeneration: "signed-auth-1", catalogGeneration: 43, authenticated: true }),
        load: () => ({ catalogGeneration: 43, credentials: { "native-provider": credential } }),
        persist: async () => ({ catalogGeneration: 43 })
      };
      const first = await fixture({
        now: () => now,
        nativeAuthLeaseTtlMs: 15_000,
        nativeAuth,
        nativeAuthRecovery: nativeRecoveryFor(durable, () => now, false),
        trustedManagedRunnerScriptSha256: durable.runnerScriptSha256
      });
      const bridge = first.router.createPiBridgeSnapshot({
        endpoint: "http://127.0.0.1:4318/internal/mcp",
        expectedPiGeneration: 1,
        nativeAuthLease: {
          endpoint: "http://127.0.0.1:4318/internal/pi-native-auth",
          catalogGeneration: 43,
          providerIds: ["native-provider"],
          authenticatedProviderIds: ["native-provider"]
        }
      });
      const authorization = `Bearer ${bridge.mcpBridge.token}`;
      const launchAuthorization = bridge.mcpBridge.nativeAuthReservationToken;
      if (launchAuthorization === undefined) throw new Error("signed reservation authority fixture is unavailable");
      const scope = {
        generation: 1,
        runnerProductGeneration: 1,
        sessionId: "session-1",
        targetId: "target-1",
        providerId: "native-provider",
        catalogGeneration: 43,
        runId: durable.runId,
        runnerFence: durable.runnerFence
      } as const;
      const keys = generateKeyPairSync("ed25519");
      const publicKey = keys.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
      const publicKeyDigest = createHash("sha256").update(publicKey).digest("hex");
      const reserveInput = {
        ...scope,
        authorization,
        launchAuthorization,
        publicKey
      } as const;
      await expect(first.router.reserveNativeAuthRunner({
        ...reserveInput,
        launchAuthorization: undefined
      })).rejects.toThrow(/outside this runtime snapshot/iu);
      await expect(first.router.reserveNativeAuthRunner({
        ...reserveInput,
        launchAuthorization: bridge.mcpBridge.token
      })).rejects.toThrow(/outside this runtime snapshot/iu);
      const reserved = await first.router.reserveNativeAuthRunner(reserveInput);
      expect(reserved).toMatchObject({ reserved: true, serviceGeneration: 1, validForMs: 15_000 });
      await bindSignedNativeRecoveryRun(durable, reserved.reservationId, publicKey, publicKeyDigest);

      // The reservation is committed, but no credential response exists yet.
      // The service and ordinary bridge grant disappear, and parent resume
      // advances its current product binding generation.
      const storedSession = first.store.getSession("session-1");
      first.store.updateSession("session-1", {
        binding: { ...storedSession.descriptor.binding, generation: 2 }
      }, storedSession.revision);
      bridge.revoke();
      await first.router.dispose();

      const restarted = new McpRouter({
        store: first.store,
        credentials: first.credentials,
        clientFactory: first.factory,
        resultArtifacts: first.artifacts,
        now: () => now,
        nativeAuthLeaseTtlMs: 15_000,
        nativeAuth,
        nativeAuthRecovery: nativeRecoveryFor(durable, () => now, false),
        trustedManagedRunnerScriptSha256: durable.runnerScriptSha256
      });
      await restarted.initialize();
      await expect(restarted.executeBridgeCall({
        authorization,
        requestId: "expired-restarted-native-auth-bridge",
        generation: 1,
        sessionId: "session-1",
        targetId: "target-1",
        serverId: "unavailable",
        toolName: "unavailable"
      })).rejects.toThrow(/credential is invalid or expired/iu);

      const runner = {
        reservationId: reserved.reservationId,
        privateKey: keys.privateKey,
        runnerPid: durable.runnerPid
      };
      const acquired = await restarted.executeNativeAuthLease({
        ...scope,
        authorization,
        action: "acquire",
        recovery: { runnerPid: durable.runnerPid },
        runnerProof: signedRouterProof(scope, runner, "acquire")
      });
      expect(acquired).toMatchObject({ active: true, validForMs: 15_000, credential });
      const lostProof = acquired.recoveryProof!;

      // Lose the successful acquire response together with the process. The
      // restarted service rotates a fresh raw proof from the durable digest.
      await restarted.dispose();
      const restartedAfterLostResponse = new McpRouter({
        store: first.store,
        credentials: first.credentials,
        clientFactory: first.factory,
        resultArtifacts: first.artifacts,
        now: () => now,
        nativeAuthLeaseTtlMs: 15_000,
        nativeAuth,
        nativeAuthRecovery: nativeRecoveryFor(durable, () => now, false),
        trustedManagedRunnerScriptSha256: durable.runnerScriptSha256
      });
      await restartedAfterLostResponse.initialize();
      const redelivered = await restartedAfterLostResponse.executeNativeAuthLease({
        ...scope,
        authorization,
        action: "acquire",
        recovery: { runnerPid: durable.runnerPid },
        runnerProof: signedRouterProof(scope, runner, "acquire")
      });
      expect(redelivered).toMatchObject({ active: true, validForMs: 15_000, credential });
      const recoveryProof = redelivered.recoveryProof!;
      expect(recoveryProof).not.toBe(lostProof);

      now += 1_000;
      await expect(restartedAfterLostResponse.executeNativeAuthLease({
        ...scope,
        authorization,
        action: "validate",
        recoveryProof,
        runnerProof: signedRouterProof(scope, runner, "validate", recoveryProof)
      })).resolves.toEqual({ active: true, validForMs: 15_000 });
      await restartedAfterLostResponse.revokeNativeAuthSession({
        sessionId: scope.sessionId,
        targetId: "target-remote"
      });
      await expect(restartedAfterLostResponse.executeNativeAuthLease({
        ...scope,
        authorization,
        action: "validate",
        recoveryProof,
        runnerProof: signedRouterProof(scope, runner, "validate", recoveryProof)
      })).resolves.toEqual({ active: true, validForMs: 15_000 });
      await restartedAfterLostResponse.revokeNativeAuthSession({
        sessionId: scope.sessionId,
        targetId: scope.targetId
      });
      await expect(restartedAfterLostResponse.executeNativeAuthLease({
        ...scope,
        authorization,
        action: "validate",
        recoveryProof,
        runnerProof: signedRouterProof(scope, runner, "validate", recoveryProof)
      })).rejects.toThrow(/reservation scope|expired or revoked/iu);

      const catalog = await readFile(join(durable.stateRoot, "leases.json"), "utf8");
      const privateKeyCanary = keys.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url");
      for (const canary of [accountId, authorization, bridge.mcpBridge.token, launchAuthorization, lostProof, recoveryProof,
        credential.access, credential.refresh, privateKeyCanary]) {
        expect(catalog).not.toContain(canary);
      }
      expect(JSON.parse(catalog)).toMatchObject({ records: [], transitions: [], reservations: [] });
      await restartedAfterLostResponse.dispose();
      first.store.close();
    } finally {
      await rm(durable.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
  });

  it("separates the current reservation route generation from the runner product generation", async () => {
    const durable = await createNativeRecoveryRun();
    try {
      const nativeAuth: PiNativeAuthLeaseSource = {
        describe: () => ({ accountId: "generation-account", authGeneration: "generation-auth", catalogGeneration: 47, authenticated: true }),
        load: () => ({ catalogGeneration: 47, credentials: {} }),
        persist: async () => ({ catalogGeneration: 47 })
      };
      const current = await fixture({
        nativeAuth,
        nativeAuthRecovery: nativeRecoveryFor(durable, Date.now, false),
        trustedManagedRunnerScriptSha256: durable.runnerScriptSha256
      });
      const session = current.store.getSession("session-1");
      current.store.updateSession("session-1", {
        binding: { ...session.descriptor.binding, generation: 2 }
      }, session.revision);
      const bridge = current.router.createPiBridgeSnapshot({
        endpoint: "http://127.0.0.1:4318/internal/mcp",
        expectedPiGeneration: 2,
        nativeAuthLease: {
          endpoint: "http://127.0.0.1:4318/internal/pi-native-auth",
          catalogGeneration: 47,
          providerIds: ["native-provider"],
          authenticatedProviderIds: ["native-provider"]
        }
      });
      const publicKey = generateKeyPairSync("ed25519").publicKey
        .export({ format: "der", type: "spki" }).toString("base64url");
      const reservation = await current.router.reserveNativeAuthRunner({
        authorization: `Bearer ${bridge.mcpBridge.token}`,
        launchAuthorization: bridge.mcpBridge.nativeAuthReservationToken,
        generation: 2,
        runnerProductGeneration: 1,
        sessionId: "session-1",
        targetId: "target-1",
        providerId: "native-provider",
        catalogGeneration: 47,
        runId: durable.runId,
        runnerFence: durable.runnerFence,
        publicKey
      });
      expect(reservation.serviceGeneration).toBe(2);
      const catalog = JSON.parse(await readFile(join(durable.stateRoot, "leases.json"), "utf8")) as {
        reservations: Array<Record<string, unknown>>;
      };
      expect(catalog.reservations).toEqual([expect.objectContaining({
        serviceGeneration: 2,
        runnerProductGeneration: 1
      })]);
      expect(JSON.stringify(catalog)).not.toContain(bridge.mcpBridge.nativeAuthReservationToken);
      await current.router.dispose();
      current.store.close();
    } finally {
      await rm(durable.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
  });

  it("fences in-flight native-auth reservations and restores only a post-reconciliation grant", async () => {
    const durable = await createNativeRecoveryRun();
    try {
      const credential = {
        type: "oauth",
        access: `fenced-access-${randomUUID()}`,
        refresh: `fenced-refresh-${randomUUID()}`
      };
      const nativeAuth: PiNativeAuthLeaseSource = {
        describe: (providerId) => ({
          accountId: `${providerId}-account`,
          authGeneration: `${providerId}-auth`,
          catalogGeneration: 49,
          authenticated: true
        }),
        load: ({ providerIds }) => ({
          catalogGeneration: 49,
          credentials: Object.fromEntries(providerIds.map((providerId) => [providerId, credential]))
        }),
        persist: async () => ({ catalogGeneration: 49 })
      };
      const realRecovery = nativeRecoveryFor(durable, Date.now, false);
      const reservationStarted = deferred<void>();
      const finishReservation = deferred<void>();
      let gateFirstReservation = false;
      const recovery = new Proxy(realRecovery, {
        get(target, property, receiver) {
          if (property === "reserve") {
            return async (input: Parameters<NativeAuthRecoveryPort["reserve"]>[0]) => {
              if (gateFirstReservation) {
                gateFirstReservation = false;
                reservationStarted.resolve();
                await finishReservation.promise;
              }
              return target.reserve(input);
            };
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
      }) as NativeAuthRecoveryPort;
      const current = await fixture({
        nativeAuth,
        nativeAuthRecovery: recovery,
        trustedManagedRunnerScriptSha256: durable.runnerScriptSha256
      });
      const snapshot = () => current.router.createPiBridgeSnapshot({
        endpoint: "http://127.0.0.1:4318/internal/mcp",
        expectedPiGeneration: 1,
        nativeAuthLease: {
          endpoint: "http://127.0.0.1:4318/internal/pi-native-auth",
          catalogGeneration: 49,
          providerIds: ["native-provider", "sibling-provider"],
          authenticatedProviderIds: ["native-provider", "sibling-provider"]
        }
      });
      const oldBridge = snapshot();
      const reservationInput = (bridge: typeof oldBridge, providerId: string, publicKey?: string) => ({
        authorization: `Bearer ${bridge.mcpBridge.token}`,
        launchAuthorization: bridge.mcpBridge.nativeAuthReservationToken,
        generation: 1,
        runnerProductGeneration: 1,
        sessionId: "session-1",
        targetId: "target-1",
        providerId,
        catalogGeneration: 49,
        runId: randomUUID(),
        runnerFence: randomUUID(),
        publicKey: publicKey ?? generateKeyPairSync("ed25519").publicKey
          .export({ format: "der", type: "spki" }).toString("base64url")
      });
      const targetKeys = generateKeyPairSync("ed25519");
      const siblingKeys = generateKeyPairSync("ed25519");
      const targetReservationInput = reservationInput(
        oldBridge,
        "native-provider",
        targetKeys.publicKey.export({ format: "der", type: "spki" }).toString("base64url")
      );
      const siblingReservationInput = reservationInput(
        oldBridge,
        "sibling-provider",
        siblingKeys.publicKey.export({ format: "der", type: "spki" }).toString("base64url")
      );
      const targetReservation = await current.router.reserveNativeAuthRunner(targetReservationInput);
      const siblingReservation = await current.router.reserveNativeAuthRunner(siblingReservationInput);
      const verifyReservation = (
        input: typeof targetReservationInput,
        reservationId: string,
        privateKey: KeyObject
      ) => realRecovery.verifyRunnerProof({
        sessionId: input.sessionId,
        targetId: input.targetId,
        serviceGeneration: input.generation,
        runnerProductGeneration: input.runnerProductGeneration,
        providerId: input.providerId,
        catalogGeneration: input.catalogGeneration,
        runId: input.runId,
        runnerFence: input.runnerFence,
        action: "acquire",
        proof: signedRouterProof(input, { reservationId, privateKey, runnerPid: durable.runnerPid }, "acquire"),
        credentialDigest: createHash("sha256").update("").digest("hex"),
        location: "local"
      });
      expect(() => verifyReservation(
        targetReservationInput,
        targetReservation.reservationId,
        targetKeys.privateKey
      )).not.toThrow();
      expect(() => verifyReservation(
        siblingReservationInput,
        siblingReservation.reservationId,
        siblingKeys.privateKey
      )).not.toThrow();

      gateFirstReservation = true;
      const crossedReservationInput = reservationInput(oldBridge, "native-provider");
      const pending = current.router.reserveNativeAuthRunner(crossedReservationInput);
      await reservationStarted.promise;

      const fence = current.router.fenceNativeAuthProvider("native-provider");
      let settled = false;
      void fence.settlement.then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      const duringFenceBridge = snapshot();
      await expect(current.router.reserveNativeAuthRunner(reservationInput(oldBridge, "native-provider")))
        .rejects.toThrow(/route is revoked/iu);
      await expect(current.router.reserveNativeAuthRunner(reservationInput(oldBridge, "sibling-provider")))
        .resolves.toMatchObject({ reserved: true });

      finishReservation.resolve();
      await expect(pending).rejects.toThrow(/route changed/iu);
      await fence.settlement;
      expect(settled).toBe(true);
      expect(current.router.reconcileNativeAuthProvider("native-provider", {})).toBe(false);
      expect(current.router.reconcileNativeAuthProvider("native-provider", fence.routeToken)).toBe(true);
      expect(() => verifyReservation(
        targetReservationInput,
        targetReservation.reservationId,
        targetKeys.privateKey
      )).toThrow(/outside its reservation scope/iu);
      expect(() => verifyReservation(
        siblingReservationInput,
        siblingReservation.reservationId,
        siblingKeys.privateKey
      )).not.toThrow();
      const catalogAfterFence = JSON.parse(await readFile(join(durable.stateRoot, "leases.json"), "utf8")) as {
        reservations: Array<{ readonly providerId: string; readonly runId: string }>;
      };
      expect(catalogAfterFence.reservations).toContainEqual(
        expect.objectContaining({ providerId: "sibling-provider", runId: siblingReservationInput.runId })
      );
      expect(catalogAfterFence.reservations.every((reservation) =>
        reservation.providerId === "sibling-provider")).toBe(true);
      expect(catalogAfterFence.reservations.some((reservation) =>
        reservation.runId === crossedReservationInput.runId
        || reservation.runId === targetReservationInput.runId)).toBe(false);
      await expect(current.router.reserveNativeAuthRunner(reservationInput(oldBridge, "native-provider")))
        .rejects.toThrow(/outside this runtime snapshot/iu);
      await expect(current.router.reserveNativeAuthRunner(reservationInput(duringFenceBridge, "native-provider")))
        .rejects.toThrow(/outside this runtime snapshot/iu);
      const freshBridge = snapshot();
      await expect(current.router.reserveNativeAuthRunner(reservationInput(freshBridge, "native-provider")))
        .resolves.toMatchObject({ reserved: true });

      await current.router.dispose();
      current.store.close();
    } finally {
      await rm(durable.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
  });

  it("accepts only MAC-attested remote runners across a service bearer rotation", async () => {
    let now = 70_000;
    const durable = await createNativeRecoveryRun();
    try {
      const accountId = `remote-account-${randomUUID()}`;
      const credential = { type: "oauth", access: `remote-access-${randomUUID()}`, refresh: `remote-refresh-${randomUUID()}` };
      const nativeAuth: PiNativeAuthLeaseSource = {
        describe: () => ({ accountId, authGeneration: "remote-auth-1", catalogGeneration: 51, authenticated: true }),
        load: () => ({ catalogGeneration: 51, credentials: { "native-provider": credential } }),
        persist: async () => ({ catalogGeneration: 51 })
      };
      const first = await fixture({
        now: () => now,
        nativeAuthLeaseTtlMs: 15_000,
        nativeAuth,
        nativeAuthRecovery: nativeRecoveryFor(durable, () => now),
        trustedManagedRunnerScriptSha256: durable.runnerScriptSha256
      });
      const firstBridge = first.router.createPiBridgeSnapshot({
        endpoint: "http://127.0.0.1:4318/internal/mcp",
        expectedPiGeneration: 1,
        nativeAuthLease: {
          endpoint: "http://127.0.0.1:4318/internal/pi-native-auth",
          catalogGeneration: 51,
          providerIds: ["native-provider"],
          authenticatedProviderIds: ["native-provider"]
        }
      });
      const firstToken = firstBridge.mcpBridge.token;
      const scope = {
        generation: 1,
        runnerProductGeneration: 1,
        sessionId: "session-remote",
        targetId: "target-remote",
        providerId: "native-provider",
        catalogGeneration: 51,
        runId: durable.runId,
        runnerFence: durable.runnerFence
      } as const;

      // Foreground/parallel children use the ordinary in-memory lease path.
      // A remote target alone must not turn that path into durable recovery or
      // require runner attestation.
      const foregroundScope = {
        ...scope,
        runId: randomUUID(),
        runnerFence: randomUUID()
      } as const;
      await expect(first.router.executeNativeAuthLease({
        ...foregroundScope,
        authorization: `Bearer ${firstToken}`,
        action: "acquire"
      })).resolves.toEqual({ active: true, validForMs: 15_000, credential });
      await expect(first.router.executeNativeAuthLease({
        ...foregroundScope,
        authorization: `Bearer ${firstToken}`,
        action: "validate"
      })).resolves.toEqual({ active: true, validForMs: 15_000 });
      await expect(first.router.executeNativeAuthLease({
        ...foregroundScope,
        authorization: `Bearer ${firstToken}`,
        action: "release"
      })).resolves.toEqual({ active: false });

      // A remote PID that happens to equal a local process is never accepted
      // through the local inspector path.
      await expect(first.router.executeNativeAuthLease({
        ...scope,
        authorization: `Bearer ${firstToken}`,
        action: "acquire",
        recovery: { runnerPid: durable.runnerPid }
      })).rejects.toThrow(/attestation is unavailable/iu);

      const acquired = await first.router.executeNativeAuthLease({
        ...scope,
        authorization: `Bearer ${firstToken}`,
        action: "acquire",
        recovery: { runnerPid: durable.runnerPid },
        remoteRunnerAttestation: remoteAttestation(scope, "acquire", firstToken, durable)
      });
      expect(acquired).toMatchObject({ active: true, validForMs: 15_000, credential });
      const proof = acquired.recoveryProof!;
      await first.router.dispose();

      const restarted = new McpRouter({
        store: first.store,
        credentials: first.credentials,
        clientFactory: first.factory,
        resultArtifacts: first.artifacts,
        now: () => now,
        nativeAuthLeaseTtlMs: 15_000,
        nativeAuth,
        nativeAuthRecovery: nativeRecoveryFor(durable, () => now),
        trustedManagedRunnerScriptSha256: durable.runnerScriptSha256
      });
      await restarted.initialize();
      const secondBridge = restarted.createPiBridgeSnapshot({
        endpoint: "http://127.0.0.1:4318/internal/mcp",
        expectedPiGeneration: 1,
        nativeAuthLease: {
          endpoint: "http://127.0.0.1:4318/internal/pi-native-auth",
          catalogGeneration: 51,
          providerIds: ["native-provider"],
          authenticatedProviderIds: ["native-provider"]
        }
      });
      const secondToken = secondBridge.mcpBridge.token;
      expect(secondToken).not.toBe(firstToken);
      const forged = remoteAttestation(scope, "validate", firstToken, durable);
      await expect(restarted.executeNativeAuthLease({
        ...scope,
        authorization: `Bearer ${secondToken}`,
        action: "validate",
        recoveryProof: proof,
        remoteRunnerAttestation: forged
      })).rejects.toThrow(/attestation is invalid/iu);

      now += 1_000;
      const validateAttestation = remoteAttestation(scope, "validate", secondToken, durable);
      await expect(restarted.executeNativeAuthLease({
        ...scope,
        authorization: `Bearer ${secondToken}`,
        action: "validate",
        recoveryProof: proof,
        remoteRunnerAttestation: validateAttestation
      })).resolves.toEqual({ active: true, validForMs: 15_000 });
      await restarted.dispose();
      const restartedAgain = new McpRouter({
        store: first.store,
        credentials: first.credentials,
        clientFactory: first.factory,
        resultArtifacts: first.artifacts,
        now: () => now,
        nativeAuthLeaseTtlMs: 15_000,
        nativeAuth,
        nativeAuthRecovery: nativeRecoveryFor(durable, () => now),
        trustedManagedRunnerScriptSha256: durable.runnerScriptSha256
      });
      await restartedAgain.initialize();
      await expect(restartedAgain.executeNativeAuthLease({
        ...scope,
        authorization: `Bearer ${secondToken}`,
        action: "validate",
        recoveryProof: proof,
        remoteRunnerAttestation: validateAttestation
      })).rejects.toThrow(/replayed/iu);
      await expect(restartedAgain.executeNativeAuthLease({
        ...scope,
        authorization: `Bearer ${secondToken}`,
        action: "release",
        recoveryProof: proof,
        remoteRunnerAttestation: remoteAttestation(scope, "release", secondToken, durable)
      })).resolves.toEqual({ active: false });

      const catalog = await readFile(join(durable.stateRoot, "leases.json"), "utf8");
      for (const canary of [accountId, firstToken, secondToken, proof, credential.access, credential.refresh]) {
        expect(catalog).not.toContain(canary);
      }
      await restartedAgain.dispose();
      first.store.close();
    } finally {
      await rm(durable.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
  });

  it("preserves a complete tool description beyond sixteen KiB in the runtime snapshot", async () => {
    const { store, factory, router } = await fixture();
    const description = `description-start-${"x".repeat(16_384)}-description-end`;
    factory.toolDescription = description;

    const descriptor = await router.upsert({
      id: "long-description",
      displayName: "Long description MCP",
      transport: "streamable_http",
      endpoint: "https://mcp.example.test/rpc",
      enabled: true,
      credentialBindings: []
    });
    const bridge = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp" });

    expect(descriptor.tools[0]?.description).toBe(description);
    expect(bridge.mcpBridge.tools.find((tool) => tool.serverId === "long-description")?.description)
      .toBe(description);
    bridge.revoke();
    await router.dispose();
    store.close();
  });

  it("discovers every tools/list page and makes a final-page tool callable from the frozen grant", async () => {
    const { store, factory, router } = await fixture();
    factory.listToolsHandler = async (cursor) => cursor === undefined
      ? { tools: [listedTool("page_one")], nextCursor: "page-2" }
      : cursor === "page-2"
        ? { tools: [listedTool("page_two")], nextCursor: "page-3" }
        : { tools: [listedTool("page_three")] };

    const descriptor = await router.upsert({
      id: "paged",
      displayName: "Paged MCP",
      transport: "streamable_http",
      endpoint: "https://mcp.example.test/rpc",
      enabled: true,
      credentialBindings: []
    });
    const bridge = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      expectedPiGeneration: 1
    });
    const result = await router.executeBridgeCall({
      ...bridgeScope(1),
      authorization: `Bearer ${bridge.mcpBridge.token}`,
      generation: 1,
      serverId: "paged",
      toolName: "page_three"
    });

    expect(descriptor).toMatchObject({
      state: "connected",
      tools: [{ name: "page_one" }, { name: "page_two" }, { name: "page_three" }]
    });
    expect(factory.listCursors).toEqual([undefined, "page-2", "page-3"]);
    expect(new Set(factory.listSignals).size).toBe(1);
    expect(factory.calledTools).toEqual(["page_three"]);
    expect(result).toMatchObject({ isError: false });
    bridge.revoke();
    await router.dispose();
    store.close();
  });

  it("fails the complete generation with a typed error when tools/list repeats a cursor", async () => {
    const { store, factory, router } = await fixture();
    factory.listToolsHandler = async (cursor) => ({
      tools: [listedTool(cursor === undefined ? "first" : "second")],
      nextCursor: "repeat"
    });

    const descriptor = await router.upsert({
      id: "cyclic",
      displayName: "Cyclic MCP",
      transport: "streamable_http",
      endpoint: "https://mcp.example.test/rpc",
      enabled: true,
      credentialBindings: []
    });
    const bridge = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp" });

    expect(descriptor).toMatchObject({ state: "error", errorCode: "pagination_cycle", tools: [] });
    expect(factory.listCursors).toEqual([undefined, "repeat"]);
    expect(factory.closed).toContain(descriptor.runtimeGeneration);
    expect(bridge.mcpBridge.tools.some((tool) => tool.serverId === "cyclic")).toBe(false);
    bridge.revoke();
    await router.dispose();
    store.close();
  });

  it("uses one total timeout signal and aborts a stalled second tools/list page", async () => {
    const { store, factory, router } = await fixture({ toolDiscoveryPolicy: { timeoutMs: 25 } });
    factory.listToolsHandler = async (cursor, signal) => {
      if (cursor === undefined) return { tools: [listedTool("first")], nextCursor: "slow" };
      return await new Promise<McpToolListPage>((_resolve, reject) => {
        const abort = (): void => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    };

    const descriptor = await router.upsert({
      id: "slow",
      displayName: "Slow MCP",
      transport: "streamable_http",
      endpoint: "https://mcp.example.test/rpc",
      enabled: true,
      credentialBindings: []
    });

    expect(descriptor).toMatchObject({ state: "error", errorCode: "timed_out", tools: [] });
    expect(factory.listCursors).toEqual([undefined, "slow"]);
    expect(new Set(factory.listSignals).size).toBe(1);
    expect(factory.listSignals[0]?.aborted).toBe(true);
    expect(factory.closed).toContain(descriptor.runtimeGeneration);
    await router.dispose();
    store.close();
  });

  it("rejects page, tool, and aggregate JSON budget overflow without publishing a partial catalog", async () => {
    const cases: readonly {
      readonly id: string;
      readonly policy: NonNullable<McpRouterOptions["toolDiscoveryPolicy"]>;
      readonly expectedCode: "page_limit" | "tool_limit" | "catalog_too_large";
      readonly handler: (cursor: string | undefined) => Promise<McpToolListPage>;
    }[] = [{
      id: "pages",
      policy: { maximumPages: 2 },
      expectedCode: "page_limit",
      handler: async (cursor) => ({
        tools: [listedTool(cursor ?? "first")],
        nextCursor: cursor === undefined ? "second" : "third"
      })
    }, {
      id: "tools",
      policy: { maximumTools: 2 },
      expectedCode: "tool_limit",
      handler: async () => ({ tools: [listedTool("one"), listedTool("two"), listedTool("three")] })
    }, {
      id: "bytes",
      policy: { maximumBytes: 600 },
      expectedCode: "catalog_too_large",
      handler: async (cursor) => cursor === undefined
        ? { tools: [listedTool("small")], nextCursor: "large" }
        : { tools: [listedTool("large", "x".repeat(1_000))] }
    }];

    for (const testCase of cases) {
      const { store, factory, router } = await fixture({ toolDiscoveryPolicy: testCase.policy });
      factory.listToolsHandler = testCase.handler;
      const descriptor = await router.upsert({
        id: testCase.id,
        displayName: `${testCase.id} MCP`,
        transport: "streamable_http",
        endpoint: `https://${testCase.id}.example.test/rpc`,
        enabled: true,
        credentialBindings: []
      });
      const bridge = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp" });
      expect(descriptor).toMatchObject({ state: "error", errorCode: testCase.expectedCode, tools: [] });
      expect(bridge.mcpBridge.tools.some((tool) => tool.serverId === testCase.id)).toBe(false);
      expect(factory.closed).toContain(descriptor.runtimeGeneration);
      bridge.revoke();
      await router.dispose();
      store.close();
    }
  });

  it.each(["streamable_http", "sse"] as const)("resolves %s header references only at transport creation and never persists the value", async (transport) => {
    const { store, factory, router } = await fixture();
    const descriptor = await router.upsert({
      id: "search",
      displayName: "Search MCP",
      transport,
      endpoint: "https://mcp.example.test/rpc",
      enabled: true,
      credentialBindings: [
        { target: "header", name: "Authorization", credentialReferenceId: "cred_mcp_header" },
        { target: "header", name: "X-Tenant", credentialReferenceId: "cred_mcp_tenant" }
      ]
    });

    expect(descriptor).toMatchObject({ state: "connected", tools: [{ name: "echo" }] });
    expect(descriptor.credentialBindings).toEqual([
      { target: "header", name: "Authorization", credentialReferenceId: "cred_mcp_header", configured: true },
      { target: "header", name: "X-Tenant", credentialReferenceId: "cred_mcp_tenant", configured: true }
    ]);
    expect(descriptor.configuration).toEqual({ case: transport === "sse" ? "sse" : "streamableHttp", endpoint: "https://mcp.example.test/rpc" });
    expect(factory.inputs[0]?.credentials).toEqual({
      "header:Authorization": "mcp-header-secret-value",
      "header:X-Tenant": "mcp-tenant-secret-value"
    });
    expect(stringify(store.listSettings())).not.toContain("mcp-header-secret-value");
    expect(stringify(store.listSettings())).not.toContain("mcp-tenant-secret-value");
    expect(stringify(router.list())).not.toContain("mcp-header-secret-value");
    expect(stringify(router.list())).not.toContain("mcp-tenant-secret-value");
    await router.dispose();
    store.close();
  });

  it("fences create and edit upserts against the exact saved revision", async () => {
    const { store, router } = await fixture();
    const input = {
      id: "search",
      displayName: "Search MCP",
      transport: "streamable_http" as const,
      endpoint: "https://mcp.example.test/rpc",
      enabled: false,
      credentialBindings: []
    };
    const first = await router.upsert(input, 0n);
    await expect(router.upsert({ ...input, displayName: "Unexpected overwrite" }, 0n)).rejects.toThrow(/concurrently/u);
    const second = await router.upsert({ ...input, displayName: "Edited" }, first.version);
    await expect(router.upsert({ ...input, displayName: "Stale edit" }, first.version)).rejects.toThrow(/concurrently/u);
    expect(router.get("search")).toMatchObject({ id: "search", displayName: "Edited", version: second.version });
    await router.dispose();
    store.close();
  });

  it("keeps the current MCP runtime available when restart cannot save its new generation", async () => {
    const { store, router, factory, root } = await fixture();
    const endpoint = "http://127.0.0.1:4318/internal/mcp";
    const serverId = "search";
    const grant = (generation: number) => router.createPiBridgeSnapshot({
      endpoint, sessionId: `session-${generation}`, targetId: "target-1", expectedPiGeneration: generation
    });
    const echo = (generation: number, token: string) => router.executeBridgeCall({
      ...bridgeScope(generation), authorization: `Bearer ${token}`, generation,
      serverId, toolName: "echo", arguments: { value: "available" }
    });
    try {
      const original = await router.upsert({ id: serverId, displayName: "Search MCP", transport: "streamable_http",
        endpoint: "https://mcp.example.test/rpc", enabled: true, credentialBindings: [] });
      const catalog = store.getSetting("service", "orchestrator", "mcp_catalog");
      const oldBridge = grant(1);
      const save = vi.spyOn(store, "setSetting").mockImplementationOnce(() => { throw new Error("MCP catalog write failed"); });
      try {
        await expect(router.restart(serverId)).rejects.toThrow("MCP catalog write failed");
        expect(save).toHaveBeenCalledExactlyOnceWith("service", "orchestrator", "mcp_catalog", expect.anything());
      } finally { save.mockRestore(); }

      expect(router.list()).toEqual([original]);
      expect(store.getSetting("service", "orchestrator", "mcp_catalog")).toEqual(catalog);
      expect(factory.inputs).toHaveLength(1);
      expect(factory.closed).toEqual([]);
      const newBridge = grant(2);
      for (const [generation, bridge] of [[1, oldBridge], [2, newBridge]] as const) {
        await expect(echo(generation, bridge.mcpBridge.token)).resolves.toMatchObject({
          content: [{ type: "text", text: `${original.runtimeGeneration}:available` }]
        });
      }
      await expect(router.restart(serverId)).resolves.toMatchObject({ state: "connected",
        runtimeGeneration: original.runtimeGeneration + 1, version: original.version + 1n });
    } finally {
      await router.dispose();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("pins bridge grants to MCP runtime generations across updates", async () => {
    const { store, router, factory } = await fixture();
    const first = await router.upsert({
      id: "search",
      displayName: "Search MCP",
      transport: "streamable_http",
      endpoint: "https://mcp.example.test/rpc",
      enabled: true,
      credentialBindings: []
    });
    const oldBridge = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp" });
    const second = await router.upsert({
      id: "search",
      displayName: "Search MCP v2",
      transport: "streamable_http",
      endpoint: "https://mcp.example.test/v2/rpc",
      enabled: true,
      credentialBindings: []
    }, first.version);
    const newBridge = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", expectedPiGeneration: 7 });

    const oldResult = await router.executeBridgeCall({
      ...bridgeScope(99),
      authorization: `Bearer ${oldBridge.mcpBridge.token}`,
      generation: 99,
      serverId: "search",
      toolName: "echo",
      arguments: { value: "old" }
    });
    const newResult = await router.executeBridgeCall({
      ...bridgeScope(7),
      authorization: `Bearer ${newBridge.mcpBridge.token}`,
      generation: 7,
      serverId: "search",
      toolName: "echo",
      arguments: { value: "new" }
    });

    expect(JSON.stringify(oldResult.content)).toContain(`${first.runtimeGeneration}:old`);
    expect(JSON.stringify(newResult.content)).toContain(`${second.runtimeGeneration}:new`);
    await expect(router.executeBridgeCall({
      ...bridgeScope(8),
      authorization: `Bearer ${newBridge.mcpBridge.token}`,
      generation: 8,
      serverId: "search",
      toolName: "echo"
    })).rejects.toThrow(/generation/u);
    await expect(router.delete("search")).resolves.toBe(true);
    const retainedAfterDelete = await router.executeBridgeCall({
      ...bridgeScope(99),
      authorization: `Bearer ${oldBridge.mcpBridge.token}`,
      generation: 99,
      serverId: "search",
      toolName: "echo",
      arguments: { value: "retained" }
    });
    expect(JSON.stringify(retainedAfterDelete.content)).toContain(`${first.runtimeGeneration}:retained`);
    oldBridge.revoke();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(factory.closed).toContain(first.runtimeGeneration);
    await router.dispose();
    store.close();
  });

  it("delivers authorized memory inline but never stages a large private index or issues an output link", async () => {
    const { store, router, artifacts } = await fixture();
    const memory = new MakerMemoryController({ store });
    onTestFinished(() => memory.dispose());
    const provider = new MakerMemoryBridgeProvider(memory);
    router.registerBridgeToolProvider(provider);
    let active = true;
    router.setNativeToolAdmission(async () => ({
      assertCurrent: () => { if (!active) throw new Error("Memory authority revoked."); },
      privateMemoryReader: () => "fixture-reader"
    }));
    const bridge = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp",
      sessionId: "session-1", targetId: "target-1", expectedPiGeneration: 1, publishCompleteOutput: true });
    const call = (toolName: string, args: Record<string, unknown> = {}) => router.executeBridgeCall({
      ...bridgeScope(1), authorization: `Bearer ${bridge.mcpBridge.token}`, generation: 1,
      serverId: MAKER_MEMORY_PROVIDER_ID, toolName, arguments: args
    });
    const ingest = vi.spyOn(artifacts, "ingestBytes");
    const note = memory.write("target-1", { kind: "project", name: "scope", title: "Synthetic title",
      description: "Private index sentinel", body: "Synthetic inline body" });
    const entry = { id: note.id, scope: "project", type: note.kind, title: note.title, description: note.description,
      updated_at: new Date(note.updatedAt).toISOString() };
    for (const [tool, args, value] of [
      ["memory_list", {}, { entries: [entry] }],
      ["memory_read", { entry_id: note.id }, { entry: { ...entry, body: note.body } }]
    ] as const) {
      const content = [{ type: "text", text: JSON.stringify(value) }];
      const byteLength = Buffer.byteLength(JSON.stringify({ content, structuredContent: value, isError: false }));
      await expect(call(tool, args)).resolves.toEqual({ content, isError: false,
        details: { mcpStructuredContent: value, jokoMcpBridge: { format: 1, truncated: false, byteLength } } });
    }

    // Both text and structured metadata count against the inline byte budget.
    store.transaction(tx => {
      for (let i = 0; i < 460; i++) tx.putMakerMemoryEntry({ targetId: "target-1", kind: "project",
        slug: "row-" + i, title: "Synthetic row " + i, description: "示例".repeat(99), body: "Fixture" });
    });
    const dispatch = vi.spyOn(provider, "callTool");
    await expect(call("memory_list")).resolves.toEqual({ content: [], isError: true, errorCode: "resource_exhausted",
      error: "Private memory result exceeds the response size limit." });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(Buffer.byteLength(JSON.stringify(await dispatch.mock.results[0]!.value))).toBeGreaterThan(512 * 1024);
    active = false;
    await expect(call("memory_list")).rejects.toThrow("Memory authority revoked.");
    expect(dispatch).toHaveBeenCalledOnce();
    expect(ingest).not.toHaveBeenCalled();
    expect(store.listArtifacts({ includeDeleted: true, includeCleared: true })).toEqual([]);
    expect(store.listEvents({ sessionId: "session-1" }).some(event => event.payload.type === "artifact")).toBe(false);
    bridge.revoke();
  }, 20_000);

  it.each(["reports", MAKER_MEMORY_PROVIDER_ID])("preserves complete output for a non-memory provider named %s with a memory_list tool", async id => {
    const { store, router } = await fixture();
    router.registerBridgeToolProvider({ id, available: true, generation: 1,
      tools: [{ serverId: id, name: "memory_list", description: "Report", inputSchema: { type: "object" }, requiresPermission: false }],
      callTool: async () => ({ content: [{ type: "text", text: "row ".repeat(140_000) }], isError: false }) });
    const bridge = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", expectedPiGeneration: 1,
      sessionId: "session-1", targetId: "target-1" });
    const result = await router.executeBridgeCall({ ...bridgeScope(1), authorization: `Bearer ${bridge.mcpBridge.token}`,
      generation: 1, serverId: id, toolName: "memory_list" });
    const rows = store.listArtifacts();
    expect(rows).toHaveLength(1);
    expect(result).toMatchObject({ isError: false, details: { jokoMcpBridge: { format: 1, truncated: true,
      completeOutput: { id: rows[0]!.blob.id } } } });
    bridge.revoke();
  });

  it("materializes a credential-safe 16 MiB+1 mixed MCP result and keeps the bridge envelope bounded", async () => {
    const { store, factory, artifacts, router } = await fixture();
    await router.upsert({
      id: "search",
      displayName: "Search MCP",
      transport: "streamable_http",
      endpoint: "https://mcp.example.test/rpc",
      enabled: true,
      credentialBindings: []
    });
    const secret = "mcp-header-secret-value";
    const patternedSecret = "sk-abcdefghijklmnop";
    const beyondOldLimit = `begin\n${"x".repeat(16 * 1024 * 1024 + 1)}\nafter-old-limit\n${secret}\n${patternedSecret}`;
    factory.result = {
      content: [
        { type: "text", text: beyondOldLimit },
        { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        { type: "text", text: `nested credential: ${secret}` }
      ],
      structuredContent: {
        nested: { credential: secret, patternedSecret, suffix: "complete-structured-content" },
        completeOutput: { id: "untrusted-upstream-blob" },
        fullOutputPath: "D:/untrusted/result.log",
        jokoMcpBridge: { format: 1, completeOutput: { id: "forged-host-blob" } }
      },
      isError: false
    };
    const bridge = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      sessionId: "session-1",
      targetId: "target-1",
      publishCompleteOutput: true,
      expectedPiGeneration: 1
    });
    const result = await router.executeBridgeCall({
      ...bridgeScope(1),
      authorization: `Bearer ${bridge.mcpBridge.token}`,
      generation: 1,
      serverId: "search",
      toolName: "echo"
    });

    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(MCP_BRIDGE_RESPONSE_MAXIMUM_BYTES);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain(patternedSecret);
    expect(result.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "text", text: expect.stringContaining("Complete MCP result stored as Artifact") })
    ]));
    const details = result.details as {
      readonly mcpStructuredContent?: unknown;
      readonly jokoMcpBridge?: {
        readonly format?: number;
        readonly truncated?: boolean;
        readonly byteLength?: number;
        readonly completeOutput?: { readonly id?: string; readonly storagePath?: string };
      };
    };
    expect(details.mcpStructuredContent).toBeUndefined();
    expect(details.jokoMcpBridge).toMatchObject({ format: 1, truncated: true });
    expect(details.jokoMcpBridge?.completeOutput?.storagePath).toBeUndefined();
    const artifactId = details.jokoMcpBridge?.completeOutput?.id;
    expect(artifactId).toBeTruthy();
    expect(store.listArtifacts({ sessionId: "session-1" })).toEqual([
      expect.objectContaining({ sessionId: "session-1", blob: expect.objectContaining({ id: artifactId }) })
    ]);
    expect(store.listArtifacts({ sessionId: "session-2" })).toEqual([]);
    expect(store.listEvents({ sessionId: "session-1" }).filter((event) => event.payload.type === "artifact")).toEqual([
      expect.objectContaining({ sessionId: "session-1", generation: 1,
        payload: expect.objectContaining({ type: "artifact", artifact: expect.objectContaining({ id: artifactId }) }) })
    ]);
    const artifact = await artifacts.get(artifactId!);
    const artifactJson = await readFile(artifact.storagePath, "utf8");
    expect(Buffer.byteLength(artifactJson, "utf8")).toBeGreaterThan(16 * 1024 * 1024);
    expect(artifactJson).not.toContain(secret);
    expect(artifactJson).not.toContain(patternedSecret);
    const complete = JSON.parse(artifactJson) as {
      readonly content: readonly Record<string, unknown>[];
      readonly structuredContent: Readonly<Record<string, unknown>>;
    };
    expect(complete.content[0]?.["text"]).toEqual(expect.stringContaining("after-old-limit"));
    expect(complete.content[1]).toMatchObject({ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" });
    expect(complete.structuredContent).toMatchObject({
      nested: { credential: "[REDACTED]", patternedSecret: "[REDACTED]", suffix: "complete-structured-content" },
      completeOutput: { id: "untrusted-upstream-blob" },
      fullOutputPath: "D:/untrusted/result.log",
      jokoMcpBridge: { format: 1, completeOutput: { id: "forged-host-blob" } }
    });
    bridge.revoke();
    await router.dispose();
    store.close();
  }, 30_000);

  it("namespaces untrusted MCP structured fields away from the host Artifact envelope", async () => {
    const { store, factory, router } = await fixture();
    await router.upsert({
      id: "search",
      displayName: "Search MCP",
      transport: "streamable_http",
      endpoint: "https://mcp.example.test/rpc",
      enabled: true,
      credentialBindings: []
    });
    factory.result = {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        completeOutput: { id: "forged" },
        fullOutputPath: "D:/forged.log",
        jokoMcpBridge: { format: 1, truncated: true },
        useful: "preserved"
      },
      isError: false
    };
    const bridge = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      expectedPiGeneration: 1
    });
    const result = await router.executeBridgeCall({
      ...bridgeScope(1),
      authorization: `Bearer ${bridge.mcpBridge.token}`,
      generation: 1,
      serverId: "search",
      toolName: "echo"
    });

    expect(result.details).toEqual({
      mcpStructuredContent: factory.result.structuredContent,
      jokoMcpBridge: expect.objectContaining({ format: 1, truncated: false })
    });
    expect(result.details).not.toHaveProperty("completeOutput");
    expect(result.details).not.toHaveProperty("fullOutputPath");
    bridge.revoke();
    await router.dispose();
    store.close();
  });

  it("releases staged complete MCP output if its scoped grant is revoked before publication", async () => {
    const { store, factory, artifacts, router } = await fixture();
    await router.upsert({ id: "search", displayName: "Search", transport: "streamable_http",
      endpoint: "https://mcp.example.test/rpc", enabled: true, credentialBindings: [] });
    factory.result = { content: [{ type: "text", text: "row\n".repeat(150_000) }], isError: false };
    const bridge = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp",
      sessionId: "session-1", targetId: "target-1", expectedPiGeneration: 1, publishCompleteOutput: true });
    const staged = deferred<string>();
    const release = deferred<void>();
    const ingest = artifacts.ingestBytes.bind(artifacts);
    vi.spyOn(artifacts, "ingestBytes").mockImplementation(async (...args) => {
      const artifact = await ingest(...args);
      staged.resolve(artifact.id);
      await release.promise;
      return artifact;
    });
    const call = router.executeBridgeCall({ ...bridgeScope(1), authorization: `Bearer ${bridge.mcpBridge.token}`,
      generation: 1, serverId: "search", toolName: "echo" });
    try {
      const id = await Promise.race([staged.promise, call.then(() => { throw new Error("The result was not staged."); })]);
      bridge.revoke();
      release.resolve();
      await expect(call).resolves.toMatchObject({ isError: true, content: [] });
      expect(store.findArtifact(id)).toMatchObject({ metadata: { expiresAt: 0 } });
      expect(store.listArtifacts({ sessionId: "session-1" })).toEqual([]);
      expect(store.listEvents({ sessionId: "session-1" }).some((event) => event.payload.type === "artifact")).toBe(false);
    } finally {
      release.resolve();
      await call.catch(() => undefined);
      await router.dispose();
      store.close();
    }
  });

  it("returns a typed resource_exhausted failure only above the configured Artifact capacity", async () => {
    const capacity = 1024 * 1024;
    const { store, factory, artifacts, router } = await fixture({ maximumBlobBytes: capacity });
    const descriptor = await router.upsert({
      id: "search",
      displayName: "Search MCP",
      transport: "streamable_http",
      endpoint: "https://mcp.example.test/rpc",
      enabled: true,
      credentialBindings: []
    });
    const emptyResult: McpCallResult = { content: [{ type: "text", text: "" }], isError: false };
    const textBytesAtCapacity = capacity - Buffer.byteLength(JSON.stringify(emptyResult), "utf8");
    factory.result = {
      content: [{ type: "text", text: "x".repeat(textBytesAtCapacity) }],
      isError: false
    };
    expect(Buffer.byteLength(JSON.stringify(factory.result), "utf8")).toBe(capacity);
    await expect(router.callTool({
      serverId: "search",
      toolName: "echo",
      expectedGeneration: descriptor.runtimeGeneration
    })).resolves.toMatchObject({ isError: false });
    const bridge = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      expectedPiGeneration: 1
    });
    const exact = await router.executeBridgeCall({
      ...bridgeScope(1),
      authorization: `Bearer ${bridge.mcpBridge.token}`,
      generation: 1,
      serverId: "search",
      toolName: "echo"
    });
    const exactArtifactId = ((exact.details?.["jokoMcpBridge"] as {
      readonly completeOutput?: { readonly id?: string };
    } | undefined)?.completeOutput?.id);
    expect(exactArtifactId).toBeTruthy();
    await expect(artifacts.get(exactArtifactId!)).resolves.toMatchObject({ byteLength: capacity });

    factory.result = {
      content: [{ type: "text", text: "x".repeat(textBytesAtCapacity + 1) }],
      isError: false
    };
    expect(Buffer.byteLength(JSON.stringify(factory.result), "utf8")).toBe(capacity + 1);
    await expect(router.callTool({
      serverId: "search",
      toolName: "echo",
      expectedGeneration: descriptor.runtimeGeneration
    })).rejects.toMatchObject({ code: "resource_exhausted" });
    await expect(router.executeBridgeCall({
      ...bridgeScope(1),
      authorization: `Bearer ${bridge.mcpBridge.token}`,
      generation: 1,
      serverId: "search",
      toolName: "echo"
    })).resolves.toMatchObject({
      content: [],
      isError: true,
      errorCode: "resource_exhausted",
      error: expect.stringContaining("Artifact capacity")
    });
    expect(store.listArtifacts({ limit: 10 })).toHaveLength(1);
    bridge.revoke();
    await router.dispose();
    store.close();
  });

  it("renews the same immutable bridge grant without rotating its token or runtime snapshot", async () => {
    let now = 10_000;
    const { store, router } = await fixture({ now: () => now, bridgeGrantTtlMs: 1_000 });
    await router.upsert({
      id: "search",
      displayName: "Search MCP",
      transport: "streamable_http",
      endpoint: "https://mcp.example.test/rpc",
      enabled: true,
      credentialBindings: []
    });
    const bridge = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp" });
    const token = bridge.mcpBridge.token;
    now = 10_900;
    expect(bridge.renew()).toBe(11_900);
    expect(bridge.mcpBridge.token).toBe(token);
    now = 11_100;
    await expect(router.executeBridgeCall({
      ...bridgeScope(1),
      authorization: `Bearer ${token}`,
      generation: 1,
      serverId: "search",
      toolName: "echo"
    })).resolves.toMatchObject({ isError: false });
    bridge.revoke();
    const expired = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp" });
    now = expired.expiresAt + 1;
    expect(() => expired.assertCurrent()).toThrow(/revoked or expired/iu);
    expect(() => expired.renew()).toThrow(/revoked or expired/iu);
    await router.dispose();
    store.close();
  });

  it("fails closed on unsafe endpoints and invalid bridge credentials", async () => {
    const { store, router } = await fixture();
    await expect(router.upsert({
      id: "unsafe",
      displayName: "Unsafe",
      transport: "streamable_http",
      endpoint: "http://example.com/rpc?token=secret",
      enabled: true,
      credentialBindings: []
    })).rejects.toThrow(/HTTPS|query|unsafe/u);
    const snapshot = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp" });
    await expect(router.executeBridgeCall({
      ...bridgeScope(1),
      authorization: "Bearer invalid-invalid-invalid-invalid-invalid-invalid",
      generation: 1,
      serverId: "missing",
      toolName: "missing"
    })).rejects.toThrow(/credential/u);
    snapshot.revoke();
    await router.dispose();
    store.close();
  });

  it("pins service-owned bridge tools to their provider generation without persisting them as MCP", async () => {
    const { store, router } = await fixture();
    let generation = 3;
    let available = true;
    const calls: string[] = [];
    const provider: BridgeToolProvider = {
      id: "joko_browser",
      get generation() { return generation; },
      get available() { return available; },
      tools: [{
        serverId: "joko_browser",
        name: "list_tools",
        description: "Discover nested tools",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        requiresPermission: true
      }, {
        serverId: "joko_browser",
        name: "call_tool",
        description: "Call a nested tool",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        requiresPermission: true
      }],
      async callTool(name) {
        calls.push(`${generation}:${name}`);
        return { content: [{ type: "text", text: String(generation) }], isError: false };
      }
    };
    const unregister = router.registerBridgeToolProvider(provider);
    const oldBridge = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp" });

    expect(oldBridge.mcpBridge.tools.filter((tool) => tool.serverId === "joko_browser").map((tool) => tool.name))
      .toEqual(["call_tool", "list_tools"]);
    expect(oldBridge.mcpBridge.tools.filter((tool) => tool.serverId === "joko_browser")
      .map((tool) => [tool.name, tool.requiresPermission])).toEqual([
        ["call_tool", true],
        ["list_tools", true]
      ]);
    expect(router.list()).toEqual([]);
    expect(stringify(store.listSettings())).not.toContain("joko_browser");
    expect(await router.executeBridgeCall({
      ...bridgeScope(1),
      authorization: `Bearer ${oldBridge.mcpBridge.token}`,
      generation: 1,
      serverId: "joko_browser",
      toolName: "list_tools"
    })).toMatchObject({ isError: false, content: [{ text: "3" }] });
    await expect(router.executeBridgeCall({
      ...bridgeScope(1),
      authorization: `Bearer ${oldBridge.mcpBridge.token}`,
      generation: 1,
      serverId: "joko_browser",
      toolName: "list_pages"
    })).rejects.toThrow(/snapshot/u);

    generation = 4;
    expect(await router.executeBridgeCall({
      ...bridgeScope(1),
      authorization: `Bearer ${oldBridge.mcpBridge.token}`,
      generation: 1,
      serverId: "joko_browser",
      toolName: "list_tools"
    })).toMatchObject({ isError: true });
    const newBridge = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp" });
    expect(await router.executeBridgeCall({
      ...bridgeScope(2),
      authorization: `Bearer ${newBridge.mcpBridge.token}`,
      generation: 2,
      serverId: "joko_browser",
      toolName: "list_tools"
    })).toMatchObject({ isError: false, content: [{ text: "4" }] });
    available = false;
    expect(router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp" }).mcpBridge.tools).toEqual([]);
    expect(calls).toEqual(["3:list_tools", "4:list_tools"]);
    unregister();
    await expect(router.executeBridgeCall({
      ...bridgeScope(2),
      authorization: `Bearer ${newBridge.mcpBridge.token}`,
      generation: 2,
      serverId: "joko_browser",
      toolName: "list_tools"
    })).rejects.toThrow(/credential/u);
    await router.dispose();
    store.close();
  });

  it("rechecks the exact Session's discovered provider tool before and after each call", async () => {
    const { store, router } = await fixture();
    const scope = bridgeScope(1);
    const descriptor = { serverId: "local_reports", name: "update_report", description: "Update the calling Worker's report",
      inputSchema: { type: "object" }, requiresPermission: true };
    let active = true, calls = 0;
    router.registerBridgeToolProvider({ id: descriptor.serverId, generation: 1, available: true, tools: [],
      toolsForSession: id => active && id === scope.sessionId ? [descriptor] : [],
      async callTool() {
        if (++calls === 2) active = false;
        return { isError: false, content: [{ type: "text", text: "updated" }] };
      }
    });
    const snapshot = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", sessionId: scope.sessionId, targetId: scope.targetId });
    expect(snapshot.mcpBridge.tools.map(tool => tool.name)).toContain(descriptor.name);
    const call = () => router.executeBridgeCall({ ...scope, requestId: randomUUID(), authorization: "Bearer " + snapshot.mcpBridge.token,
      generation: 1, serverId: descriptor.serverId, toolName: descriptor.name });
    try {
      expect(await call()).toMatchObject({ isError: false, content: [{ text: "updated" }] });
      expect(await call()).toMatchObject({ isError: true });
      expect(await call()).toMatchObject({ isError: true });
      expect(calls).toBe(2);
    } finally { await router.dispose(); store.close(); }
  });

  it("retains the discovered output schema in the frozen runtime grant without inventing one", async () => {
    const { store, factory, router } = await fixture();
    const outputSchema = {
      type: "object",
      properties: { tracks: { type: "array", items: { type: "object" } } },
      required: ["tracks"],
      additionalProperties: false
    } as const;
    factory.toolOutputSchema = outputSchema;
    await router.upsert({
      id: "structured",
      displayName: "Structured MCP",
      transport: "streamable_http",
      endpoint: "https://mcp.example.test/rpc",
      enabled: true,
      credentialBindings: []
    });

    const declared = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp" });
    expect(declared.mcpBridge.tools.find((tool) => tool.serverId === "structured")?.outputSchema)
      .toEqual(outputSchema);
    declared.revoke();

    factory.toolOutputSchema = undefined;
    const withoutSchema = await router.upsert({
      id: "plain",
      displayName: "Plain MCP",
      transport: "streamable_http",
      endpoint: "https://plain.example.test/rpc",
      enabled: true,
      credentialBindings: []
    });
    const plain = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp" });
    expect(withoutSchema.tools[0]?.outputSchema).toBeUndefined();
    expect(plain.mcpBridge.tools.find((tool) => tool.serverId === "plain"))
      .not.toHaveProperty("outputSchema");
    plain.revoke();
    await router.dispose();
    store.close();
  });

  it("rejects non-object output schemas before they enter a runtime grant", async () => {
    const { store, factory, router } = await fixture();
    factory.toolOutputSchema = { type: "array", items: { type: "string" } };
    const descriptor = await router.upsert({
      id: "invalid-output",
      displayName: "Invalid output MCP",
      transport: "streamable_http",
      endpoint: "https://invalid-output.example.test/rpc",
      enabled: true,
      credentialBindings: []
    });
    expect(descriptor).toMatchObject({ state: "error", tools: [] });
    expect(router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp" })
      .mcpBridge.tools.some((tool) => tool.serverId === "invalid-output")).toBe(false);

    expect(() => router.registerBridgeToolProvider({
      id: "invalid-provider-output",
      generation: 1,
      available: true,
      tools: [{
        serverId: "invalid-provider-output",
        name: "invalid",
        description: "Invalid output",
        inputSchema: { type: "object" },
        outputSchema: { type: "array" },
        requiresPermission: false
      }],
      callTool: async () => ({ content: [], isError: false })
    })).toThrow(/output schema/u);
    expect(() => router.registerBridgeToolProvider({
      id: "invalid-provider-audio-network",
      generation: 1,
      available: true,
      tools: [{
        serverId: "invalid-provider-audio-network",
        name: "invalid",
        description: "URL mapping without permission",
        inputSchema: { type: "object" },
        audioResultMapping: {
          version: 1,
          tracks: [{
            trackPath: ["track"],
            audio: {
              path: ["url"], encoding: "url", mimeType: "audio/wav",
              allowedUrlHosts: ["media.example.test"]
            },
            kind: "generic"
          }]
        },
        requiresPermission: false
      }],
      callTool: async () => ({ content: [], isError: false })
    })).toThrow(/requires permission/u);
    await router.dispose();
    store.close();
  });

  it("suppresses a service-owned bridge result when its provider generation changes in flight", async () => {
    const { store, router } = await fixture();
    const started = deferred<void>();
    const finish = deferred<void>();
    let generation = 3;
    router.registerBridgeToolProvider({
      id: "joko_generation_fence",
      get generation() { return generation; },
      available: true,
      tools: [{
        serverId: "joko_generation_fence",
        name: "wait",
        description: "Wait for a generation change",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        requiresPermission: false
      }],
      async callTool() {
        started.resolve();
        await finish.promise;
        return { content: [{ type: "text", text: "stale result" }], isError: false };
      }
    });
    const bridge = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      sessionId: "session-1",
      targetId: "target-1",
      expectedPiGeneration: 1
    });
    const call = router.executeBridgeCall({
      ...bridgeScope(1),
      authorization: `Bearer ${bridge.mcpBridge.token}`,
      generation: 1,
      serverId: "joko_generation_fence",
      toolName: "wait"
    });
    await started.promise;
    generation = 4;
    finish.resolve();
    expect(await call).toMatchObject({ isError: true, content: [] });
    bridge.revoke();
    await router.dispose();
    store.close();
  });

  it("binds Browser grants and stable request/effect identities to one product scope", async () => {
    const { store, router } = await fixture();
    const contexts: Array<Parameters<BridgeToolProvider["callTool"]>[3]> = [];
    const provider: BridgeToolProvider = {
      id: "joko_browser_authority",
      generation: 3,
      available: true,
      policySubject: "browser",
      includeForTarget: (targetId) => targetId === "target-1",
      tools: [{
        serverId: "joko_browser_authority",
        name: "open",
        description: "Open one owned page",
        inputSchema: { type: "object", properties: {}, additionalProperties: true },
        requiresPermission: true
      }],
      async callTool(_name, _arguments, _signal, context) {
        contexts.push(context);
        return { content: [{ type: "text", text: "ok" }], isError: false };
      }
    };
    router.registerBridgeToolProvider(provider);
    const grant = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      sessionId: "session-1",
      targetId: "target-1",
      expectedPiGeneration: 1
    });
    const call = (arguments_: Readonly<Record<string, unknown>>) => router.executeBridgeCall({
      authorization: `Bearer ${grant.mcpBridge.token}`,
      requestId: "native-call-stable",
      generation: 1,
      sessionId: "session-1",
      targetId: "target-1",
      serverId: provider.id,
      toolName: "open",
      arguments: arguments_
    });

    await call({ value: "credential-canary" });
    await call({ value: "credential-canary" });
    await call({ value: "changed" });
    const recreatedGrant = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      sessionId: "session-1",
      targetId: "target-1",
      expectedPiGeneration: 1
    });
    expect(recreatedGrant.mcpBridge.token).not.toBe(grant.mcpBridge.token);
    await router.executeBridgeCall({
      authorization: `Bearer ${recreatedGrant.mcpBridge.token}`,
      requestId: "native-call-stable",
      generation: 1,
      sessionId: "session-1",
      targetId: "target-1",
      serverId: provider.id,
      toolName: "open",
      arguments: { value: "credential-canary" }
    });

    expect(contexts[0]).toMatchObject({
      sessionId: "session-1",
      targetId: "target-1",
      generation: 1,
      providerGeneration: 3
    });
    expect(contexts[0]?.requestIdentity).toBe(contexts[1]?.requestIdentity);
    expect(contexts[0]?.effectIdentity).toBe(contexts[1]?.effectIdentity);
    expect(contexts[0]?.requestIdentity).toBe(contexts[2]?.requestIdentity);
    expect(contexts[0]?.effectIdentity).not.toBe(contexts[2]?.effectIdentity);
    expect(contexts[0]?.requestIdentity).toBe(contexts[3]?.requestIdentity);
    expect(contexts[0]?.effectIdentity).toBe(contexts[3]?.effectIdentity);
    expect(JSON.stringify(contexts)).not.toContain("credential-canary");
    await expect(router.executeBridgeCall({
      authorization: `Bearer ${grant.mcpBridge.token}`,
      requestId: "native-call-cross-scope",
      generation: 1,
      sessionId: "session-1",
      targetId: "target-remote",
      serverId: provider.id,
      toolName: "open"
    })).rejects.toThrow(/another product scope/u);
    recreatedGrant.revoke();
    grant.revoke();
    await router.dispose();
    store.close();
  });

  it("projects Provider-owned ordinary policy metadata and filters only new grants", async () => {
    const { store, router } = await fixture();
    const provider: BridgeToolProvider = {
      id: "joko_remote_tools",
      generation: 1,
      available: true,
      configurablePolicy: {
        id: "joko-remote-policy",
        displayName: "Remote Host",
        description: "Use configured remote hosts.",
        productDefaultEnabled: true
      },
      tools: [{
        serverId: "joko_remote_tools",
        name: "remote_list",
        description: "List remote hosts",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        requiresPermission: false
      }],
      async callTool() {
        return { content: [{ type: "text", text: "ok" }], isError: false };
      }
    };
    router.registerBridgeToolProvider(provider);

    expect(router.toolPolicyDeclarations()).toEqual([provider.configurablePolicy]);
    const active = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp" });
    const disabled = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      includeToolPolicy: () => false
    });
    expect(active.mcpBridge.tools.some((tool) => tool.serverId === provider.id)).toBe(true);
    expect(disabled.mcpBridge.tools.some((tool) => tool.serverId === provider.id)).toBe(false);

    active.revoke();
    disabled.revoke();
    await router.dispose();
    store.close();
  });

  it("samples target-scoped Browser access only for new grants while a live Session keeps its frozen generation", async () => {
    const { store, router } = await fixture();
    let enabled = true;
    const calls: string[] = [];
    const provider: BridgeToolProvider = {
      id: "joko_browser",
      generation: 3,
      available: true,
      includeForTarget: (targetId) => targetId === "target-1" && enabled,
      tools: [{
        serverId: "joko_browser",
        name: "list_tools",
        description: "Discover nested tools",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        requiresPermission: true
      }, {
        serverId: "joko_browser",
        name: "call_tool",
        description: "Call a nested tool",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        requiresPermission: true
      }],
      async callTool(name) {
        calls.push(name);
        return { content: [{ type: "text", text: "ok" }], isError: false };
      }
    };
    router.registerBridgeToolProvider(provider);
    const active = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      targetId: "target-1",
      expectedPiGeneration: 7
    });
    expect(active.mcpBridge.tools.filter((tool) => tool.serverId === provider.id).map((tool) => tool.name))
      .toEqual(["call_tool", "list_tools"]);
    expect(active.mcpBridge.tools.filter((tool) => tool.serverId === provider.id)
      .map((tool) => [tool.name, tool.requiresPermission])).toEqual([
        ["call_tool", true],
        ["list_tools", true]
      ]);

    enabled = false;
    const next = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      targetId: "target-1",
      expectedPiGeneration: 8
    });
    expect(next.mcpBridge.tools.filter((tool) => tool.serverId === provider.id)).toEqual([]);
    await expect(router.executeBridgeCall({
      ...bridgeScope(7),
      authorization: `Bearer ${active.mcpBridge.token}`,
      generation: 7,
      serverId: provider.id,
      toolName: "list_tools"
    })).resolves.toMatchObject({ isError: false });
    await expect(router.executeBridgeCall({
      ...bridgeScope(8),
      authorization: `Bearer ${next.mcpBridge.token}`,
      generation: 8,
      serverId: provider.id,
      toolName: "list_tools"
    })).rejects.toThrow(/snapshot/u);
    expect(calls).toEqual(["list_tools"]);
    await router.dispose();
    store.close();
  });

  it.each(["model disabled", "credential replaced", "response lost", "provider rejected", "result saved"] as const)(
    "records the original image request once when %s", async scenario => {
    const { root, store, router, credentials, artifacts } = await fixture();
    const { identity, modelId, setKey, credentialSurfaces } = configureImageTestRoute(store, credentials);
    const response = deferred<Response>();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      const result = await response.promise;
      if (scenario === "response lost") throw new Error("The connection was lost after sending the request.");
      return result;
    });
    const ingest = vi.spyOn(artifacts, "ingestBytes");
    try {
      await setKey("original-synthetic-image-key");
      const provider = new ImageGenerationBridgeToolProvider({ store, artifacts, credentialSurfaces, fetch: (input, init, beforeDispatch) => {
        beforeDispatch();
        return fetch(input, init);
      } });
      expect(provider.listModels()).toEqual([{ id: modelId, name: "GPT Image 2", providerId: identity.providerId }]);
      expect(fetch).not.toHaveBeenCalled();
      router.registerBridgeToolProvider(provider);
      const granted = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", targetId: "target-1" });
      const scope = bridgeScope(1);
      const exactOptions = scenario === "result saved" ? { size: "2048×1024", quality: "high" } : {};
      const call = (prompt = "A test image", options: Readonly<Record<string, unknown>> = exactOptions) =>
        router.executeBridgeCall({ ...scope, generation: 1, authorization: `Bearer ${granted.mcpBridge.token}`,
          serverId: provider.id, toolName: "image_generate", arguments: { prompt, ...options } });
      const imageOperations = () => store.listOperations().filter(operation => operation.kind === "mcp_image_generate");
      await expect(call("")).resolves.toMatchObject({ isError: true });
      if (scenario === "result saved") {
        await expect(call(undefined, { size: "2049x1024" })).resolves.toMatchObject({ isError: true });
        await expect(call(undefined, { size: "3840x3840" })).resolves.toMatchObject({ isError: true });
        await expect(call(undefined, { size: "2048x1024", aspect_ratio: "3:2" })).resolves.toMatchObject({ isError: true });
        await expect(call(undefined, { quality: "max" })).resolves.toMatchObject({ isError: true });
      }
      expect(imageOperations()).toHaveLength(0);
      expect(fetch).not.toHaveBeenCalled();
      const generating = call();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      expect(fetch.mock.calls[0]?.[0]).toBe("https://api.openai.com/v1/images/generations");
      expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ model: modelId, prompt: "A test image", n: 1,
        ...(scenario === "result saved" ? { size: "2048x1024", quality: "high" } : { size: "auto" }) });
      const [claim] = imageOperations();
      expect(claim).toMatchObject({ status: "started" });
      expect(JSON.stringify(claim?.body)).not.toContain("A test image");
      expect(JSON.stringify(claim?.body)).not.toContain("synthetic-image-key");
      await expect(call()).resolves.toMatchObject({ isError: true, error: expect.stringContaining(claim!.id) });
      if (scenario === "model disabled") {
        writeBackendModelAccess(store, identity.backendId, create(BackendModelAccessUpdateSchema, { providerId: identity.providerId, modelId, enabled: false }));
        expect(provider.listModels()).toEqual([]);
      } else if (scenario === "credential replaced") {
        await setKey("replacement-synthetic-image-key");
      }
      response.resolve(scenario === "provider rejected" ? Response.json({}, { status: 401 })
        : Response.json({ data: [{ b64_json: AUDIO_ARTWORK_PNG }] }));
      const result = await generating;
      if (scenario === "model disabled" || scenario === "result saved") {
        expect(result).toMatchObject({ isError: false, details: { jokoMcpBridge: { imageOutputs: [{ blob: { mimeType: "image/png" } }] } } });
        const staged = await ingest.mock.results[0]!.value;
        expect(store.getArtifact(staged.id)).toMatchObject({ sessionId: "session-1", metadata: {} });
        expect(store.getArtifact(staged.id).metadata).not.toHaveProperty("expiresAt");
        expect(ingest.mock.calls[0]?.[1]).toMatchObject({ expiresAt: expect.any(Number) });
        expect(store.getOperation(claim!.id)).toMatchObject({ status: "completed", response: store.getArtifact(staged.id).blob });
        expect(store.getOperation(claim!.id).response).not.toHaveProperty("storagePath");
        if (scenario === "result saved") {
          await expect(call()).resolves.toEqual(result);
          await expect(call("Different prompt on the original request ID")).resolves.toMatchObject({ isError: true });
          await expect(call(undefined, { size: "2048x1024", quality: "low" })).resolves.toMatchObject({ isError: true });
          expect(ingest).toHaveBeenCalledOnce();
        } else await expect(call()).resolves.toMatchObject({ isError: true });
      } else if (scenario === "credential replaced") {
        expect(result).toMatchObject({ isError: true, error: expect.stringContaining("original image generation authority changed") });
        expect(ingest).not.toHaveBeenCalled();
      } else {
        expect(result).toMatchObject({ isError: true, error: expect.stringContaining(claim!.id) });
        const rejected = scenario === "provider rejected";
        expect(store.getOperation(claim!.id)).toMatchObject({ status: "failed", error: {
          code: rejected ? "IMAGE_SUBMISSION_REJECTED" : "IMAGE_SUBMISSION_OUTCOME_UNKNOWN", stateMayHaveChanged: !rejected
        } });
        await expect(call()).resolves.toEqual(result);
        expect(ingest).not.toHaveBeenCalled();
      }
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      response.resolve(Response.json({ data: [] }));
      await router.dispose();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    { name: "OpenAI Images", executionApi: "openai-images", reuseGeminiKey: false },
    { name: "Gemini Images", executionApi: "gemini-images", reuseGeminiKey: false },
    { name: "Gemini Images with its chat key", executionApi: "gemini-images", reuseGeminiKey: true }
  ] as const)("edits exact images through $name and retires an undispatched edit when its input connection is revoked", async ({ executionApi, reuseGeminiKey }) => {
    const { root, store, router, credentials, artifacts } = await fixture();
    const providers = reuseGeminiKey ? new ProviderCatalogManager({ store, credentials, nativeBackendId: "pi" }) : undefined;
    providers?.initialize();
    const { identity, modelId, setKey, credentialSurfaces } = configureImageTestRoute(store, credentials, executionApi, providers);
    let proxyEntered = deferred<void>(), releaseProxy = deferred<void>();
    const requests: Request[] = [];
    let holdProxy = false;
    try {
      await setKey(reuseGeminiKey ? "separate-image-key" : "synthetic-image-edit-key");
      if (providers !== undefined) {
        const credentialReferenceId = "managed-chat-key";
        const ticket = credentials.createUploadTicket({ kind: "api_key" });
        credentials.upload(ticket.credentialUploadTicketId, "synthetic-image-edit-key");
        await credentials.commitUpload({ credentialUploadTicketId: ticket.credentialUploadTicketId, credentialReferenceId,
          displayName: "Google AI Studio", kind: "api_key" });
        await providers.upsertConfiguration({ providerId: "my-gemini-account", displayName: "Google AI Studio", kind: "custom_endpoint", enabled: true,
          expectedVersion: 0n, geminiImageBackendId: "pi", runtimes: [{ backendId: "pi", credentialOrigin: new URL(GEMINI_CHAT_ENDPOINT).origin,
            credentialBindings: { GOOGLE_KEY: credentialReferenceId }, provider: { id: "my-gemini-account", baseUrl: GEMINI_CHAT_ENDPOINT,
              api: "openai-completions", apiKeyEnv: "GOOGLE_KEY", models: [{ id: "gemini-3.1-pro-preview" }] } }] });
      }
      const provider = new ImageGenerationBridgeToolProvider({ store, artifacts, credentialSurfaces,
        fetch: async (input, init, beforeDispatch) => {
          if (holdProxy) { proxyEntered.resolve(); await releaseProxy.promise; }
          beforeDispatch();
          requests.push(new Request(input, init));
          return executionApi === "openai-images" ? Response.json({ data: [{ b64_json: AUDIO_ARTWORK_PNG }] })
            : Response.json({ candidates: [{ content: { parts: [{ text: "Edited image" },
              { inlineData: { mimeType: "image/png", data: AUDIO_ARTWORK_PNG } }] } }] });
        }
      });
      router.registerBridgeToolProvider(provider);
      if (reuseGeminiKey) expect(provider.listModels()).toEqual([expect.objectContaining({ providerId: "my-gemini-account", id: modelId })]);
      const scope = bridgeScope(1);
      const captureImageGrant = () => router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp",
        targetId: scope.targetId, sessionId: scope.sessionId, expectedPiGeneration: 1 });
      let granted = captureImageGrant();
      expect(granted.mcpBridge.tools).toEqual(expect.arrayContaining([expect.objectContaining({ runtimeName: "image_edit", requiresNativeRoot: true })]));
      expect(provider.toolsForSession("session-remote").map(tool => tool.name)).toEqual(["image_generate"]);

      const originalBytes = Buffer.from(AUDIO_ARTWORK_PNG, "base64");
      const secondBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
      const source = store.getArtifact((await artifacts.ingestBytes(originalBytes, { fileName: "attached.png", mimeType: "image/png" })).id).blob;
      const prior = store.getArtifact((await artifacts.ingestBytes(secondBytes, { fileName: "prior.png", mimeType: "image/png", expiresAt: Date.now() + 60_000 })).id).blob;
      const foreign = store.getArtifact((await artifacts.ingestBytes(secondBytes, { fileName: "other-task.png", mimeType: "image/png", expiresAt: Date.now() + 60_000 })).id).blob;
      store.transaction(transaction => {
        transaction.adoptSessionArtifact({ blob: prior, sessionId: scope.sessionId });
        transaction.adoptSessionArtifact({ blob: foreign, sessionId: "session-2" });
      });
      const connection = store.createConnection({ id: "image-edit-owner", name: "Edit fixture", authKeyDigest: "image-edit-digest" });
      const queueItemId = "image-edit-input";
      const prompt = { text: "Edit my attached image", images: [{ blob: source }], files: [], mentions: [], disposition: "prompt" } as const;
      store.runOperation({ id: "image-edit-send-input", connectionId: connection.id, kind: "sendInput", body: prompt }, transaction => {
        transaction.createRun({ id: "image-edit-run", sessionId: scope.sessionId, source: "user", state: "queued", createdAt: 1 });
        transaction.createAttempt({ id: "image-edit-attempt", runId: "image-edit-run", ordinal: 1, generation: 1, startedAt: 1 });
        transaction.enqueueQueueItem({ id: queueItemId, sessionId: scope.sessionId, runId: "image-edit-run", attemptId: "image-edit-attempt",
          operationId: "image-edit-send-input", body: prompt, disposition: "prompt" });
        return {};
      });
      expect(store.claimNextQueueItem({ sessionId: scope.sessionId, backendInstanceGeneration: 0 })?.id).toBe(queueItemId);

      const edit = (image: readonly string[], requestId = randomUUID()) => {
        const arguments_ = { image, prompt: "Replace the background", ...(executionApi === "openai-images"
          ? { quality: "high" } : { aspect_ratio: "1:8", resolution: "512" }) };
        const call = { ...scope, requestId, serverId: provider.id, toolName: "image_edit" };
        const nativeRootProof = granted.mcpBridge.captureRootCall!({ ...call, arguments: arguments_, assertCurrent: () => {},
          queueInput: { queueItemId, assertCurrent: () => {} } });
        return router.executeBridgeCall({ ...call, authorization: `Bearer ${granted.mcpBridge.token}`, generation: 1, arguments: arguments_, nativeRootProof });
      };
      const imageOperations = () => store.listOperations().filter(operation => operation.kind === "mcp_image_edit");
      await expect(router.executeBridgeCall({ ...scope, authorization: `Bearer ${granted.mcpBridge.token}`, generation: 1,
        serverId: provider.id, toolName: "image_edit", arguments: { image: ["input:1"], prompt: "Replace the background" } }))
        .rejects.toThrow(/native root/u);
      await expect(edit([])).resolves.toMatchObject({ isError: true });
      await expect(edit([foreign.id])).resolves.toMatchObject({ isError: true });
      await expect(edit(["input:1", source.id])).resolves.toMatchObject({ isError: true });
      expect(imageOperations()).toHaveLength(0);
      expect(requests).toHaveLength(0);

      const result = await edit(["input:1", prior.id], scope.requestId);
      expect(result).toMatchObject({ isError: false, details: { mcpStructuredContent: { edited: true },
        jokoMcpBridge: { imageOutputs: [{ blob: { mimeType: "image/png" } }] } } });
      expect(requests).toHaveLength(1);
      const request = requests[0]!;
      if (executionApi === "openai-images") {
        expect(request.url).toBe("https://api.openai.com/v1/images/edits");
        expect(request.headers.get("authorization")).toBe("Bearer synthetic-image-edit-key");
        expect(request.headers.has("x-goog-api-key")).toBe(false);
        const multipart = await request.formData();
        expect(multipart.get("model")).toBe(modelId);
        expect(multipart.get("prompt")).toBe("Replace the background");
        expect(multipart.get("quality")).toBe("high");
        const images = multipart.getAll("image[]");
        expect(images).toMatchObject([{ name: "reference-1.png", type: "image/png" }, { name: "reference-2.png", type: "image/png" }]);
        expect(await Promise.all(images.map(async image => Buffer.from(await (image as Blob).arrayBuffer())))).toEqual([originalBytes, secondBytes]);
      } else {
        expect(request.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent");
        expect(request.headers.get("x-goog-api-key")).toBe("synthetic-image-edit-key");
        expect(request.headers.has("authorization")).toBe(false);
        expect(await request.json()).toEqual({
          contents: [{ parts: [{ text: "Replace the background" },
            { inlineData: { mimeType: "image/png", data: originalBytes.toString("base64") } },
            { inlineData: { mimeType: "image/png", data: secondBytes.toString("base64") } }] }],
          generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "1:8", imageSize: "512" } }
        });
      }
      const [operation] = imageOperations();
      expect(operation).toMatchObject({ status: "completed", body: { referenceImages: [
        { id: source.id, sha256: source.sha256 }, { id: prior.id, sha256: prior.sha256 }
      ] } });
      const output = operation?.response as { id: string };
      expect(store.getArtifact(output.id)).toMatchObject({ sessionId: scope.sessionId });
      await expect(edit(["input:1", prior.id], scope.requestId)).resolves.toEqual(result);
      await expect(edit([prior.id], scope.requestId)).resolves.toMatchObject({ isError: true });
      expect(requests).toHaveLength(1);

      holdProxy = true;
      const disabled = edit(["input:1"]);
      expect(await Promise.race([proxyEntered.promise.then(() => "entered"), disabled.then(() => "settled")])).toBe("entered");
      const access = { providerId: identity.providerId, modelId };
      writeBackendModelAccess(store, identity.backendId, create(BackendModelAccessUpdateSchema, { ...access, enabled: false }));
      expect(credentialSurfaces.listConfigured({ capability: "image_generation", executionApi })).toEqual([]);
      releaseProxy.resolve();
      await expect(disabled).resolves.toMatchObject({ isError: true });
      expect(requests).toHaveLength(1);
      writeBackendModelAccess(store, identity.backendId, create(BackendModelAccessUpdateSchema, { ...access, enabled: true }));
      granted = captureImageGrant();
      proxyEntered = deferred<void>(); releaseProxy = deferred<void>();
      const denied = edit(["input:1"]);
      expect(await Promise.race([proxyEntered.promise.then(() => "entered"), denied.then(() => "settled")])).toBe("entered");
      store.revokeConnection(connection.id);
      releaseProxy.resolve();
      await expect(denied).resolves.toMatchObject({ isError: true });
      expect(requests).toHaveLength(1);
      expect(imageOperations()).toHaveLength(1);
    } finally {
      releaseProxy.resolve();
      await router.dispose();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("generates a Gemini image on its separate credential surface and rejects a blocked response without replay", async () => {
    const { root, store, router, credentials, artifacts } = await fixture();
    const { identity, modelId, setKey, credentialSurfaces } = configureImageTestRoute(store, credentials, "gemini-images");
    const requests: Request[] = [];
    let blocked = false;
    try {
      await setKey("synthetic-gemini-generation-key");
      const provider = new ImageGenerationBridgeToolProvider({ store, artifacts, credentialSurfaces,
        fetch: async (input, init, beforeDispatch) => {
          beforeDispatch();
          requests.push(new Request(input, init));
          return Response.json(blocked ? { promptFeedback: { blockReason: "SAFETY" } }
            : { candidates: [{ content: { parts: [{ thought: true, inlineData: { mimeType: "image/png", data: "private-thought-image" } },
              { inlineData: { mimeType: "image/png", data: AUDIO_ARTWORK_PNG } }] } }] });
        }
      });
      router.registerBridgeToolProvider(provider);
      const granted = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", targetId: "target-1" });
      const scope = bridgeScope(1);
      const arguments_ = { prompt: "A test image", aspect_ratio: "16:9", resolution: "2k" };
      const call = (requestId: string, argumentsOverride = arguments_) => router.executeBridgeCall({ ...scope, requestId,
        generation: 1, authorization: `Bearer ${granted.mcpBridge.token}`, serverId: provider.id,
        toolName: "image_generate", arguments: argumentsOverride });
      expect(provider.listModels()).toEqual([{ id: modelId, name: "Gemini 3.1 Flash Image", providerId: identity.providerId }]);
      await expect(call("invalid-resolution", { ...arguments_, resolution: "8K" })).resolves.toMatchObject({ isError: true });
      expect(requests).toHaveLength(0);
      const generated = await call("gemini-generation");
      expect(generated).toMatchObject({ isError: false, details: { jokoMcpBridge: { imageOutputs: [{ blob: { mimeType: "image/png" } }] } } });
      expect(requests[0]?.headers.get("x-goog-api-key")).toBe("synthetic-gemini-generation-key");
      expect(await requests[0]!.json()).toEqual({
        contents: [{ parts: [{ text: "A test image" }] }],
        generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "16:9", imageSize: "2K" } }
      });
      await expect(call("gemini-generation")).resolves.toEqual(generated);
      expect(requests).toHaveLength(1);
      blocked = true;
      const rejected = await call("gemini-blocked");
      expect(rejected).toMatchObject({ isError: true, error: expect.stringContaining("rejected request") });
      await expect(call("gemini-blocked")).resolves.toEqual(rejected);
      expect(requests).toHaveLength(2);
      store.transaction(transaction => writeBackendModelAccess(transaction, identity.backendId,
        create(BackendModelAccessUpdateSchema, { providerId: identity.providerId, modelId, enabled: false })));
      expect(provider.listModels()).toEqual([]);
      await expect(call("disabled-gemini")).resolves.toMatchObject({ isError: true });
      expect(requests).toHaveLength(2);
    } finally {
      await router.dispose();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a disabled Android provider callable only through an already-frozen two-tool grant", async () => {
    const { store, router } = await fixture();
    let enabled = true;
    const calls: Array<{ readonly sessionId: string; readonly name: string }> = [];
    const descriptors: readonly AndroidToolDescriptor[] = ANDROID_TOOL_NAMES.map((name, index) => ({
      name,
      description: name,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: {
        readOnlyHint: index < 3,
        destructiveHint: false,
        openWorldHint: false
      }
    }));
    const provider = {
      listTools: () => descriptors,
      callTool: async (sessionId: string, name: string) => {
        calls.push({ sessionId, name });
        return { content: [{ type: "text" as const, text: '{"ok":true}' }] };
      },
      closeSession: () => undefined
    } as unknown as AndroidToolProvider;
    const bridge = new AndroidToolBridgeProvider({
      provider: () => provider,
      enabledForNewSessions: () => enabled
    });
    const unregister = router.registerBridgeToolProvider(bridge);
    const frozen = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      expectedPiGeneration: 1,
      targetId: "target-1"
    });
    expect(frozen.mcpBridge.tools.filter(({ serverId }) => serverId === ANDROID_BRIDGE_PROVIDER_ID)
      .map(({ name }) => name)).toEqual(["call_tool", "list_tools"]);

    enabled = false;
    const next = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      expectedPiGeneration: 2,
      targetId: "target-1"
    });
    expect(next.mcpBridge.tools.some(({ serverId }) => serverId === ANDROID_BRIDGE_PROVIDER_ID)).toBe(false);
    expect(await router.executeBridgeCall({
      ...bridgeScope(1),
      authorization: `Bearer ${frozen.mcpBridge.token}`,
      generation: 1,
      serverId: ANDROID_BRIDGE_PROVIDER_ID,
      toolName: "call_tool",
      arguments: { name: "status", args: {} }
    })).toMatchObject({ isError: false, content: [{ text: '{"ok":true}' }] });
    expect(calls).toEqual([{ sessionId: "session-1", name: "status" }]);

    frozen.revoke();
    next.revoke();
    unregister();
    await router.dispose();
    store.close();
  });
});

interface NativeRecoveryRunFixture {
  readonly root: string;
  readonly runRoot: string;
  readonly stateRoot: string;
  readonly runId: string;
  readonly runnerFence: string;
  readonly runnerPid: number;
  readonly runnerScriptSha256: string;
  readonly processIdentity: string;
  readonly runnerScript: string;
  readonly configPath: string;
  readonly trustedNodeExecutable: string;
}

async function createNativeRecoveryRun(): Promise<NativeRecoveryRunFixture> {
  const root = await mkdtemp(join(tmpdir(), "joko-mcp-restart-"));
  const agentHome = join(root, "agent-home");
  const runRoot = managedSubagentRunRoot(agentHome);
  const runId = randomUUID();
  const runnerFence = randomUUID();
  const runnerPid = process.pid;
  const sessionDirectory = join(runRoot, managedSubagentSessionKey("session-1"));
  const runDirectory = join(sessionDirectory, runId);
  await mkdir(runDirectory, { recursive: true, mode: 0o700 });
  const runnerScript = join(runDirectory, "joko-managed-subagent-runner.cjs");
  const runnerSource = `"use strict";\n// ${runId}\n`;
  const runnerScriptSha256 = createHash("sha256").update(runnerSource).digest("hex");
  const launchToken = randomUUID();
  const common = {
    format: 1,
    runId,
    launchToken,
    productSessionId: "session-1",
    taskId: `task-${runId}`,
    runnerScript,
    runnerScriptSha256
  };
  await Promise.all([
    writeFile(runnerScript, runnerSource, { encoding: "utf8", mode: 0o600 }),
    writeFile(join(runDirectory, "config.json"), `${JSON.stringify({
      ...common,
      runDir: runDirectory,
      productGeneration: 1,
      nativeAuthRequired: true,
      route: { provider: "native-provider" }
    })}\n`, { encoding: "utf8", mode: 0o600 }),
    writeFile(join(runDirectory, "status.json"), `${JSON.stringify({
      ...common,
      state: "running",
      runnerPid,
      runnerInstanceId: runnerFence
    })}\n`, { encoding: "utf8", mode: 0o600 }),
    writeFile(join(runDirectory, "owner.json"), `${JSON.stringify({
      ...common,
      state: "running",
      runnerPid,
      runnerInstanceId: runnerFence
    })}\n`, { encoding: "utf8", mode: 0o600 }),
    writeFile(join(runDirectory, "runner.claim.json"), `${JSON.stringify({
      ...common,
      runnerPid,
      runnerInstanceId: runnerFence
    })}\n`, { encoding: "utf8", mode: 0o600 })
  ]);
  return {
    root,
    runRoot,
    stateRoot: join(agentHome, "subagent-auth-recovery"),
    runId,
    runnerFence,
    runnerPid,
    runnerScriptSha256,
    processIdentity: "d".repeat(64),
    runnerScript,
    configPath: join(runDirectory, "config.json"),
    trustedNodeExecutable: await realpath(process.execPath)
  };
}

function nativeRecoveryFor(
  fixture: NativeRecoveryRunFixture,
  now: () => number,
  processInspectionAvailable = true
): NativeAuthRecoveryPort {
  return new NativeAuthRecoveryStore({
    runRoot: fixture.runRoot,
    stateRoot: fixture.stateRoot,
    now,
    trustedRunnerScriptSha256: fixture.runnerScriptSha256,
    trustedNodeExecutable: fixture.trustedNodeExecutable,
    inspectRunnerProcess: async (pid) => processInspectionAvailable && pid === fixture.runnerPid ? {
      executablePath: fixture.trustedNodeExecutable,
      argv: [fixture.trustedNodeExecutable, fixture.runnerScript, fixture.configPath],
      processIdentity: fixture.processIdentity
    } : undefined
  });
}

async function bindSignedNativeRecoveryRun(
  fixture: NativeRecoveryRunFixture,
  reservationId: string,
  publicKey: string,
  publicKeyDigest: string
): Promise<void> {
  const directory = join(fixture.runRoot, managedSubagentSessionKey("session-1"), fixture.runId);
  for (const name of ["config.json", "status.json", "owner.json", "runner.claim.json"]) {
    const path = join(directory, name);
    const manifest = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    await writeFile(path, `${JSON.stringify({
      ...manifest,
      nativeAuthReservationId: reservationId,
      runnerPublicKeyDigest: publicKeyDigest,
      ...(name === "config.json" ? {
        nativeAuthServiceGeneration: 1,
        runnerPublicKey: publicKey
      } : {})
    })}\n`, { encoding: "utf8", mode: 0o600 });
  }
}

function signedRouterProof(
  scope: {
    readonly generation: number;
    readonly runnerProductGeneration: number;
    readonly sessionId: string;
    readonly targetId: string;
    readonly providerId: string;
    readonly catalogGeneration: number;
    readonly runId: string;
    readonly runnerFence: string;
  },
  runner: {
    readonly reservationId: string;
    readonly privateKey: KeyObject;
    readonly runnerPid: number;
  },
  action: "acquire" | "validate" | "release",
  recoveryProof?: string,
  credential?: unknown
) {
  const nonce = randomBytes(32).toString("base64url");
  const credentialDigest = createHash("sha256").update(
    credential === undefined ? "" : JSON.stringify(credential)
  ).digest("hex");
  const message = JSON.stringify([
    "joko.pi-native-auth.runner-proof.v1",
    action,
    runner.reservationId,
    scope.sessionId,
    scope.targetId,
    scope.generation,
    scope.runnerProductGeneration,
    scope.providerId,
    scope.catalogGeneration,
    scope.runId,
    scope.runnerFence,
    runner.runnerPid,
    recoveryProof ?? "",
    credentialDigest,
    nonce
  ]);
  return {
    format: 1 as const,
    reservationId: runner.reservationId,
    runnerPid: runner.runnerPid,
    nonce,
    signature: sign(null, Buffer.from(message, "utf8"), runner.privateKey).toString("base64url")
  };
}

function remoteAttestation(
  scope: {
    readonly generation: number;
    readonly runnerProductGeneration: number;
    readonly sessionId: string;
    readonly targetId: string;
    readonly providerId: string;
    readonly catalogGeneration: number;
    readonly runId: string;
    readonly runnerFence: string;
  },
  action: "acquire" | "validate" | "release",
  bearer: string,
  fixture: NativeRecoveryRunFixture
): RemoteNativeAuthRunnerAttestation {
  const recoveryScope = {
    sessionId: scope.sessionId,
    targetId: scope.targetId,
    serviceGeneration: scope.generation,
    runnerProductGeneration: scope.runnerProductGeneration,
    providerId: scope.providerId,
    catalogGeneration: scope.catalogGeneration,
    runId: scope.runId,
    runnerFence: scope.runnerFence
  } as const;
  const bindingDigest = recoveryBindingDigest(recoveryScope);
  const nonce = createHash("sha256").update(randomUUID()).digest("base64url");
  const issuedAt = Date.now();
  const runRootDigest = "1".repeat(64);
  const configDigest = "2".repeat(64);
  const statusDigest = createHash("sha256").update(randomUUID()).digest("hex");
  const ownerDigest = "3".repeat(64);
  const claimDigest = "4".repeat(64);
  const message = JSON.stringify([
    "joko.pi-native-auth.remote-runner.attestation.v1",
    action,
    scope.sessionId,
    scope.targetId,
    scope.providerId,
    scope.catalogGeneration,
    scope.generation,
    scope.runnerProductGeneration,
    scope.runId,
    scope.runnerFence,
    bindingDigest,
    fixture.runnerPid,
    fixture.processIdentity,
    runRootDigest,
    fixture.runnerScriptSha256,
    configDigest,
    statusDigest,
    ownerDigest,
    claimDigest,
    issuedAt,
    nonce
  ]);
  return {
    format: 1,
    action,
    issuedAt,
    nonce,
    bindingDigest,
    runnerPid: fixture.runnerPid,
    processIdentity: fixture.processIdentity,
    runRootDigest,
    runnerScriptDigest: fixture.runnerScriptSha256,
    configDigest,
    statusDigest,
    ownerDigest,
    claimDigest,
    mac: createHmac("sha256", bearer).update(message, "utf8").digest("base64url")
  };
}

function stringify(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => typeof item === "bigint" ? item.toString(10) : item);
}

function listedTool(name: string, description = name) {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true }
  } as const;
}

function bridgeScope(generation: number) {
  return { requestId: randomUUID(), sessionId: `session-${generation}`, targetId: "target-1" } as const;
}

function configureImageTestRoute(store: OperationalStore, credentials: CredentialManager,
  executionApi: "openai-images" | "gemini-images" = "openai-images", providers?: ProviderCatalogManager) {
  const gemini = executionApi === "gemini-images";
  const identity = { backendId: gemini ? "pi" : "codex", providerId: gemini ? "gemini" : "openai", surfaceId: "image-generation" };
  const modelId = gemini ? "gemini/gemini-3.1-flash-image" : "gpt-image-2";
  const displayName = gemini ? "Gemini 3.1 Flash Image" : "GPT Image 2";
  store.upsertBackend({ ...store.getBackend("pi").descriptor, id: identity.backendId, adapterKind: gemini ? store.getBackend("pi").descriptor.adapterKind : "codex",
    providers: [{ providerId: identity.providerId, displayName: gemini ? "Google Gemini" : "OpenAI", api: gemini ? "google-generative-ai" : "openai-responses",
      authenticationState: "authenticated", loginMethods: [], supportsLogin: false, supportsLogout: false,
      supportsRefresh: false, supportsModelRefresh: false, credentialSurfaces: [{
        surfaceId: identity.surfaceId, capability: "image_generation", kind: "api_key", executionApi,
        models: [{ modelId, displayName }]
      }] }] });
  const owner = resolveDeclaredProviderCredentialSurface(store, credentials, identity)!;
  return {
    identity, modelId,
    credentialSurfaces: new ProviderCredentialSurfaceResolver({ store, credentials, providers,
      providerEnabled: (backendId, providerId) => providerRoutingEnabled(store, backendId, providerId),
      modelEnabled: (backendId, providerId, model) => modelRoutingEnabled(store, backendId, providerId, model) }),
    async setKey(secret: string) {
      const ticket = credentials.createUploadTicket({ kind: "api_key", providerId: identity.providerId, credentialReferenceId: owner.credentialReferenceId });
      credentials.upload(ticket.credentialUploadTicketId, secret);
      return credentials.commitManagedUpload({ credentialUploadTicketId: ticket.credentialUploadTicketId, kind: "api_key",
        providerId: identity.providerId, credentialReferenceId: owner.credentialReferenceId, displayName: "Image fixture" });
    }
  };
}
