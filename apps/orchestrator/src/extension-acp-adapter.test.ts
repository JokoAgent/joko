import { StdioJsonRpcTransport, type JsonRpcRecordChannelHandlers } from "@joko/adapter-codex";
import type { AdapterContext, HostedExecution } from "@joko/core";
import { expect, it, vi } from "vitest";
import { ExtensionAcpAdapter, type ExtensionAcpAdapterOptions } from "./extension-acp-adapter.js";
import { parseExtensionTaskEngines } from "./extension-surface-manifest.js";

it("keeps ordinary remote execution and personal configuration isolation as separate inspected declarations", () => {
  const engine = { id: "fixture", name: "Fixture", protocol: "acp", entry: "task.mjs" };
  expect(parseExtensionTaskEngines([engine])).toEqual([engine]);
  expect(parseExtensionTaskEngines([{ ...engine, remoteWorkspace: true }])[0]?.guestWorkspace).toBeUndefined();
  expect(parseExtensionTaskEngines([{ ...engine, remoteWorkspace: true, guestWorkspace: true }])[0]?.guestWorkspace).toBe(true);
  for (const extra of [{ guestWorkspace: true }, { remoteWorkspace: "yes" }, { remoteWorkspace: true, guestWorkspace: "yes" }]) {
    expect(() => parseExtensionTaskEngines([{ ...engine, ...extra }])).toThrow("virtual workspace");
  }
});

it.each(["missing guest declaration", "missing HTTP transport", "unoffered native model", "direct guest"] as const)(
  "checks the original ACP launch and model before any prompt for %s", async scenario => {
    const root = process.cwd();
    const execution: HostedExecution = { trust: "guest", guestHome: root, providerId: "engine", modelIds: ["default", "allowed"],
      workspace: { root, platform: "linux", shell: "bash", isGitRepository: false, additionalRoots: [] },
      source: { sessionId: "source", targetId: "project", generation: 1 }, channel: { endpoint: "http://127.0.0.1:1234/hosted-agent", bearer: "x".repeat(48) }, assertCurrent() {} };
    const context: AdapterContext = { sessionId: "host-owned", generation: 1, signal: new AbortController().signal,
      target: { id: "virtual", backendId: "engine", displayName: "Project", workspaceRoot: root, managed: true, trusted: false }, hostedExecution: execution,
      emit: async () => {}, requestInteraction: async () => ({ kind: "cancelled" }), artifactCapacityBytes: 1024, storeArtifact: async () => { throw new Error("Unexpected artifact"); } };
    const servers = [{ type: "http" as const, name: "workspace", url: "http://127.0.0.1:999/mcp", headers: [] }];
    const calls: string[] = [];
    let peer!: JsonRpcRecordChannelHandlers, running = false, allowed = true;
    const open = vi.fn(async () => ({
      transport: new StdioJsonRpcTransport({ channelFactory: () => ({ get running() { return running; },
        async start(handlers) { peer = handlers; running = true; }, async close() { running = false; },
        async write(bytes, admission) {
          if (await admission?.beforeWrite?.() === false || admission?.finalBeforeWrite?.() === false) return;
          const { id, method, params } = JSON.parse(bytes.toString("utf8")); calls.push(method);
          const answer = method === "initialize" ? { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: scenario !== "missing HTTP transport" } } }
            : { sessionId: "retained", configOptions: [{ id: "model", category: "model", type: "select", currentValue: scenario === "unoffered native model" ? "private" : "allowed",
              options: [{ value: "private", name: "Private" }, { value: "allowed", name: "Allowed" }] }] };
          if (method === "session/new") expect(params.mcpServers).toEqual(servers);
          peer.onData(JSON.stringify({ jsonrpc: "2.0", id, result: answer }) + "\n");
        }
      }) }), assertCurrent() {}, release: async () => {}
    }));
    const adapter = new ExtensionAcpAdapter({ id: "engine", name: "Engine", generation: 1, approved: () => true,
      remoteWorkspace: () => ({ toolsOnSource: true, isolatedGuests: scenario !== "missing guest declaration" }), open,
      hosted: { execution, servers, assertModelAllowed: (provider, model) => {
        if (!allowed || provider !== "engine" || !execution.modelIds.includes(model)) throw new Error("The native model is outside the original offer.");
      }, release: async () => {} }, catalogChanged() {}, sessionCatalogChanged() {}, emitBackground: async () => {}, readBlob: async () => new Uint8Array() });
    try {
      const start = adapter.createSession({ target: context.target, providerId: "engine", modelId: "default", permissionMode: "ask", fastMode: false }, context);
      if (scenario === "direct guest") {
        await start;
        allowed = false;
        await expect(adapter.send({ text: "revoked", images: [], mentions: [], files: [], disposition: "prompt" }, context)).rejects.toThrow("original offer");
        await expect(adapter.setModel("engine", "private", context)).rejects.toThrow("original offer");
      } else await expect(start).rejects.toThrow();
      expect(calls).toEqual(scenario === "missing guest declaration" ? [] : scenario === "missing HTTP transport" ? ["initialize"] : ["initialize", "session/new"]);
    } finally { await adapter.dispose(); }
  });

