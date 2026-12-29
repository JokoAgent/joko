import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AppServerHost, CodexBackendAdapter } from "@joko/adapter-codex";
import { FakeCodexAppServer } from "@joko/adapter-codex/testing";
import type { CodexMcpOpenInput } from "@joko/adapter-codex";
import type { AdapterContext, NativeSessionBinding } from "@joko/core";
import type { RemoteForwardingTransportPort } from "@joko/remote-ssh";
import { OperationalStore } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { CredentialManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { McpRouter, type BridgeToolCallContext, type BridgeToolProvider, type McpClientFactory } from "./mcp-router.js";
import { CodexMcpBridgeManager } from "./remote-codex-mcp-bridge.js";
import { SessionHost } from "./session-host.js";
import { mkdtemp } from "./test-paths.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("CodexMcpBridgeManager", () => {
  it("offers a bounded native reply and the complete file in the original local Session", async () => {
    const report = `${"ordinary report row\n".repeat(30_000)}REPORT_END\n`;
    const fixture = await createFixture({ clientFactory: { connect: async () => ({
      listTools: async () => ({ tools: [{ name: "read_report", inputSchema: { type: "object" } }] }),
      callTool: async () => ({ content: [{ type: "text", text: report }], isError: false }),
      readResource: async () => ({ contents: [] }),
      close: async () => undefined,
    }) } });
    await fixture.router.upsert({ id: "reports", displayName: "Reports", transport: "streamable_http",
      endpoint: "https://reports.example.test/mcp", enabled: true, credentialBindings: [] });
    const bridge = await fixture.manager.openLocal({
      sessionId: "session-local", targetId: "target-local", generation: 1, threadId: "native-local-root",
      assertSessionCurrent: () => undefined,
      beginToolCall: () => ({ signal: new AbortController().signal, assertCurrent: () => undefined, release: () => undefined }),
    });
    const client = new Client({ name: "complete-output-fixture", version: "1.0.0" }, { capabilities: {} });
    cleanups.push(async () => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.routes[0]!.url)));
    const result = await client.callTool({ name: "read_report", arguments: {}, _meta: { threadId: "native-local-root" } });

    const records = fixture.store.listArtifacts({ sessionId: "session-local" });
    expect(records).toHaveLength(1);
    const blob = records[0]!.blob;
    expect(result).toMatchObject({ isError: false, _meta: { jokoMcpBridge: { truncated: true, completeOutput: blob } } });
    expect(JSON.stringify(result.content)).not.toContain("REPORT_END");
    expect(fixture.store.listEvents({ sessionId: "session-local" }).filter((event) => event.payload.type === "artifact"))
      .toEqual([expect.objectContaining({ payload: { type: "artifact", purpose: "backend_artifact", artifact: blob } })]);
    expect(fixture.store.listArtifacts({ sessionId: "session-remote" })).toEqual([]);
    const stored = await fixture.artifacts.get(blob.id);
    expect(JSON.parse(await readFile(stored.storagePath, "utf8"))).toEqual({ isError: false, content: [{ type: "text", text: report }] });
  });

  it("connects a durable local Codex Session through its native config to the standard Router facade", async () => {
    const fixture = await createFixture({ serverTimeouts: (id) => id === "fixture-tools" ? { startupTimeoutMs: 4_500, requestTimeoutMs: 12_200 } : undefined });
    const calls: BridgeToolCallContext[] = [];
    fixture.router.registerBridgeToolProvider(provider(calls));
    const fake = new FakeCodexAppServer();
    const nativeHost = new AppServerHost({ transportFactory: () => fake.createTransport() });
    const target = {
      id: "target-local-product", backendId: "codex", displayName: "Product local",
      workspaceRoot: fixture.root, managed: false, trusted: true
    } as const;
    fixture.store.upsertTarget(target);
    let routeUrl: string | undefined;
    const adapter = new CodexBackendAdapter({
      id: "codex", instanceGeneration: 1, host: nativeHost, profileDirectory: fixture.root,
      localMcpBridge: async (input) => {
        expect(fixture.store.getSession(input.sessionId).descriptor.binding).toMatchObject({ generation: input.generation });
        const lease = await fixture.manager.openLocal(input);
        routeUrl = lease.routes[0]?.url;
        return lease;
      }
    });
    cleanups.push(async () => {
      await adapter.dispose();
      await nativeHost.shutdown();
    });
    const context = (binding?: NativeSessionBinding, operationId?: string): AdapterContext => ({
      sessionId: "session-local-product", generation: 1, backendInstanceGeneration: 1,
      target, ...(binding === undefined ? {} : { binding }),
      ...(operationId === undefined ? {} : { operationId }),
      signal: new AbortController().signal,
      emit: async () => undefined,
      requestInteraction: async () => ({ kind: "cancelled" }),
      artifactCapacityBytes: 1_048_576,
      storeArtifact: async () => ({ id: "artifact", sha256: "0".repeat(64), byteLength: 0, mimeType: "application/octet-stream" })
    });
    fake.reviewConfig = { mcp_servers: { docs: { command: "private-docs-command" } } };
    fake.reviewMcpStatuses.push({ name: "docs", authStatus: "unsupported", resourceTemplates: [], resources: [], tools: {} });
    const binding = await adapter.createSession({
      target, providerId: "openai", modelId: "gpt-test", fastMode: false, permissionMode: "ask"
    }, context());
    expect(routeUrl).toBeUndefined();
    expect(fake.transport!.requests.find((request) => request.method === "thread/start")?.params)
      .toMatchObject({ config: { "mcp_servers.docs.enabled": false, "features.apps": false } });
    fixture.store.createSession({
      id: "session-local-product", backendId: "codex", targetId: target.id, title: "Local product",
      binding, pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false,
      createdAt: 3, updatedAt: 3
    });
    await adapter.send({ text: "Call the tool", images: [], files: [], mentions: [], disposition: "prompt" },
      context(binding, "local-product-first-turn"));
    expect(routeUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//u);
    expect(fake.transport!.requests.findLast((request) => request.method === "thread/resume")?.params)
      .toMatchObject({ threadId: binding.nativeSessionId, config: expect.objectContaining({
        "mcp_servers.docs.enabled": false,
        "features.apps": false
      }) });
    expect(JSON.stringify(fake.transport!.requests.findLast((request) => request.method === "thread/resume")?.params))
      .toContain(routeUrl!);
    const resumeConfig = (fake.transport!.requests.findLast((request) => request.method === "thread/resume")?.params as { config?: Record<string, unknown> })?.config;
    const timeoutKeys = Object.entries(resumeConfig ?? {}).filter(([key]) => key.endsWith(".startup_timeout_sec") || key.endsWith(".tool_timeout_sec"));
    expect(timeoutKeys).toEqual([
      [expect.stringMatching(/^mcp_servers\.joko_.*\.startup_timeout_sec$/u), 5],
      [expect.stringMatching(/^mcp_servers\.joko_.*\.tool_timeout_sec$/u), 13]
    ]);
    const client = new Client({ name: "local-product-fixture", version: "1.0.0" }, { capabilities: {} });
    cleanups.push(async () => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(routeUrl!)));
    expect((await client.listTools()).tools).toMatchObject([{ name: "echo", outputSchema: { type: "object" } }]);
    expect(await client.callTool({
      name: "echo", arguments: { value: "product result" }, _meta: { threadId: binding.nativeSessionId! }
    })).toMatchObject({
      content: [{ type: "text", text: "product result" }],
      structuredContent: { echoed: "product result" }, isError: false
    });
    expect(calls).toHaveLength(1);
    await fake.completeTurn(binding.nativeSessionId!);
    await expect(client.callTool({
      name: "echo", arguments: { value: "late result" }, _meta: { threadId: binding.nativeSessionId! }
    })).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it("resumes the same local Codex thread with only the next turn's approved MCP route", async () => {
    const { store, router, manager, artifacts, root } = await createFixture();
    const fake = new FakeCodexAppServer();
    const nativeHost = new AppServerHost({ transportFactory: () => fake.createTransport() });
    let route: string | undefined;
    const open = async (input: Parameters<typeof manager.openLocal>[0]) => {
      const lease = await manager.openLocal(input);
      route = lease.routes[0]?.url;
      return lease;
    };
    const adapter = new CodexBackendAdapter({ id: "codex-catalog", instanceGeneration: 1, host: nativeHost, profileDirectory: root,
      localMcpBridge: open, prepareLocalMcpBridge: open });
    const host = new SessionHost(store, artifacts, [adapter], { backendDescriptors: [await adapter.describe()] });
    const client = new Client({ name: "local-catalog", version: "1.0.0" }, { capabilities: {} });
    try {
      await host.initialize();
      const targetId = "target-local-catalog";
      await host.registerTarget({ id: targetId, backendId: adapter.id, displayName: "Catalog", workspaceRoot: root, managed: true, trusted: true });
      const connection = store.createConnection({ id: "codex-catalog", name: "Local", authKeyDigest: "digest" });
      const { sessionId } = (await host.createSession({ operationId: "create-local-catalog", connection, targetId, title: "Catalog",
        providerId: "openai", modelId: "gpt-test", fastMode: false, permissionMode: "ask", planMode: false })).value;
      const binding = () => store.getSession(sessionId).descriptor.binding;
      const original = binding(), threadId = original.nativeSessionId!;
      const send = async (operationId: string) => {
        const { runId } = host.enqueueInput({ operationId, connection, sessionId,
          prompt: { text: operationId, images: [], files: [], mentions: [], disposition: "prompt" } }).value;
        await vi.waitFor(() => expect(store.getRun(runId).descriptor.state).toBe("running"), { timeout: 3000 });
        return async () => {
          await fake.completeTurn(threadId);
          await vi.waitFor(() => expect(store.getRun(runId).descriptor.state).toBe("completed"), { timeout: 3000 });
        };
      };
      const first = await send("original-turn");
      const calls: BridgeToolCallContext[] = [];
      const remove = router.registerBridgeToolProvider(provider(calls));
      host.publishLocalToolCatalogChange();
      expect(route).toBeUndefined();
      expect(binding()).toEqual(original);
      await first();
      const second = await send("approved-turn");
      expect(binding()).toMatchObject({ generation: original.generation + 1, nativeSessionId: threadId });
      expect(route).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//u);
      const resume = () => fake.transport!.requests.findLast(request => request.method === "thread/resume")?.params;
      expect(resume()).toMatchObject({ threadId });
      expect(JSON.stringify(resume())).toContain(route!);
      await client.connect(new StreamableHTTPClientTransport(new URL(route!)));
      expect((await client.listTools()).tools).toMatchObject([{ name: "echo" }]);
      expect(await client.callTool({ name: "echo", arguments: { value: "approved" }, _meta: { threadId } }))
        .toMatchObject({ structuredContent: { echoed: "approved" } });
      expect(calls).toMatchObject([{ sessionId, targetId, generation: original.generation + 1 }]);
      await second();
      const retired = route!;
      remove();
      host.publishLocalToolCatalogChange();
      const third = await send("removed-turn");
      expect(binding()).toMatchObject({ generation: original.generation + 2, nativeSessionId: threadId });
      expect(route).toBeUndefined();
      expect(JSON.stringify(resume())).not.toContain(retired);
      await expect(client.callTool({ name: "echo", arguments: { value: "late" }, _meta: { threadId } })).rejects.toThrow();
      expect(calls).toHaveLength(1);
      await third();
    } finally {
      await client.close();
      await host.dispose();
      await adapter.dispose();
      await nativeHost.shutdown();
    }
  });

  it("opens a private ACP catalog without root tools, reuses matching grants and retires old routes", async () => {
    const fixture = await createFixture();
    const calls: BridgeToolCallContext[] = [];
    const original = provider(calls);
    const remove = fixture.router.registerBridgeToolProvider({ ...original, tools: [...original.tools,
      { ...original.tools[0]!, name: "protected", requiresNativeRoot: true }] });
    const admission = vi.fn(async () => ({ assertCurrent: () => {} }));
    fixture.router.setNativeToolAdmission(admission);
    const lifetime = new AbortController();
    const input = {
      sessionId: "session-local", targetId: "target-local", generation: 1,
      assertSessionCurrent: () => lifetime.signal.throwIfAborted(),
      beginToolCall: () => ({ signal: lifetime.signal, assertCurrent: () => lifetime.signal.throwIfAborted(), release() {} })
    };
    const bridge = (await fixture.manager.openAcp(input))!;
    expect(bridge.servers).toMatchObject([{ name: "fixture-tools", type: "http", headers: [] }]);
    expect(await fixture.manager.openAcp(input, bridge.fingerprint)).toBeUndefined();
    const client = new Client({ name: "acp-fixture", version: "1.0.0" }, { capabilities: {} });
    cleanups.push(async () => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.servers[0]!.url)));
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["echo"]);
    expect(await client.callTool({ name: "echo", arguments: { value: "Hello" } }))
      .toMatchObject({ content: [{ type: "text", text: "Hello" }], isError: false });
    expect(calls).toMatchObject([{ sessionId: "session-local", targetId: "target-local", generation: 1 }]);
    expect(admission).toHaveBeenCalledOnce();
    remove();
    const empty = (await fixture.manager.openAcp(input, bridge.fingerprint))!;
    expect(empty.servers).toEqual([]);
    await bridge.release();
    expect(() => bridge.assertCurrent()).toThrow();
    await empty.release();
  });

  it("serves the same private standard facade directly on local loopback", async () => {
    const fixture = await createFixture();
    const calls: BridgeToolCallContext[] = [];
    fixture.router.registerBridgeToolProvider(provider(calls));
    const admission = vi.fn(async () => ({ assertCurrent: () => {} }));
    fixture.router.setNativeToolAdmission(admission, (session, target, server, tool) =>
      session === "session-local" && target === "target-local" && server === "fixture-tools" && tool === "echo");
    let active = true;
    const bridge = await fixture.manager.openLocal({
      sessionId: "session-local",
      targetId: "target-local",
      generation: 1,
      threadId: "native-local-root",
      assertSessionCurrent: () => { if (!active) throw new Error("Local Session changed"); },
      beginToolCall: (threadId) => {
        if (!active || threadId !== "native-local-root") throw new Error("Local native turn is inactive");
        return {
          signal: new AbortController().signal,
          assertCurrent: () => { if (!active) throw new Error("Local native turn changed"); },
          release: () => undefined
        };
      }
    });
    expect(bridge.routes).toHaveLength(1);
    expect(bridge.routes[0]!.hostApprovalTools).toEqual(["echo"]);
    expect(bridge.routes[0]!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]+\/fixture-tools$/u);

    const client = new Client({ name: "local-codex-fixture", version: "1.0.0" }, { capabilities: {} });
    cleanups.push(async () => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.routes[0]!.url)));
    expect(await client.callTool({
      name: "echo",
      arguments: { value: "local result" },
      _meta: { threadId: "native-local-root" }
    })).toMatchObject({
      content: [{ type: "text", text: "local result" }],
      structuredContent: { echoed: "local result" },
      isError: false
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ sessionId: "session-local", targetId: "target-local", generation: 1 });
    expect(admission).toHaveBeenCalledOnce();
    fixture.router.setNativeToolAdmission(admission);
    await expect(client.callTool({ name: "echo", arguments: { value: "after approval owner removal" }, _meta: { threadId: "native-local-root" } })).rejects.toThrow();
    expect(calls).toHaveLength(1); expect(admission).toHaveBeenCalledOnce();

    active = false;
    expect(() => bridge.assertCurrent()).toThrow();
    await expect(client.listTools()).rejects.toThrow();
    await bridge.release();
  });

  it("does not open a local listener when a Session has no authorized tools", async () => {
    const fixture = await createFixture();
    const bridge = await fixture.manager.openLocal({
      sessionId: "session-local",
      targetId: "target-local",
      generation: 1,
      threadId: "native-local-root",
      assertSessionCurrent: () => undefined,
      beginToolCall: () => { throw new Error("No tool calls are available"); }
    });
    expect(bridge.routes).toEqual([]);
    expect(() => bridge.assertCurrent()).not.toThrow();
    await bridge.release();
    expect(() => bridge.assertCurrent()).toThrow();
  });

  it.each(["tool", "action"])("admits a protected handoff only through the native root lease, never an owned descendant on the same facade (%s)", async mode => {
    const fixture = await createFixture();
    const calls: BridgeToolCallContext[] = [];
    const original = provider(calls);
    fixture.router.registerBridgeToolProvider({ ...original,
      tools: original.tools.map(tool => ({ ...tool, ...(mode === "tool" ? { requiresNativeRoot: true as const } : { nativeRootActions: ["handoff"] }) }))
    });
    let active = true;
    const bridge = await fixture.manager.openLocal({
      sessionId: "session-local", targetId: "target-local", generation: 1, threadId: "native-local-root",
      assertSessionCurrent: () => { if (!active) throw new Error("Local Session changed"); },
      beginToolCall: threadId => {
        if (!active || !["native-local-root", "owned-descendant"].includes(threadId)) throw new Error("Native turn changed");
        const assertCurrent = () => { if (!active) throw new Error("Native turn changed"); };
        return { signal: new AbortController().signal, assertCurrent, release: () => undefined,
          ...(threadId === "native-local-root" ? { assertNativeRoot: assertCurrent } : {}) };
      }
    });
    const client = new Client({ name: "root-handoff-fixture", version: "1.0.0" }, { capabilities: {} });
    cleanups.push(async () => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.routes[0]!.url)));
    const action = mode === "tool" ? {} : { name: " handoff " };
    if (mode === "action") {
      expect(await client.callTool({ name: "echo", arguments: { name: "read", value: "visible" },
        _meta: { threadId: "owned-descendant" } })).toMatchObject({ isError: false });
      expect(calls).toHaveLength(1);
      expect(calls.pop()!.assertNativeRoot).toBeUndefined();
    }
    await expect(client.callTool({ name: "echo", arguments: { ...action, value: "descendant", root: true },
      _meta: { threadId: "owned-descendant", root: true } })).rejects.toThrow();
    expect(calls).toHaveLength(0);
    expect(await client.callTool({ name: "echo", arguments: { ...action, value: "root" },
      _meta: { threadId: "native-local-root" } })).toMatchObject({ isError: false });
    expect(calls).toHaveLength(1); expect(calls[0]!.assertNativeRoot).toBeTypeOf("function");
    active = false;
    expect(() => calls[0]!.assertNativeRoot!()).toThrow();
    await bridge.release();
  });

  it("keeps remote text usable without SSH forwarding when the frozen tool snapshot is empty", async () => {
    const fixture = await createFixture();
    const assertForwardingCurrent = vi.fn(() => { throw new Error("No forwarding authority should be required."); });
    const bridge = await fixture.manager.open({
      assertCurrent: () => undefined,
      assertForwardingCurrent
    }, {
      sessionId: "session-remote",
      targetId: "target-remote",
      generation: 1,
      threadId: "native-root",
      assertSessionCurrent: () => undefined,
      beginToolCall: () => { throw new Error("No tool call expected."); }
    });

    expect(bridge.routes).toEqual([]);
    expect(() => bridge.assertCurrent()).not.toThrow();
    expect(assertForwardingCurrent).not.toHaveBeenCalled();
    await bridge.release();
    expect(() => bridge.assertCurrent()).toThrow();
  });

  it("joins release and manager shutdown while the original reverse forward is closing", async () => {
    const fixture = await createFixture();
    fixture.router.registerBridgeToolProvider(provider([]));
    let startClose!: () => void;
    let finishClose!: () => void;
    const entered = new Promise<void>(resolve => { startClose = resolve; });
    const closing = new Promise<void>(resolve => { finishClose = resolve; });
    const close = vi.fn(() => { startClose(); return closing; });
    const bridge = await fixture.manager.open({
      forwarding: {
        open: async () => { throw new Error("Unexpected forward stream."); },
        listen: async request => ({ remoteHost: "127.0.0.1", remotePort: request.localDestinationPort, close })
      },
      assertCurrent: () => undefined,
      assertForwardingCurrent: () => undefined
    }, {
      sessionId: "session-remote", targetId: "target-remote", generation: 1, threadId: "native-root",
      assertSessionCurrent: () => undefined,
      beginToolCall: () => { throw new Error("No tool call expected."); }
    });
    const settled = vi.fn();
    try {
      const first = bridge.release();
      await entered;
      const second = bridge.release();
      const shutdown = fixture.manager.shutdown();
      void second.then(settled);
      void shutdown.then(settled);
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      finishClose();
      await Promise.all([first, second, shutdown]);
      expect(settled).toHaveBeenCalledTimes(2);
    } finally { finishClose(); }
  });

  it("serves a standard private route while preserving the frozen product and native-turn authority", async () => {
    const fixture = await createFixture();
    fixture.router.setNativeToolAdmission(async () => ({ assertCurrent: () => {} }), () => true);
    const calls: BridgeToolCallContext[] = [];
    const unregister = fixture.router.registerBridgeToolProvider(provider(calls));
    const closeForward = vi.fn(async () => undefined);
    const forwarded: Array<{ readonly localDestinationPort: number }> = [];
    const forwarding: RemoteForwardingTransportPort = {
      open: async () => { throw new Error("Unexpected local-to-remote forward."); },
      listen: async (request) => {
        forwarded.push({ localDestinationPort: request.localDestinationPort });
        return { remoteHost: "127.0.0.1", remotePort: request.localDestinationPort, close: closeForward };
      }
    };
    let authorityCurrent = true;
    let forwardingCurrent = true;
    let turnActive = true;
    const activeCalls = new Set<AbortController>();
    const input: CodexMcpOpenInput = {
      sessionId: "session-remote",
      targetId: "target-remote",
      generation: 1,
      threadId: "native-root",
      assertSessionCurrent: () => { if (!authorityCurrent) throw new Error("Session changed"); },
      beginToolCall: (threadId) => {
        if (threadId !== "native-root" || !turnActive) throw new Error("Native turn is inactive");
        const abort = new AbortController();
        activeCalls.add(abort);
        return {
          signal: abort.signal,
          assertCurrent: () => {
            if (!authorityCurrent || !turnActive || !activeCalls.has(abort)) throw new Error("Native turn changed");
          },
          release: () => activeCalls.delete(abort)
        };
      }
    };
    const snapshotSpy = vi.spyOn(fixture.router, "createPiBridgeSnapshot");
    const bridge = await fixture.manager.open({
      forwarding,
      assertCurrent: () => { if (!authorityCurrent) throw new Error("SSH changed"); },
      assertForwardingCurrent: () => { if (!forwardingCurrent) throw new Error("SSH forward changed"); }
    }, input);
    const snapshot = snapshotSpy.mock.results[0]!.value;
    expect(bridge.routes).toHaveLength(1);
    expect(bridge.routes[0]!.hostApprovalTools).toBeUndefined();
    expect(forwarded).toHaveLength(1);
    expect(bridge.routes[0]!.url).not.toContain(snapshot.mcpBridge.token);
    expect(bridge.routes[0]!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]+\/fixture-tools$/u);

    const client = new Client({ name: "remote-codex-fixture", version: "1.0.0" }, { capabilities: {} });
    cleanups.push(async () => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.routes[0]!.url)));
    expect(await client.listTools()).toMatchObject({ tools: [{
      name: "echo",
      description: "Echo one value",
      outputSchema: {
        type: "object",
        properties: { echoed: { type: "string" } },
        required: ["echoed"],
        additionalProperties: false
      }
    }] });
    expect(await client.callTool({
      name: "echo",
      arguments: { value: "remote result" },
      _meta: { threadId: "native-root" }
    })).toMatchObject({
      content: [{ type: "text", text: "remote result" }],
      structuredContent: { echoed: "remote result" },
      isError: false
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ sessionId: "session-remote", targetId: "target-remote", generation: 1 });
    expect(calls[0]!.requestIdentity).toMatch(/^[a-f0-9]{64}$/u);
    expect(calls[0]!.effectIdentity).toMatch(/^[a-f0-9]{64}$/u);
    expect(activeCalls).toHaveLength(0);

    await expect(client.callTool({
      name: "echo",
      arguments: { value: "foreign" },
      _meta: { threadId: "foreign-thread" }
    })).rejects.toThrow();
    await expect(client.callTool({ name: "echo", arguments: { value: "missing identity" } })).rejects.toThrow();
    expect(calls).toHaveLength(1);

    for (const retiring of ["forward", "turn"] as const) {
      let entered!: () => void, finish!: () => void;
      const admitting = new Promise<void>(resolve => { entered = resolve; });
      const allowed = new Promise<void>(resolve => { finish = resolve; });
      fixture.router.setNativeToolAdmission(async () => {
        entered(); await allowed;
        return { assertCurrent: () => {} };
      }, () => true);
      const pending = client.callTool({ name: "echo", arguments: { value: "pending" }, _meta: { threadId: "native-root" } });
      const denied = expect(pending).rejects.toThrow();
      try {
        await admitting;
        expect(activeCalls).toHaveLength(1);
        if (retiring === "forward") forwardingCurrent = false;
        else turnActive = false;
        finish(); await denied;
        expect(activeCalls).toHaveLength(0);
        expect(calls).toHaveLength(1);
      } finally { finish(); forwardingCurrent = true; turnActive = true; }
    }

    const storedSession = fixture.store.getSession("session-remote");
    fixture.store.updateSession("session-remote", { archived: true }, storedSession.revision, 2);
    await expect(client.callTool({
      name: "echo",
      arguments: { value: "stale product scope" },
      _meta: { threadId: "native-root" }
    })).rejects.toThrow();
    expect(calls).toHaveLength(1);

    unregister();
    expect(() => bridge.assertCurrent()).toThrow();
    await expect(client.listTools()).rejects.toThrow();
    await bridge.release();
    expect(closeForward).toHaveBeenCalledTimes(1);
    expect(JSON.stringify({
      events: fixture.store.listEvents({ sessionId: "session-remote" }),
      operations: fixture.store.listOperations()
    }, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value)).not.toContain(snapshot.mcpBridge.token);
  });

  it("cannot renew an expired grant and fails closed across the captured SSH authority", async () => {
    let now = 10_000;
    const fixture = await createFixture({ now: () => now, grantTtlMs: 1_000 });
    fixture.router.registerBridgeToolProvider(provider([]));
    let forwardingCurrent = true;
    const close = vi.fn(async () => undefined);
    const forwarding: RemoteForwardingTransportPort = {
      open: async () => { throw new Error("Unexpected local-to-remote forward."); },
      listen: async (request) => ({ remoteHost: "127.0.0.1", remotePort: request.localDestinationPort, close })
    };
    const bridge = await fixture.manager.open({
      forwarding,
      assertCurrent: () => undefined,
      assertForwardingCurrent: () => { if (!forwardingCurrent) throw new Error("forward changed"); }
    }, {
      sessionId: "session-remote",
      targetId: "target-remote",
      generation: 1,
      threadId: "native-root",
      assertSessionCurrent: () => undefined,
      beginToolCall: () => { throw new Error("No call expected."); }
    });
    forwardingCurrent = false;
    expect(() => bridge.assertCurrent()).toThrow();
    forwardingCurrent = true;
    now += 1_001;
    expect(() => bridge.assertCurrent()).toThrow();
    await bridge.release();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("propagates native-turn cancellation through the standard MCP request and suppresses its result", async () => {
    const fixture = await createFixture();
    let callAbort: AbortController | undefined;
    let providerSignal: AbortSignal | undefined;
    let started!: () => void;
    const providerStarted = new Promise<void>((resolve) => { started = resolve; });
    fixture.router.registerBridgeToolProvider({
      ...provider([]),
      callTool: async (_name, _arguments, signal) => {
        providerSignal = signal;
        started();
        await new Promise<void>((resolve, reject) => {
          if (signal === undefined) return reject(new Error("Missing cancellation signal."));
          if (signal.aborted) return reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        return { content: [{ type: "text", text: "must not publish" }], isError: false };
      }
    });
    const forwarding: RemoteForwardingTransportPort = {
      open: async () => { throw new Error("Unexpected local-to-remote forward."); },
      listen: async (request) => ({
        remoteHost: "127.0.0.1", remotePort: request.localDestinationPort, close: async () => undefined
      })
    };
    const bridge = await fixture.manager.open({
      forwarding,
      assertCurrent: () => undefined,
      assertForwardingCurrent: () => undefined
    }, {
      sessionId: "session-remote", targetId: "target-remote", generation: 1, threadId: "native-root",
      assertSessionCurrent: () => undefined,
      beginToolCall: () => {
        const abort = new AbortController();
        callAbort = abort;
        return {
          signal: abort.signal,
          assertCurrent: () => abort.signal.throwIfAborted(),
          release: () => undefined
        };
      }
    });
    const client = new Client({ name: "remote-cancel-fixture", version: "1.0.0" }, { capabilities: {} });
    cleanups.push(async () => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.routes[0]!.url)));
    const call = client.callTool({ name: "echo", arguments: {}, _meta: { threadId: "native-root" } });
    await providerStarted;
    callAbort!.abort();
    await expect(call).rejects.toThrow();
    expect(providerSignal?.aborted).toBe(true);
  });
});

