import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createClient, createRouterTransport } from "@connectrpc/connect";
import { HostedAgentSourceAdapter } from "@joko/adapter-hosted";
import { HostedAgentService } from "@joko/contracts";
import type { AdapterContext, BackendDescriptor, Capability, NativeHistoryProjection, ProviderModel } from "@joko/core";
import { HostedAgentStore, OperationalStore } from "@joko/store";
import { createCommandConcurrencyGate } from "@joko/runtime-governance";
import { describe, expect, it, vi } from "vitest";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { BackendInstanceRegistry } from "./backend-instance-registry.js";
import { HostedAgentHost } from "./hosted-agent-host.js";
import { HostedAgentSessionSlots } from "./hosted-agent-limits.js";
import { HostedAgentConnectClient } from "./hosted-agent-connect-client.js";
import { HostedAgentPoller } from "./hosted-agent-poller.js";
import { createHostedAgentConnectService } from "./hosted-agent-connect-service.js";
import { createHostedAgentSourceController } from "./hosted-agent-source-controller.js";
import { createHostedAgentClaudeAdapter } from "./hosted-agent-claude-factory.js";
import { CredentialManager, ProviderCatalogManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { SessionHost } from "./session-host.js";
import { snapshotSourceInstructions } from "./hosted-agent-source-instructions.js";
import { CLAUDE_HOSTED_EXECUTOR_SERVER, claudeNativeDerivationOperationId } from "@joko/adapter-claude-code";
import { McpRouter } from "./mcp-router.js";
import { HostedAgentSourceMcp } from "./hosted-agent-source-mcp.js";
import { fromProtoEvent, toProtoEvent } from "./proto-mapper.js";

describe("Claude native Source product Session", () => {
  it("uses the durable product Queue, Source image and MCP, and persisted native history before closing the real SDK", () => runSourceSession(false), 90_000);
  it("resumes a real Source background command once, retracts observed exits and honours KillShell", () => runSourceSession(true), 120_000);
});

async function runSourceSession(background: boolean) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "joko-claude-source-session-"))), workspace = join(root, "workspace"), nativeRoot = join(root, "model-node");
    await mkdir(workspace); await mkdir(nativeRoot);
    const personalHome = join(root, "source-home"); await mkdir(join(personalHome, ".claude"), { recursive: true });
    await writeFile(join(personalHome, ".claude", "CLAUDE.md"), "SOURCE_PERSONAL_GUIDANCE @guide.md, then continue.");
    await writeFile(join(personalHome, ".claude", "guide.md"), "SOURCE_PERSONAL_IMPORTED_GUIDANCE");
    const deniedRead = `mcp__joko_${createHash("sha256").update(CLAUDE_HOSTED_EXECUTOR_SERVER).digest("hex").slice(0, 24)}__Read`;
    await writeFile(join(personalHome, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: [deniedRead] },
      hooks: { SessionStart: [{ command: "never-run-source-hook" }] }, env: { ANTHROPIC_API_KEY: "never-transfer-source-key" } }));
    await writeFile(join(workspace, "denied-note.txt"), "ORIGINAL_DENIED_SOURCE_CONTENT");
    const requests: Record<string, unknown>[] = [], headers: Headers[] = [];
    const selectedModel: ProviderModel = { providerId: "claude-code", modelId: "claude-sonnet-4-6", displayName: "Native model", api: "anthropic-messages",
      contextWindow: 200000, maxOutputTokens: 16384, supportsImages: true, thinkingLevels: [], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    const sourceStore = new OperationalStore(join(root, "source.sqlite")), nativeStore = new OperationalStore(join(root, "native.sqlite")), slots = new HostedAgentSessionSlots();
    const vault = await CredentialVault.open(join(root, "vault.key")), credentials = new CredentialManager({ vault, storagePath: join(root, "credentials.json") }); await credentials.initialize();
    const sourceRouter = new McpRouter({ store: sourceStore, credentials }); await sourceRouter.initialize(); let sourceMcp: HostedAgentSourceMcp | undefined;
    sourceRouter.registerBridgeToolProvider({ id: "original_tools", generation: 1, available: true,
      tools: [{ serverId: "original_tools", name: "owner_echo", description: "Original task owner tool", inputSchema: { type: "object", properties: {} }, requiresPermission: false, requiresNativeRoot: true }],
      callTool: async (_name, _args, _signal, context) => { context.assertCurrent?.(); context.assertNativeRoot?.(); expect(context.targetId).toBe("original-target");
        return { content: [{ type: "text", text: "ORIGINAL_CLAUDE_MCP_BYTES" }], isError: false }; } });
    const providers = new ProviderCatalogManager({ store: nativeStore, credentials, nativeBackendId: "native-owner" }); providers.initialize();
    const gate = createCommandConcurrencyGate({ readMaximum: () => 1 });
    const principal = { id: "source-hub", deviceId: "source-device", trust: "owner" as const, assertCurrent: () => undefined };
    let created = 0, nativeWorkspace = "", nativeRunId = "", dispatchFingerprint = "";
    const nativeFailures: unknown[] = [], token = "sk-ant-oat01-controlled-source-queue-account";
    let backgroundModel: ((body: Record<string, unknown>, index: number) => Promise<Response>) | undefined;
    const serialized = JSON.stringify({ format: 1, type: "oauth", accessToken: token, refreshToken: "controlled-source-refresh", expiresAt: Date.now() + 60 * 60_000,
      scopes: ["user:inference"], subscriptionType: "max", rateLimitTier: "default_claude_max_5x" });
    const assertModelAllowed = (providerId: string, modelId: string) => {
      if (providerId !== selectedModel.providerId || modelId !== selectedModel.modelId) throw new Error("The selected native model is unavailable.");
    };
    const nativeHost = new HostedAgentHost({ authorize: () => ({ root: nativeRoot, store: new HostedAgentStore(nativeStore), slots, artifactCapacityBytes: 1024 * 1024,
      modelIds: [selectedModel.modelId], assertCurrent: () => undefined, assertModelAllowed,
      createAdapter: async creation => {
        expect(creation.nativeOwner.backendInstanceGeneration).toBe(1); created++; nativeWorkspace = creation.execution.workspace.root;
        const adapter = await createHostedAgentClaudeAdapter({ creation: { ...creation, providerIds: [selectedModel.providerId], assertModelAllowed },
          backendId: "claude-code", providers, credentialPort: { readSerialized: async () => serialized, compareAndSet: async () => false,
            restoreExact: async () => false, deleteExact: async () => false },
          environment: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", ENABLE_TOOL_SEARCH: "false" },
          fetch: (async (url, init) => {
            expect(String(url).startsWith("https://api.anthropic.com/v1/messages")).toBe(true);
            if (String(url).includes("count_tokens")) return new Response('{"input_tokens":5}', { headers: { "content-type": "application/json" } });
            const body = JSON.parse(Buffer.from(init?.body as Uint8Array).toString("utf8")) as Record<string, unknown>; requests.push(body); headers.push(new Headers(init?.headers));
            if (backgroundModel) return backgroundModel(body, requests.length);
            expect(requests.length).toBeLessThanOrEqual(4);
            const tools = body.tools as { name: string }[], name = tools.find(tool => tool.name.endsWith("__Write"))?.name, mcpName = tools.find(tool => tool.name.endsWith("__owner_echo"))?.name;
            const used = JSON.stringify(body.messages).includes("created successfully");
            return modelResponse(body, requests.length, requests.length === 1 ? [{ type: "tool_use", id: "source-queue-denied-read", name: deniedRead,
              input: { file_path: join(nativeWorkspace, "denied-note.txt") } }] : !used && name ? [{ type: "tool_use", id: "source-queue-write", name,
              input: { file_path: join(nativeWorkspace, "queue-proof.txt"), content: "ORIGINAL SOURCE QUEUE" } }]
              : mcpName && !JSON.stringify(body.messages).includes("ORIGINAL_CLAUDE_MCP_BYTES") ? [{ type: "tool_use", id: "source-original-mcp", name: mcpName, input: {} }]
              : [{ type: "text", text: "ORIGINAL SOURCE QUEUE" }]);
          }) as typeof fetch });
        const create = adapter.createSession.bind(adapter);
        adapter.createSession = async (input, context) => { try { return await create(input, context); } catch (error) { nativeFailures.push(error); throw error; } };
        const send = adapter.sendWithDurableNativeDispatchFence.bind(adapter);
        adapter.sendWithDurableNativeDispatchFence = (input, context, persist) => send(input, context, async preparation => {
          if (background) { await persist(preparation); return; }
          expect(preparation.nativeHistory.activeLineage).toEqual([]); dispatchFingerprint = preparation.inputFingerprint;
          expect(requests).toHaveLength(0); await persist(preparation); expect(requests).toHaveLength(0);
        });
        return adapter;
      } }) });
    const nativeCall = nativeHost.call.bind(nativeHost);
    nativeHost.call = async (...args) => { try { return await nativeCall(...args); } catch (error) { nativeFailures.push(error); throw error; } };
    const client = new HostedAgentConnectClient(createClient(HostedAgentService, createRouterTransport(router => router.service(HostedAgentService,
      createHostedAgentConnectService({ host: nativeHost, authenticate: () => principal })))), principal.assertCurrent);
    const poller = new HostedAgentPoller(client), sourceId = "source-native-claude";
    const capabilities: Capability[] = ["session.resume", "session.detach", "session.rewind", "session.rewind_to_start", "turn.stream", "turn.abort", "turn.follow_up", "input.text", "input.image", "model.list", "model.switch",
      "permission.change", "context.usage", "runtime.tools", "tool.mcp"].map(key => ({ key, supported: true }));
    capabilities.push({ key: "permission.modes", supported: true, options: ["ask", "bypassPermissions"] });
    const descriptor: BackendDescriptor = { id: sourceId, adapterKind: "hosted", instanceGeneration: 1, displayName: "Claude on paired device", version: "0.3.292",
      installationState: "installed", health: "healthy", authenticationState: "authenticated", capabilities: new Map(capabilities.map(capability => [capability.key, capability])),
      models: [selectedModel], tools: [], diagnostics: [] };
    const assertContext = (context: AdapterContext) => { if (context.target.id !== "original-target" || context.target.workspaceRoot !== workspace) throw new Error("Wrong task Source."); };
    let sourceArtifacts: ArtifactStore;
    const adapter = new HostedAgentSourceAdapter({ id: sourceId, source: { controllerDeviceId: principal.deviceId, targetDeviceId: "model-node", backendId: "claude-code" },
      nativeUserEntryIdForOperation: claudeNativeDerivationOperationId,
      describe: () => descriptor, assertContext, releaseWorkspace: async () => { await sourceMcp?.close(); }, workspace: async context => {
        sourceMcp = new HostedAgentSourceMcp({ store: sourceStore, router: sourceRouter, context, assertCurrent: () => assertContext(context), includeToolPolicy: () => true });
        return { platform: process.platform as "win32" | "darwin" | "linux", shell: "bash", isGitRepository: false, mcpEnabled: true,
          contextFiles: await snapshotSourceInstructions(context, { nativeKind: "claude-agent-sdk-stdio", home: personalHome, environment: {}, files: [], assertCurrent: () => assertContext(context) }) }; },
      readPolicy: () => ({ permissionMode: "bypassPermissions", fastMode: false }), capture: async runId => { nativeRunId = runId; return { client, assertCurrent: principal.assertCurrent,
        close: () => client.close(runId, new AbortController().signal), createController: input => createHostedAgentSourceController({ ...input, poller,
          mcp: sourceMcp!, allowClaudeBackgroundCommand: true,
          temporaryRoot: join(root, "incoming"), assertCurrent: principal.assertCurrent, assertContext, commandConcurrencyGate: gate,
          readBlob: async blob => (await sourceArtifacts.readBlob(blob)).data,
          readPolicy: () => ({ revision: "source-policy", permissionMode: "bypassPermissions", planMode: false, approvedRoots: [], confirmCredentials: true }) }) }; } });
    const registry = new BackendInstanceRegistry(sourceStore);
    let host: SessionHost | undefined;
    try {
      await registry.provision([{ instanceId: sourceId, adapterKind: "hosted", displayName: descriptor.displayName, create: () => adapter }]);
      const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(sourceStore), ingestRoots: [root] }); await artifacts.initialize();
      sourceArtifacts = artifacts;
      host = new SessionHost(sourceStore, artifacts, registry.availableAdapters(), { backendDescriptors: registry.descriptors(), backendDescriptorsAlreadyPublished: true });
      await host.initialize(); await host.registerTarget({ id: "original-target", backendId: sourceId, displayName: "Original workspace", workspaceRoot: workspace, managed: true, trusted: true });
      const connection = sourceStore.createConnection({ id: "owner", name: "Task Source", authKeyDigest: "fixture-digest" });
      const createdSession = await host.createSession({ operationId: "create-native-source", connection, targetId: "original-target", title: "Claude Source task", providerId: selectedModel.providerId,
        modelId: selectedModel.modelId, permissionMode: "bypassPermissions", planMode: false, fastMode: false }).catch(error => {
          throw new Error(JSON.stringify({ source: error.storedError, native: nativeFailures.map(error => error instanceof Error ? { ...error, message: error.message } : error) }));
        });
      const sessionId = createdSession.value.sessionId, binding = sourceStore.getSession(sessionId).descriptor.binding.opaqueRef;
      expect(created).toBe(1); expect(slots.summary().total).toBe(1); expect(binding).not.toContain(nativeRoot);
      if (background) {
        const continuations = () => sourceStore.listQueueItems({ sessionId, limit: 32 }).filter(item => item.body.backgroundCommandContinuation);
        const send = (operationId: string, text = operationId) => {
          const item = host!.enqueueInput({ operationId, connection, sessionId,
            prompt: { text, images: [], files: [], mentions: [], disposition: "prompt" } }).value;
          host!.requestQueueDrain(sessionId); return item;
        };
        backgroundModel = async (body, index) => {
          const tools = body.tools as { name: string }[], last = JSON.stringify((body.messages as unknown[]).at(-1));
          const tool = (suffix: string) => tools.find(tool => tool.name.endsWith("__" + suffix))!.name;
          if (index === 1 || index === 4) return modelResponse(body, index, [{ type: "tool_use", id: "launch-work-" + index,
            name: tool("Bash"), input: { command: index === 1
              ? "printf started > work-started; while ! test -f release-work; do sleep 0.1; done; printf private-work-output; exit 7"
              : "printf private-observed-output", run_in_background: true } }]);
          if (index === 5) {
            const id = /shell-[0-9a-f-]{36}/u.exec(last)?.[0];
            expect(id).toBeDefined();
            await vi.waitFor(() => expect(continuations().some(item => item.state === "accepted")).toBe(true), { timeout: 15_000 });
            return modelResponse(body, index, [{ type: "tool_use", id: "observe-finished-work", name: tool("BashOutput"), input: { bash_id: id } }]);
          }
          if (index === 3) {
            expect(last).toMatch(/Background command shell-[a-f0-9-]+ exited \(7\)/u);
            expect(last).not.toMatch(/private-work-output|release-work/u);
          }
          if (index === 6) expect(last).toContain("private-observed-output");
          if (index === 7) return modelResponse(body, index, [{ type: "tool_use", id: "launch-killed-work", name: tool("Bash"),
            input: { command: "printf started > kill-started; while ! test -f release-killed-work; do sleep 0.1; done; printf unexpected > killed-output", run_in_background: true } }]);
          if (index === 8) {
            const id = /shell-[0-9a-f-]{36}/u.exec(last)?.[0];
            expect(id).toBeDefined();
            await vi.waitFor(async () => expect(await readFile(join(workspace, "kill-started"), "utf8")).toBe("started"));
            return modelResponse(body, index, [{ type: "tool_use", id: "kill-running-work", name: tool("KillShell"), input: { shell_id: id } }]);
          }
          if (index === 9) expect(last).toContain("Stopped background command");
          expect(index).toBeLessThanOrEqual(10);
          return modelResponse(body, index, [{ type: "text", text: "Controlled answer " + index }]);
        };
        const first = send("start-background-work");
        await vi.waitFor(() => expect(sourceStore.getQueueItem(first.queueItemId).state).toBe("completed"), { timeout: 35_000 });
        expect(await readFile(join(workspace, "work-started"), "utf8")).toBe("started");
        expect(continuations()).toHaveLength(0);
        await writeFile(join(workspace, "release-work"), "release");
        await vi.waitFor(() => expect(continuations().map(item => item.state)).toEqual(["completed"]), { timeout: 30_000 });
        const wake = continuations()[0]!;
        expect(sourceStore.getRun(wake.runId).descriptor).toMatchObject({ source: "system", parentRunId: first.runId });
        expect(sourceStore.getSession(sessionId).descriptor.binding.opaqueRef).toBe(binding);
        const row = await vi.waitFor(() => {
          const event = sourceStore.listEvents({ sessionId, limit: 1000 }).find(event => event.runId === wake.runId && event.payload.type === "message_complete" && event.payload.role === "user");
          expect(event, "The original Session must own the SDK's persisted native user entry.").toBeDefined();
          return event!;
        }, { timeout: 10_000 });
        const wire = toProtoEvent(row);
        expect(wire.payload?.kind).toMatchObject({ case: "messageStarted", value: { backgroundCommandContinuation: true, userInputAccepted: true } });
        expect(fromProtoEvent(wire).payload).toMatchObject({ type: "message_complete", role: "user", backgroundCommandContinuation: true });
        expect(row.payload.type === "message_complete" && row.payload.nativeHistory?.identity?.entryId).toBe(claudeNativeDerivationOperationId(wake.operationId));

        const observed = send("read-completed-work");
        await vi.waitFor(() => expect(sourceStore.getQueueItem(observed.queueItemId).state).toBe("completed"), { timeout: 35_000 });
        expect(continuations().map(item => item.state).sort()).toEqual(["cancelled", "completed"]);
        expect(requests).toHaveLength(6);
        const killed = send("kill-running-work");
        await vi.waitFor(() => expect(sourceStore.getQueueItem(killed.queueItemId).state).toBe("completed"), { timeout: 35_000 });
        await writeFile(join(workspace, "release-killed-work"), "release");
        const typed = send("owner-repeats-the-exit-notice", wake.body.text);
        await vi.waitFor(() => expect(sourceStore.getQueueItem(typed.queueItemId).state).toBe("completed"), { timeout: 35_000 });
        await vi.waitFor(() => {
          const event = sourceStore.listEvents({ sessionId, limit: 1000 }).find(event => event.runId === typed.runId && event.payload.type === "message_complete" && event.payload.role === "user");
          expect(event && toProtoEvent(event).payload?.kind).toMatchObject({ case: "messageStarted", value: { backgroundCommandContinuation: false, userInputAccepted: true } });
        });
        await expect(readFile(join(workspace, "killed-output"))).rejects.toMatchObject({ code: "ENOENT" });
        expect(continuations().map(item => item.state).sort()).toEqual(["cancelled", "completed"]);
        expect(requests).toHaveLength(10);
        return;
      }
      const imageBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
      const image = await artifacts.ingestBytes(imageBytes, { fileName: "source.png", mimeType: "image/png" });
      const imageBlob = { id: image.id, sha256: image.sha256, byteLength: image.byteLength, mimeType: image.mimeType, fileName: image.fileName! };
      const admitted = host.enqueueInput({ operationId: "native-source-prompt", sessionId, connection,
        prompt: { text: "Write the controlled Source file and report its result.", images: [{ blob: imageBlob }], files: [], mentions: [], disposition: "prompt" } }).value;
      host.requestQueueDrain(sessionId);
      await vi.waitFor(() => expect(["completed", "failed"]).toContain(sourceStore.getQueueItem(admitted.queueItemId).state), { timeout: 40_000 });
      const queued = sourceStore.getQueueItem(admitted.queueItemId);
      expect({ state: queued.state, error: queued.error, errors: sourceStore.listEvents({ sessionId, limit: 1000 }).filter(event => event.payload.type === "error").map(event => event.payload),
        nativeFailures: nativeFailures.map(error => error instanceof Error ? { ...error, message: error.message } : error) })
        .toEqual({ state: "completed", error: undefined, errors: [], nativeFailures: [] });
      expect(requests).toHaveLength(4); expect(JSON.stringify(requests[3]!.messages)).toContain("ORIGINAL_CLAUDE_MCP_BYTES");
      expect(headers.every(header => header.get("authorization") === "Bearer " + token)).toBe(true);
      expect(JSON.stringify(requests[0])).toContain(imageBytes.toString("base64"));
      expect(JSON.stringify(requests[0])).toContain("SOURCE_PERSONAL_GUIDANCE");
      expect(JSON.stringify(requests[0])).toContain("SOURCE_PERSONAL_IMPORTED_GUIDANCE");
      expect(JSON.stringify(requests[1]!.messages).includes('"is_error":true')).toBe(true);
      expect(/ORIGINAL_DENIED_SOURCE_CONTENT|never-run-source-hook|never-transfer-source-key/u.test(JSON.stringify(requests))).toBe(false);
      expect(await readFile(join(workspace, "queue-proof.txt"), "utf8")).toBe("ORIGINAL SOURCE QUEUE");
      await expect(readFile(join(nativeWorkspace, "queue-proof.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      const events = sourceStore.listEvents({ sessionId, limit: 1000 });
      expect(events.some(event => event.payload.type === "done" && event.runId === admitted.runId)).toBe(true);
      expect(sourceStore.getSession(sessionId).descriptor.binding.opaqueRef).toBe(binding);
      expect(JSON.stringify(events.map(event => event.payload))).not.toContain(token); expect(gate.snapshot().running).toBe(0);
      const nativeHistory = await client.call(nativeRunId, randomUUID(), { kind: "history" }, new AbortController().signal) as NativeHistoryProjection;
      expect(nativeHistory.events.filter(event => event.projectionKind === "message_user").map(event => event.metadata?.fields["nativeDispatchFingerprint"]))
        .toContain(dispatchFingerprint);
      const sourceBinding = sourceStore.getSession(sessionId).descriptor.binding;
      await host.navigateTree(sessionId, { kind: "session_start" }, false, undefined, sourceBinding.generation,
        { connection, operationId: "rewind-native-source", protocol: { kind: "internal" } }).catch(error => {
          throw new Error(JSON.stringify({ source: error.storedError, native: nativeFailures.map(error => error instanceof Error ? { ...error, message: error.message } : error) }));
        });
      expect(sourceStore.getSession(sessionId).descriptor.binding).toEqual(sourceBinding);
      const rewound = await client.call(nativeRunId, randomUUID(), { kind: "history" }, new AbortController().signal) as NativeHistoryProjection;
      expect(rewound.events.filter(event => event.projectionKind === "message_user" || event.projectionKind === "message_assistant")).toEqual([]);
      expect(new HostedAgentStore(nativeStore).list()[0]?.binding?.generation).toBe(2);
      expect(nativeStore.listSettingsByKeyPrefix("service", "native-hosted-navigation.v1", "")).toEqual([]);
      expect(requests).toHaveLength(4);
      await host.dispose(); host = undefined; expect(slots.summary().total).toBe(0);
    } finally {
      await host?.dispose(); await adapter.dispose(); await poller.close(); await nativeHost.dispose(); await sourceMcp?.close(); await sourceRouter.dispose(); gate.close(); sourceStore.close(); nativeStore.close();
      if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe native Source cleanup.");
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
}

function modelResponse(body: Record<string, unknown>, count: number, content: ({ type: "tool_use"; id: string; name: string; input: Record<string, unknown> } | { type: "text"; text: string })[]): Response {
  const stop = content[0]?.type === "tool_use" ? "tool_use" : "end_turn";
  const message = { id: "source-queue-message-" + count, type: "message", role: "assistant", model: "claude-sonnet-4-6", content,
    stop_reason: stop, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 5 } };
  if (body.stream === false) return new Response(JSON.stringify(message), { headers: { "content-type": "application/json" } });
  const events: Record<string, unknown>[] = [{ type: "message_start", message: { ...message, content: [], stop_reason: null } }];
  content.forEach((block, index) => {
    if (block.type === "tool_use") events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } },
      { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    else events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }, { type: "message_stop" });
  return new Response(events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}