it("applies the thirty-minute quiet limit to open tools only between prompts", async () => {
  const quiet = 30 * 60_000;
  let peer!: JsonRpcRecordChannelHandlers;
  let running = false;
  let promptId: number;
  const receive = (record: object) => peer.onData(JSON.stringify(record) + "\n");
  const updateTool = (sessionUpdate: string, status: string) => receive({
    method: "session/update", params: { sessionId: "native", update: { sessionUpdate, toolCallId: "build", title: "Build", status } }
  });
  const transport = new StdioJsonRpcTransport({ channelFactory: () => ({
    get running() { return running; },
    async start(handlers) { peer = handlers; running = true; },
    async write(bytes, admission) {
      if (await admission?.beforeWrite?.() === false || admission?.finalBeforeWrite?.() === false) return;
      const { id, method } = JSON.parse(bytes.toString("utf8")) as { id: number; method: string };
      if (method === "initialize") receive({ id, result: { protocolVersion: 1 } });
      else if (method === "session/new") receive({ id, result: { sessionId: "native" } });
      else if (method === "session/prompt") promptId = id;
      else throw new Error("Unexpected engine request: " + method);
    },
    async close() { running = false; }
  }) });
  const emit = vi.fn<AdapterContext["emit"]>(async () => {});
  const emitBackground = vi.fn<ExtensionAcpAdapterOptions["emitBackground"]>(async () => {});
  const adapter = new ExtensionAcpAdapter({
    id: "engine", name: "Engine", generation: 1, approved: () => true,
    open: async () => ({ transport, assertCurrent() {}, release: async () => {} }),
    catalogChanged() {}, sessionCatalogChanged() {}, emitBackground, readBlob: async () => { throw new Error("Unexpected attachment"); }
  });
  const context: AdapterContext = {
    sessionId: "session", generation: 1, signal: new AbortController().signal,
    target: { id: "project", backendId: "engine", displayName: "Project", workspaceRoot: process.cwd(), managed: false, trusted: true },
    emit, requestInteraction: async () => ({ kind: "cancelled" }), artifactCapacityBytes: 1024,
    storeArtifact: async () => { throw new Error("Unexpected artifact"); }
  };
  const send = (attempt: string) => adapter.send({ text: attempt, disposition: "prompt", images: [], files: [], mentions: [] },
    { ...context, inputAttemptId: attempt });
  const finishPrompt = async () => {
    receive({ id: promptId, result: { stopReason: "end_turn" } });
    await vi.advanceTimersByTimeAsync(0);
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const binding = await adapter.createSession({ target: context.target, permissionMode: "ask", fastMode: false }, context);
    await send("original");
    updateTool("tool_call", "in_progress");
    await finishPrompt();
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "tool_start", callId: "build" }));
    await vi.advanceTimersByTimeAsync(quiet - 1);
    updateTool("tool_call_update", "in_progress");
    await vi.advanceTimersByTimeAsync(quiet - 1);
    expect(emitBackground).not.toHaveBeenCalled();

    await send("next");
    await vi.advanceTimersByTimeAsync(quiet + 1);
    expect(emit.mock.calls.map(([event]) => event).filter(event => event.type === "done"))
      .toEqual([{ type: "done", outcome: "completed" }]);
    expect(emitBackground).not.toHaveBeenCalled();
    await finishPrompt();
    await vi.advanceTimersByTimeAsync(quiet - 1);
    expect(emitBackground).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    updateTool("tool_call_update", "completed");
    await vi.advanceTimersByTimeAsync(0);
    expect(emitBackground.mock.calls).toEqual([["session", binding,
      expect.objectContaining({ type: "tool_result", callId: "build", isError: false }), "original"]]);
  } finally {
    vi.useRealTimers();
    await adapter.dispose();
  }
});