function provider(calls: BridgeToolCallContext[]): BridgeToolProvider {
  return {
    id: "fixture-tools",
    generation: 3,
    available: true,
    tools: [{
      serverId: "fixture-tools",
      name: "echo",
      description: "Echo one value",
      inputSchema: { type: "object", properties: { value: { type: "string" } } },
      outputSchema: {
        type: "object",
        properties: { echoed: { type: "string" } },
        required: ["echoed"],
        additionalProperties: false
      },
      requiresPermission: false
    }],
    callTool: async (_name, arguments_, signal, context) => {
      signal?.throwIfAborted();
      calls.push(context);
      const echoed = String(arguments_["value"] ?? "");
      return {
        content: [{ type: "text", text: echoed }],
        structuredContent: { echoed },
        isError: false
      };
    }
  };
}

async function createFixture(options: {
  readonly now?: () => number;
  readonly grantTtlMs?: number;
  readonly clientFactory?: McpClientFactory;
  readonly serverTimeouts?: (serverId: string) => { readonly startupTimeoutMs?: number; readonly requestTimeoutMs?: number } | undefined;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "joko-remote-codex-mcp-"));
  const store = new OperationalStore(join(root, "orchestrator.db"));
  const vault = await CredentialVault.open(join(root, "vault.key"));
  const credentials = new CredentialManager({ vault, storagePath: join(root, "credentials.json") });
  await credentials.initialize();
  store.upsertBackend({
    id: "codex", displayName: "Codex", version: "test", health: "healthy", adapterKind: "fixture",
    instanceGeneration: 1, installationState: "installed", authenticationState: "authenticated",
    capabilities: new Map(), models: [], tools: [], diagnostics: []
  });
  store.upsertTarget({
    id: "target-remote", backendId: "codex", displayName: "Remote", workspaceRoot: "D:/remote-placeholder",
    managed: false, trusted: true,
    remoteWorkspace: { kind: "ssh", hostTargetId: "target-remote", hostId: "remote-host", workspaceRoot: "/srv/workspace" }
  });
  store.upsertTarget({
    id: "target-local", backendId: "codex", displayName: "Local", workspaceRoot: "D:/workspace",
    managed: false, trusted: true
  });
  store.createSession({
    id: "session-remote", backendId: "codex", targetId: "target-remote", title: "Remote",
    binding: { opaqueRef: "native-root", generation: 1 },
    remoteWorkspace: { kind: "ssh", hostTargetId: "target-remote", hostId: "remote-host", workspaceRoot: "/srv/workspace" },
    pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false,
    createdAt: 1, updatedAt: 1
  });
  store.createSession({
    id: "session-local", backendId: "codex", targetId: "target-local", title: "Local",
    binding: { opaqueRef: "native-local-root", generation: 1 },
    pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false,
    createdAt: 2, updatedAt: 2
  });
  const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
  await artifacts.initialize();
  const router = new McpRouter({
    store,
    credentials,
    resultArtifacts: artifacts,
    ...(options.clientFactory === undefined ? {} : { clientFactory: options.clientFactory }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.grantTtlMs === undefined ? {} : { bridgeGrantTtlMs: options.grantTtlMs })
  });
  await router.initialize();
  const manager = new CodexMcpBridgeManager({
    router,
    ...(options.grantTtlMs === undefined ? {} : { grantTtlMs: options.grantTtlMs }),
    ...(options.serverTimeouts === undefined ? {} : { serverTimeouts: options.serverTimeouts })
  });
  cleanups.push(async () => {
    await manager.shutdown();
    await router.dispose();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, store, router, manager, artifacts };
}
