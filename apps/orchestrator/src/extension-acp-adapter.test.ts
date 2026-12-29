import { StdioJsonRpcTransport, TransportFault, type JsonRpcRecordChannelHandlers } from "@joko/adapter-codex";
import { isAssistantStreamBlock } from "@joko/contracts";
import type { AdapterContext, HostedExecution, TargetDescriptor } from "@joko/core";
import type { PersistedSessionEvent } from "@joko/store";
import { expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AcpContextSnapshots } from "./extension-acp-context.js";
import { AntigravityTaskReceipts } from "./antigravity-task-receipts.js";
import { ACP_ENGINE_KIND, canonicalAcpCwd, ExtensionAcpAdapter, type ExtensionAcpAdapterOptions } from "./extension-acp-adapter.js";
import { ProviderGroupDirectory, type ProviderGroupDirectorySource } from "./provider-group-directory.js";
import { ProviderGroupQuotaReader } from "./provider-group-quota.js";
import { parseExtensionTaskEngines } from "./extension-surface-manifest.js";
import { buildSessionHandoffText, sessionHandoffMessages } from "./session-handoff-text.js";

it("keeps ordinary remote execution and personal configuration isolation as separate inspected declarations", () => {
  const engine = { id: "fixture", name: "Fixture", protocol: "acp", entry: "task.mjs" };
  expect(parseExtensionTaskEngines([engine])).toEqual([engine]);
  expect(parseExtensionTaskEngines([{ ...engine, remoteWorkspace: true }])[0]?.guestWorkspace).toBeUndefined();
  expect(parseExtensionTaskEngines([{ ...engine, remoteWorkspace: true, guestWorkspace: true }])[0]?.guestWorkspace).toBe(true);
  expect(parseExtensionTaskEngines([{ ...engine, remoteWorkspace: true, guestWorkspace: true, hostToolsOnly: true }])[0]?.hostToolsOnly).toBe(true);
  for (const extra of [{ guestWorkspace: true }, { hostToolsOnly: true }, { remoteWorkspace: true, hostToolsOnly: true }, { remoteWorkspace: "yes" }, { remoteWorkspace: true, guestWorkspace: "yes" }]) {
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

function acpLifecycleFixture(permissions?: { readonly agentName?: string; readonly choices: readonly string[] },
  executionKind: "hosted" | "local" = "hosted",
  mcp?: { open: NonNullable<ExtensionAcpAdapterOptions["openLocalMcp"]>; reload: "supported" | "unsupported" | "failed"; noResume?: boolean },
  selection?: (id?: string, value?: string) => object[] | undefined, engine = "engine",
  inputs?: { root: string; resolveFile?: ExtensionAcpAdapterOptions["resolveFile"];
    allowContextSnapshot?: ExtensionAcpAdapterOptions["allowContextSnapshot"];
    beforeWrite?: () => void; image?: boolean; readBlob?: ExtensionAcpAdapterOptions["readBlob"];
    resolveSessionSystemPrompt?: ExtensionAcpAdapterOptions["resolveSessionSystemPrompt"] }) {
  const hosted = executionKind === "hosted";
  let peer!: JsonRpcRecordChannelHandlers;
  let running = false;
  let promptId: number;
  let loadError: object | undefined;
  let mode = permissions?.choices[0];
  let reportMode = true;
  const configOptions = () => permissions === undefined ? [] : [{ id: "mode", category: "mode", type: "select", currentValue: mode,
    options: permissions.choices.map(value => ({ value, name: value })) }];
  const methods: string[] = [];
  const lifetime = new AbortController();
  const root = inputs?.root ?? process.cwd();
  const prompts: unknown[] = [];
  const execution: HostedExecution = { trust: "guest", guestHome: root, providerId: "engine", modelIds: ["default"],
    workspace: { root, platform: "linux", shell: "bash", isGitRepository: false, additionalRoots: [] },
    source: { sessionId: "source", targetId: "project", generation: 1 },
    channel: { endpoint: "http://127.0.0.1:1234/hosted-agent", bearer: "x".repeat(48) }, assertCurrent() {} };
  const emit = vi.fn<AdapterContext["emit"]>(async () => { lifetime.signal.throwIfAborted(); });
  const emitBackground = vi.fn<ExtensionAcpAdapterOptions["emitBackground"]>(async () => { lifetime.signal.throwIfAborted(); });
  const requestInteraction = vi.fn<AdapterContext["requestInteraction"]>(async () => ({ kind: "cancelled" as const }));
  const replies: Array<{ id: number; result: unknown }> = [];
  const context: AdapterContext = { sessionId: "host-owned", generation: 1, signal: lifetime.signal, ...(hosted ? { hostedExecution: execution } : {}),
    target: { id: hosted ? "virtual" : "project", backendId: engine, displayName: "Project", workspaceRoot: root, managed: hosted, trusted: !hosted },
    emit, requestInteraction, artifactCapacityBytes: 1024,
    storeArtifact: async () => { throw new Error("Unexpected artifact"); } };
  const receive = (record: object) => peer.onData(JSON.stringify({ jsonrpc: "2.0", ...record }) + "\n");
  const idle = vi.fn(), cool = vi.fn(), releaseProcess = vi.fn(async () => {}), releaseHosted = vi.fn(async () => {});
  const closeProcess = vi.fn(async () => { running = false; });
  const open = async () => ({ transport: new StdioJsonRpcTransport({ channelFactory: () => ({
    get running() { return running; }, async start(handlers) { peer = handlers; running = true; }, close: closeProcess,
    async write(bytes, admission) {
      const { id, method, params, result } = JSON.parse(bytes.toString("utf8")) as {
        id: number; method?: string; params: { configId?: string; value?: string; prompt?: unknown }; result?: unknown
      };
      if (method === "session/prompt" || method === "_session/steering") inputs?.beforeWrite?.();
      if (await admission?.beforeWrite?.() === false || admission?.finalBeforeWrite?.() === false) return;
      if (method === undefined) { replies.push({ id, result }); return; }
      methods.push(method);
      if (method === "initialize") receive({ id, result: { protocolVersion: 1, agentInfo: { name: permissions?.agentName },
        ...(inputs ? { _meta: { steering: { supported: true } } } : {}),
        ...(mcp ? { _meta: { mcpHotReload: { supported: mcp.reload !== "unsupported" } } } : {}),
        agentCapabilities: { loadSession: !mcp?.noResume, mcpCapabilities: { http: true }, promptCapabilities: { image: inputs?.image } } } });
      else if (method === "_session/set_mcp_servers") receive(mcp?.reload === "failed"
        ? { id, error: { code: -32601, message: "Unsupported" } } : { id, result: {} });
      else if (method === "session/load" && loadError) receive({ id, error: loadError });
      else if (method === "session/new" || method === "session/load") receive({ id, result: { sessionId: "native", configOptions: selection?.() ?? configOptions() } });
      else if (method === "session/prompt") { promptId = id; prompts.push(params.prompt); }
      else if (method === "_session/steering") { prompts.push(params.prompt); receive({ id, result: { outcome: "injected" } }); }
      else if (method === "session/set_config_option") {
        if (selection) return receive({ id, result: { configOptions: selection(params.configId, params.value) } });
        mode = params.value;
        receive({ id, result: reportMode ? { configOptions: configOptions() } : {} });
      }
    }
  }) }), assertCurrent() {}, release: releaseProcess,
    account: { id: "default", providerId: engine, startPrompt: async () => {}, assertCurrent() {}, assertDispatchable() {},
      idle, release() {}, cool, clearRefusedStart: () => false } });
  const sessionCatalogChanged = vi.fn<ExtensionAcpAdapterOptions["sessionCatalogChanged"]>();
  const adapter = new ExtensionAcpAdapter({ id: engine, name: "Engine", generation: 1, approved: () => true,
    remoteWorkspace: () => ({ toolsOnSource: true, isolatedGuests: true }), open, openLocalMcp: mcp?.open,
    ...(hosted ? { hosted: { execution, servers: [], assertModelAllowed() {}, release: releaseHosted } } : {}),
    catalogChanged() {}, sessionCatalogChanged, emitBackground, resolveSessionSystemPrompt: inputs?.resolveSessionSystemPrompt,
    ...(inputs?.allowContextSnapshot && { contextSnapshots: new AcpContextSnapshots(), allowContextSnapshot: inputs.allowContextSnapshot }),
    globalSkillDirs: [], resolveFile: inputs?.resolveFile, readBlob: inputs?.readBlob ?? (async () => new Uint8Array()) });
  const start = () => adapter.createSession({ target: context.target, permissionMode: "ask", fastMode: false }, context);
  const send = (nativeToolAuthorization?: AdapterContext["nativeToolAuthorization"]) =>
    adapter.send({ text: "Run", disposition: "prompt", images: [], files: [], mentions: [] },
      nativeToolAuthorization === undefined ? context : { ...context, nativeToolAuthorization });
  const loseWriter = () => { running = false; };
  const emitExit = () => peer.onExit(new TransportFault("process_exited", "Fixture engine exited."));
  const finish = (stopReason: string, usage?: object) => receive({ id: promptId, result: { stopReason, usage } });
  const receivePromptChunk = (before: object, response: object, after: object) => peer.onData(Buffer.from(
    [before, { id: promptId, ...response }, after].map(record => JSON.stringify({ jsonrpc: "2.0", ...record }) + "\n").join("")
  ));
  return { adapter, context, emit, emitBackground, lifetime, start, send, receive, finish, loseWriter, emitExit, methods, idle, closeProcess, releaseProcess, releaseHosted,
    receivePromptChunk, requestInteraction, replies, prompts, cool, sessionCatalogChanged,
    rejectLoad(error: object) { loadError = error; },
    get mode() { return mode; }, omitModeReceipt: () => { reportMode = false; } };
}

function acpCompactFixture(resolveSessionSystemPrompt?: ExtensionAcpAdapterOptions["resolveSessionSystemPrompt"]) {
  const f = acpLifecycleFixture(undefined, "local", undefined, undefined, "engine", { root: process.cwd(), resolveSessionSystemPrompt });
  const update = (update: object, sessionId = "native") => f.receive({ method: "session/update", params: { sessionId, update } });
  const offer = (names = [" /CoMpAcT "], sessionId?: string) =>
    update({ sessionUpdate: "available_commands_update", availableCommands: names.map(name => ({ name })) }, sessionId);
  const reading = (used: number, size = 1_000_000) => update({ sessionUpdate: "usage_update", used, size });
  const ready = async () => {
    const binding = await f.start();
    offer();
    await f.send();
    reading(120_000);
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit.mock.calls.at(-1)?.[0].type).toBe("done"));
    f.emit.mockClear();
    return binding;
  };
  return { ...f, ready, offer, reading, update };
}

it.each([30_000, 0, 120_000, 140_000, undefined])("isolates native ACP manual compaction output and confirms the measured decrease (%s)", async used => {
  const f = acpCompactFixture();
  try {
    const binding = await f.ready();
    const result = f.adapter.compact(undefined, f.context);
    await vi.waitFor(() => expect(f.prompts[1]).toEqual([{ type: "text", text: "/compact" }]));
    expect(await f.adapter.inspectSession(binding, f.context)).toMatchObject({ compacting: true, streaming: false });
    await expect(f.send()).rejects.toThrow();
    await expect(f.adapter.send({ disposition: "steer", text: "more", images: [], files: [], mentions: [] }, f.context)).rejects.toThrow();
    f.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "private" } });
    f.update({ sessionUpdate: "tool_call", toolCallId: "private", title: "hidden", status: "in_progress" });
    f.receive({ method: "session/request_permission", id: 850, params: { sessionId: "native", options: [] } });
    f.update({ sessionUpdate: "context_compacted" });
    f.update({ sessionUpdate: "usage_update", used: 1, size: 2 }, "other");
    if (used !== undefined) f.reading(used);
    f.reading(-1);
    f.finish("end_turn", { inputTokens: 17, outputTokens: 4 });
    await expect(result).resolves.toBe("compacted");
    const after = used !== undefined && used < 120_000 ? used : undefined;
    const events = f.emit.mock.calls.map(([event]) => event);
    expect(events.map(event => event.type)).toEqual(["compaction", "usage", "compaction"]);
    expect(events[0]).toMatchObject({ state: "started", automatic: false });
    expect(events[1]).toMatchObject({ usage: { totalTokens: 21, nativeAccounting: { tokensComplete: true } } });
    expect(events[2]).toMatchObject({ state: "completed", automatic: false, reason: "manual", tokensBefore: 120_000 });
    expect(events[2]).toHaveProperty("compactionId", (events[0] as { compactionId: string }).compactionId);
    if (after === undefined) expect(events[2]).not.toHaveProperty("tokensAfter");
    else expect(events[2]).toHaveProperty("tokensAfter", after);
    expect(await f.adapter.inspectSession(binding, f.context)).toMatchObject({
      streaming: false, compacting: false, usage: { contextTokens: after ?? 120_000, contextWindow: 1_000_000 }
    });
    expect(f.requestInteraction).not.toHaveBeenCalled();
    expect(f.replies).toContainEqual({ id: 850, result: { outcome: { outcome: "cancelled" } } });
    expect(f.emitBackground).not.toHaveBeenCalled();
  } finally { await f.adapter.dispose(); }
});

it("negotiates native ACP manual compaction only with the current session, including withdrawal and late offers", async () => {
  const f = acpCompactFixture();
  try {
    const binding = await f.start();
    f.offer(["compact"], "unrelated");
    const fresh = f.adapter.compact(undefined, f.context);
    f.offer();
    await expect(fresh).resolves.toBe("noop");
    expect(f.sessionCatalogChanged).toHaveBeenLastCalledWith(f.context.sessionId, binding, expect.any(Array), true);
    await expect(f.adapter.compact("keep this", f.context)).rejects.toThrow();
    expect(f.prompts).toEqual([]);
    await f.send();
    await expect(f.adapter.compact(undefined, f.context)).rejects.toThrow();
    f.finish("end_turn");
    f.offer(["compact-all"]);
    await vi.waitFor(() => expect(f.sessionCatalogChanged).toHaveBeenLastCalledWith(f.context.sessionId, binding, expect.any(Array), false));
    await expect(f.adapter.compact(undefined, f.context)).rejects.toThrow();
    expect(f.methods.filter(method => method === "session/prompt")).toHaveLength(1);
  } finally { await f.adapter.dispose(); }
});

it.each(["refusal", "cancelled", "max_tokens", "timeout"])("keeps the original reading and releases native ACP manual compaction after %s", async reason => {
  const f = acpCompactFixture();
  try {
    const binding = await f.ready();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const result = f.adapter.compact(undefined, f.context);
    const rejected = expect(result).rejects.toMatchObject({ publicError: {
      code: reason === "timeout" ? "ACP_COMPACTION_TIMEOUT" : "ACP_COMPACTION_FAILED"
    } });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.prompts[1]).toEqual([{ type: "text", text: "/compact" }]);
    f.reading(12);
    if (reason === "timeout") {
      await vi.advanceTimersByTimeAsync(600_000);
      expect(f.methods.filter(method => method === "session/cancel")).toHaveLength(1);
    }
    f.finish(reason === "timeout" ? "end_turn" : reason, { inputTokens: 2, outputTokens: 1 });
    await rejected;
    expect(f.emit.mock.calls.map(([event]) => event.type === "compaction" ? event.state : event.type))
      .toEqual(["started", "usage", reason === "cancelled" ? "aborted" : "failed"]);
    expect(await f.adapter.inspectSession(binding, f.context)).toMatchObject({ compacting: false, usage: { contextTokens: 120_000 } });
    vi.useRealTimers();
    await f.send();
    expect(f.prompts[2]).toEqual([{ type: "text", text: "Run" }]);
    f.finish("end_turn");
  } finally { vi.useRealTimers(); await f.adapter.dispose(); }
});

it("rechecks native ACP manual compaction authority at the final write and times out an unreported command list", async () => {
  let allowed = true;
  const f = acpLifecycleFixture(undefined, "local", undefined, undefined, "engine", {
    root: process.cwd(), beforeWrite: () => { allowed = false; }
  });
  try {
    const binding = await f.start();
    await f.adapter.closeSession(binding, f.context);
    await f.adapter.resumeSession(binding, f.context);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const unsupported = expect(f.adapter.compact(undefined, f.context)).rejects.toThrow("context.compact");
    f.receive({ method: "session/update", params: { sessionId: "foreign", update: {
      sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] } } });
    await vi.advanceTimersByTimeAsync(3_000);
    await unsupported;
    f.receive({ method: "session/update", params: { sessionId: "native", update: {
      sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] } } });
    await expect(f.adapter.compact(undefined, f.context, {
      assertCurrent() { if (!allowed) throw new Error("Permission withdrawn"); }
    })).rejects.toThrow();
    expect(allowed).toBe(false);
    expect(f.prompts).toEqual([]);
    expect(await f.adapter.inspectSession(binding, f.context)).toMatchObject({ compacting: false });
  } finally { vi.useRealTimers(); await f.adapter.dispose(); }
});

it("does not infer a native ACP manual compaction baseline from the first reading after a cold resume", async () => {
  const f = acpCompactFixture();
  try {
    const binding = await f.start();
    await f.adapter.closeSession(binding, f.context);
    await f.adapter.resumeSession(binding, f.context);
    f.offer();
    const result = f.adapter.compact(undefined, f.context);
    await vi.waitFor(() => expect(f.prompts).toHaveLength(1));
    f.reading(900);
    f.finish("end_turn");
    await expect(result).resolves.toBe("compacted");
    const last = f.emit.mock.calls.at(-1)?.[0];
    expect(last).toMatchObject({ state: "completed" });
    expect(last).not.toHaveProperty("tokensBefore");
    expect(last).not.toHaveProperty("tokensAfter");
    expect((await f.adapter.inspectSession(binding, f.context)).usage?.contextTokens).toBeUndefined();
  } finally { await f.adapter.dispose(); }
});

it.each(["drop", "explicit", "background"] as const)(
  "refreshes the original ACP briefing once after an automatic compaction (%s)", async mode => {
    const refresh = vi.fn().mockResolvedValueOnce("Initial notes").mockResolvedValue("Updated notes");
    const f = acpCompactFixture(refresh);
    try {
      await f.ready();
      f.update({ sessionUpdate: "context_compacted" }, "different-session");
      await f.send();
      expect(f.prompts[1]).toEqual([{ type: "text", text: "Run" }]);
      if (mode === "drop") f.reading(66_000);
      if (mode === "explicit") f.update({ sessionUpdate: "usage_update", size: 1_000_000, used: 100_000, _meta: { compacted: true } });
      if (mode !== "background") f.update({ sessionUpdate: "context_compacted" });
      f.finish("end_turn");
      await vi.waitFor(() => expect(f.emit.mock.calls.at(-1)?.[0].type).toBe("done"));
      if (mode === "background") f.update({ sessionUpdate: "context_compacted" });
      const events = mode === "background" ? () => f.emitBackground.mock.calls.map(args => args[2])
        : () => f.emit.mock.calls.map(args => args[0]);
      await vi.waitFor(() => expect(events().filter(event => event.type === "compaction")).toHaveLength(1));
      const boundary = events().find(event => event.type === "compaction")!;
      expect(boundary).toMatchObject({ automatic: true, reason: "auto", tokensBefore: 120_000 });
      if (mode === "background") expect(boundary).not.toHaveProperty("tokensAfter");
      else expect(boundary.tokensAfter).toBe(mode === "drop" ? 66_000 : 100_000);
      expect(refresh).toHaveBeenCalledTimes(1);
      f.emit.mockClear();
      await f.send();
      expect(f.prompts[2]).toEqual([{ type: "text", text: "Updated notes" }, { type: "text", text: "Run" }]);
      f.reading(60_000);
      f.finish("end_turn");
      await vi.waitFor(() => expect(f.emit.mock.calls.at(-1)?.[0].type).toBe("done"));
      await f.send();
      expect(f.prompts[3]).toEqual([{ type: "text", text: "Run" }]);
      expect(refresh).toHaveBeenCalledTimes(2);
      f.finish("end_turn");
    } finally { await f.adapter.dispose(); }
  });

it("rechecks local memory authority at write and preserves a rejected ACP briefing refresh", async () => {
  let allowed = true, writes = 0;
  const f = acpLifecycleFixture(undefined, "local", undefined, undefined, "engine", {
    root: process.cwd(), allowContextSnapshot: () => allowed, beforeWrite: () => { if (++writes === 2) allowed = false; }
  });
  const send = (ordinaryMemoryPrompt: string) => f.adapter.send({
    text: "Next", disposition: "prompt", images: [], files: [], mentions: []
  }, { ...f.context, ordinaryMemoryPrompt });
  try {
    await f.start();
    await f.send();
    f.receive({ method: "session/update", params: { sessionId: "native", update: { sessionUpdate: "context_compacted" } } });
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit.mock.calls.at(-1)?.[0].type).toBe("done"));
    await expect(send("Revoked notes")).rejects.toThrow();
    expect(allowed).toBe(false);
    expect(f.prompts).toHaveLength(1);
    allowed = true;
    await send("Current notes");
    expect(f.prompts[1]).toEqual([{ type: "text", text: "Current notes" }, { type: "text", text: "Next" }]);
    f.finish("end_turn");
  } finally { await f.adapter.dispose(); }
});

it("keeps a second automatic compaction pending while resolving an ACP briefing", async () => {
  const refresh = vi.fn().mockResolvedValueOnce("Initial notes");
  const f = acpCompactFixture(refresh);
  refresh.mockImplementationOnce(async () => {
    f.reading(90_000);
    f.reading(40_000);
    await vi.waitFor(() => expect(f.emitBackground.mock.calls.some(([, , event]) => event.type === "compaction")).toBe(true));
    return "First refresh";
  }).mockResolvedValue("Second refresh");
  try {
    await f.ready();
    await f.send();
    f.reading(60_000);
    for (const notes of ["First refresh", "Second refresh"]) {
      f.finish("end_turn");
      await vi.waitFor(() => expect(f.emit.mock.calls.at(-1)?.[0].type).toBe("done"));
      f.emit.mockClear();
      await f.send();
      expect(f.prompts.at(-1)).toEqual([{ type: "text", text: notes }, { type: "text", text: "Run" }]);
    }
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit.mock.calls.at(-1)?.[0].type).toBe("done"));
    await f.send();
    expect(f.prompts.at(-1)).toEqual([{ type: "text", text: "Run" }]);
    expect(refresh).toHaveBeenCalledTimes(3);
    f.finish("end_turn");
  } finally { await f.adapter.dispose(); }
});

it("refreshes the approved briefing once on the next prompt after native ACP manual compaction", async () => {
  const refresh = vi.fn().mockResolvedValueOnce("Initial notes").mockResolvedValue("Updated notes");
  const f = acpCompactFixture(refresh);
  try {
    await f.ready();
    expect(f.prompts[0]).toEqual([{ type: "text", text: "Initial notes" }, { type: "text", text: "Run" }]);
    const result = f.adapter.compact(undefined, f.context);
    await vi.waitFor(() => expect(f.prompts).toHaveLength(2));
    f.reading(30_000);
    f.finish("end_turn");
    await result;
    await f.send();
    expect(f.prompts[2]).toEqual([{ type: "text", text: "Updated notes" }, { type: "text", text: "Run" }]);
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit.mock.calls.at(-1)?.[0].type).toBe("done"));
    await f.send();
    expect(f.prompts[3]).toEqual([{ type: "text", text: "Run" }]);
    expect(refresh).toHaveBeenCalledTimes(2);
    f.finish("end_turn");
  } finally { await f.adapter.dispose(); }
});

it.each([false, true])("uses negotiated image input on ACP prompts and steering without disclosing storage paths (image=%s)", async image => {
  const data = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const readBlob = vi.fn(async () => data);
  const f = acpLifecycleFixture(undefined, "local", undefined, undefined, "engine", { root: process.cwd(), image, readBlob });
  const blob = { id: "private-id", sha256: createHash("sha256").update(data).digest("hex"), byteLength: data.length,
    fileName: "D:\\private\\secret\\photo\n\"sample.png", mimeType: "image/jpeg" };
  try {
    await f.start();
    const descriptor = await f.adapter.describe();
    expect(descriptor.capabilities.get("input.image")?.supported).toBe(image);
    expect(descriptor.capabilities.get("input.image_metadata")?.supported).toBe(!image);
    expect(descriptor.models[0]?.supportsImages).toBe(image);
    for (const disposition of ["prompt", "steer"] as const) {
      await f.adapter.send({ disposition, text: "", images: [{ blob }], mentions: [], files: [] }, f.context);
    }
    expect(readBlob).toHaveBeenCalledTimes(image ? 2 : 0);
    expect(f.prompts).toHaveLength(2);
    for (const prompt of f.prompts) {
      expect(JSON.stringify(prompt)).not.toMatch(/private|secret|file:|D:/u);
      if (image) expect(prompt).toEqual([{ type: "image", data: data.toString("base64"), mimeType: "image/png" }]);
      else expect(prompt).toEqual([{ type: "text", text: expect.stringContaining(JSON.stringify({ name: 'photo"sample.png', mimeType: "image/jpeg" })) }]);
    }
    f.finish("end_turn");
  } finally { await f.adapter.dispose(); }
});

it("keeps an oversized or mismatched ACP image out of a negotiated native prompt", async () => {
  const readBlob = vi.fn(async () => new Uint8Array([0x42]));
  const f = acpLifecycleFixture(undefined, "local", undefined, undefined, "engine", { root: process.cwd(), image: true, readBlob });
  try {
    await f.start();
    for (const byteLength of [9 * 1024 * 1024, 1]) {
      const blob = { id: "wrong", byteLength, mimeType: "image/png", sha256: "0".repeat(64) };
      await expect(f.adapter.send({ disposition: "prompt", text: "read", images: [{ blob }], files: [], mentions: [] }, f.context))
        .rejects.toMatchObject({ publicError: { code: "ACP_IMAGE_UNAVAILABLE" } });
    }
    expect(readBlob).toHaveBeenCalledTimes(1);
    expect(f.prompts).toEqual([]);
  } finally { await f.adapter.dispose(); }
});

it("sends authorized ACP file and workspace resource links on both prompt and steering", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "acp-input-")));
  const folder = join(root, "docs #1"), path = join(folder, "ab c%.md"), artifact = join(root, "object");
  mkdirSync(folder);
  writeFileSync(path, "abc");
  writeFileSync(artifact, "abc");
  const blob = { id: "original", sha256: createHash("sha256").update("abc").digest("hex"), byteLength: 3, mimeType: "text/plain" };
  const f = acpLifecycleFixture(undefined, "local", undefined, undefined, "engine", { root,
    resolveFile: async () => ({ path: artifact, fileName: "report.txt" }) });
  const input = { text: "Read", images: [], files: [{ blob }], mentions: [
    { kind: "workspace_file" as const, label: "ab c%.md", reference: "docs #1/ab c%.md", lineRange: { startLine: 1, endLine: 2 } },
    { kind: "workspace_directory" as const, label: "docs #1", reference: "docs #1" }
  ] };
  try {
    await f.start();
    const caps = (await f.adapter.describe()).capabilities;
    expect(caps.get("input.mention")?.options).toEqual(expect.arrayContaining(["workspace_file", "workspace_line_range", "workspace_directory_local"]));
    expect(caps.get("input.file")?.supported).toBe(true);
    for (const disposition of ["prompt", "steer"] as const) await f.adapter.send({ ...input, disposition }, f.context);
    expect(f.prompts).toHaveLength(2);
    for (const prompt of f.prompts) expect(prompt).toEqual([
      { type: "text", text: expect.stringContaining("docs #1/ab c%.md (lines 1-2)") },
      { type: "resource_link", uri: pathToFileURL(artifact).href, name: "report.txt", mimeType: "text/plain" },
      { type: "resource_link", uri: pathToFileURL(path).href, name: "ab c%.md" },
      { type: "resource_link", uri: pathToFileURL(folder).href, name: "docs #1" }
    ]);
    f.finish("end_turn");
  } finally { await f.adapter.dispose(); rmSync(root, { recursive: true, force: true }); }
});

it.each(["escape", "junction", "kind", "retarget", "changed", "mismatch", "hosted"] as const)(
  "keeps %s ACP resources out of the native prompt", async scenario => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "acp-guard-")));
    const root = join(base, "workspace"), path = join(root, "file");
    mkdirSync(root);
    writeFileSync(path, "abc");
    writeFileSync(join(base, "elsewhere"), "abc");
    if (scenario === "junction") symlinkSync(base, join(root, "outside"), "junction");
    const resolveFile = vi.fn(async () => ({ path }));
    const f = acpLifecycleFixture(undefined, scenario === "hosted" ? "hosted" : "local", undefined, undefined, "engine", {
      root, resolveFile, beforeWrite: () => { if (scenario === "changed") { renameSync(path, path + ".old"); writeFileSync(path, "abc"); } }
    });
    try {
      await f.start();
      const file = scenario === "hosted" || scenario === "mismatch";
      const reference = scenario === "escape" ? "../elsewhere" : scenario === "junction" ? "outside/elsewhere" : "file";
      const context = scenario === "retarget" ? { ...f.context, target: { ...f.context.target, workspaceRoot: base } } : f.context;
      await expect(f.adapter.send({ text: "Read", images: [], disposition: "prompt",
        files: file ? [{ blob: { id: "a", sha256: "0".repeat(64), byteLength: 3, mimeType: "text/plain" } }] : [],
        mentions: file ? [] : [{ kind: scenario === "kind" ? "workspace_directory" : "workspace_file", label: "a",
          reference: scenario === "retarget" ? "elsewhere" : reference }]
      }, context)).rejects.toThrow();
      if (scenario !== "mismatch") expect(resolveFile).not.toHaveBeenCalled();
      expect(f.prompts).toEqual([]);
    } finally { await f.adapter.dispose(); rmSync(base, { recursive: true, force: true }); }
  });

it.each(["switch", "manual", "engine", "sparse", "load"] as const)("keeps only an observed ACP model default across %s", async mode => {
  let model = "alpha", effort = "high";
  const options = (id?: string, value?: string) => {
    if (id === "reasoning_effort") effort = value!;
    if (id === "model") {
      model = value!;
      if (mode === "sparse") return undefined;
      effort = model === "alpha" ? "low" : "medium";
    }
    return [{ id: "model", type: "select", currentValue: model, options: ["alpha", "beta"].map(value => ({ value, name: value })) },
      { id: "reasoning_effort", type: "select", currentValue: effort, options: ["low", "medium", "high"].map(value => ({ value, name: value })) }];
  };
  const f = acpLifecycleFixture(undefined, "local", undefined, options);
  try {
    const binding = await f.start();
    const selected = () => f.adapter.sessionModels(f.context.sessionId, binding)?.find(row => row.modelId === model);
    const report = (value: string) => {
      effort = value;
      f.receive({ method: "session/update", params: { sessionId: "native", update: {
        sessionUpdate: "config_option_update", configOptions: options() } } });
    };
    expect(selected()).toMatchObject({ defaultEffort: "high", thinkingLevels: ["low", "medium", "high"] });
    expect((await f.adapter.describe()).models.find(row => row.modelId === "alpha")?.defaultEffort).toBe("high");
    await f.adapter.setEffort("high", f.context);
    expect(f.methods).not.toContain("session/set_config_option");
    if (mode === "load") {
      await f.adapter.closeSession(binding, f.context);
      effort = "low";
      expect((await f.adapter.resumeSession(binding, f.context)).effort).toBe("low");
      expect(selected()?.defaultEffort).toBeUndefined();
      expect(selected()?.defaultEffortUnknown).toBe(true);
    }
    if (mode === "manual") await f.adapter.setEffort("low", f.context);
    if (mode === "engine") {
      report("low");
      await vi.waitFor(async () => expect((await f.adapter.inspectSession(binding, f.context)).effort).toBe("low"));
    }
    if (mode !== "load") expect(selected()?.defaultEffort).toBe("high");
    const next = await f.adapter.setModel("engine", "beta", f.context);
    expect(next).toEqual(selected());
    if (mode !== "switch") {
      expect(next.defaultEffort).toBeUndefined();
      expect(next.defaultEffortUnknown).toBe(true);
    }
    if (mode === "sparse") report("medium");
    if (mode === "switch" || mode === "sparse") {
      await vi.waitFor(() => expect(selected()?.defaultEffort).toBe("medium"));
      expect(selected()?.defaultEffortUnknown).toBeUndefined();
    }
  } finally { await f.adapter.dispose(); }
});

it.each([
  { name: "separate thoughts", fields: { thoughtTokens: 7, totalTokens: 127 }, input: 70 },
  { name: "reasoning alias", fields: { reasoningTokens: 7, totalTokens: 127 }, input: 70 },
  { name: "explicit zero wins over the alias", fields: { thoughtTokens: 0, reasoningTokens: 7, totalTokens: 127 }, input: 100 },
  { name: "adjacent total", fields: { thoughtTokens: 7, totalTokens: 128 }, input: 100 },
  { name: "unknown total", fields: { thoughtTokens: 7 }, input: 100 },
  { name: "non-numeric thought count", fields: { thoughtTokens: "7", totalTokens: 127 }, input: 100 },
  { name: "ordinary inclusive total", fields: { thoughtTokens: 7, totalTokens: 120 }, input: 70 },
  { name: "no cache", fields: { cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 7, totalTokens: 127 }, input: 100 },
  { name: "negative uncached input", fields: { cachedReadTokens: 101, thoughtTokens: 7, totalTokens: 127 }, input: undefined }
])("accounts for overlapping ACP prompt cache exactly once: $name", async ({ fields, input }) => {
  const f = acpLifecycleFixture(undefined, "local");
  try {
    await f.start();
    await f.send();
    const usage = { inputTokens: 100, outputTokens: 20, cachedReadTokens: 25, cachedWriteTokens: 5, ...fields };
    const text = (sessionId: string) => ({ method: "session/update", params: { sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } } } });
    f.receivePromptChunk(text("native"), { result: { stopReason: "end_turn", usage } }, text("foreign"));
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    const events = f.emit.mock.calls.map(([event]) => event);
    const receipts = events.filter(event => event.type === "usage");
    const complete = events.find(event => event.type === "message_complete");
    expect(complete).toMatchObject({ role: "assistant", stopReason: "end_turn" });
    if (input === undefined) {
      expect(receipts).toEqual([]);
      expect(complete?.usage).toBeUndefined();
      return;
    }
    expect(receipts).toEqual([{ type: "usage", usage: {
      inputTokens: input, outputTokens: 20, cacheReadTokens: usage.cachedReadTokens, cacheWriteTokens: usage.cachedWriteTokens,
      totalTokens: input + usage.cachedReadTokens + usage.cachedWriteTokens + 20, cost: 0,
      nativeAccounting: { sourceId: expect.stringMatching(/^acp-prompt:/u), tokensComplete: true, costComplete: false, costEstimated: false }
    } }]);
    expect(complete?.usage).toEqual(receipts[0]!.usage);
  } finally { await f.adapter.dispose(); }
});

it("marks only an admitted ACP prompt's own text segments for completion replacement", async () => {
  const f = acpLifecycleFixture(undefined, "local");
  const chunk = (text: string, sessionUpdate = "agent_message_chunk") => ({ method: "session/update", params: {
    sessionId: "native", update: { sessionUpdate, messageId: "engine-supplied", content: { type: "text", text } }
  } });
  try {
    await f.start();
    await f.adapter.send({ text: "Run", disposition: "prompt", images: [], files: [], mentions: [] },
      { ...f.context, inputQueueItemId: "queue-1", inputAttemptId: "attempt-1" });
    f.receive(chunk("First "));
    f.receive(chunk("answer"));
    f.receive(chunk("Thinking", "agent_thought_chunk"));
    f.receive(chunk("Second"));
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    const events = f.emit.mock.calls.map(([event]) => event);
    const ids = events.flatMap(event => event.type === "text_delta" ? [event.blockId] : []);
    expect(ids).toHaveLength(3);
    expect(ids.every(isAssistantStreamBlock)).toBe(true);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(events.flatMap(event => event.type === "thinking_delta" ? [isAssistantStreamBlock(event.blockId)] : [])).toEqual([false, false]);
    expect(events.map(event => event.type)).toEqual([
      "text_delta", "text_delta", "message_complete", "thinking_delta", "thinking_delta", "text_delta", "message_complete", "done"
    ]);
    expect(events.filter(event => event.type === "message_complete")).toMatchObject([
      { blocks: [{ kind: "text", text: "First answer" }] },
      { blocks: [{ kind: "thinking", text: "Thinking" }, { kind: "text", text: "Second" }] }
    ]);
    f.emit.mockClear();
    await f.send();
    f.receive(chunk("No attempt"));
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    expect(f.emit.mock.calls.flatMap(([event]) => event.type === "text_delta" ? [isAssistantStreamBlock(event.blockId)] : [])).toEqual([false]);
  } finally { await f.adapter.dispose(); }
});

it("adopts each ACP thinking phase only from the same foreground prompt's locally issued deltas", async () => {
  const f = acpLifecycleFixture(undefined, "local");
  const thought = (text: string, sessionId = "native") => f.receive({ method: "session/update", params: { sessionId,
    update: { sessionUpdate: "agent_thought_chunk", messageId: "engine-id", content: { type: "text", text } } } });
  try {
    await f.start();
    await f.adapter.send({ text: "Run", disposition: "prompt", images: [], files: [], mentions: [] },
      { ...f.context, inputQueueItemId: "queue-1", inputAttemptId: "attempt-1" });
    thought("First ");
    thought("ignored", "foreign");
    thought("phase");
    f.receive({ method: "session/update", params: { sessionId: "native",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Report" } } } });
    thought("Next phase");
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    const events = f.emit.mock.calls.map(([event]) => event);
    const ids = events.flatMap(event => event.type === "thinking_delta" && !event.final ? [event.blockId] : []);
    expect(ids).toHaveLength(3);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(ids).not.toContain("engine-id");
    const finals = events.filter(event => event.type === "thinking_delta" && event.final);
    expect(finals).toMatchObject([{ blockId: ids[0], delta: "", finalText: "First phase", durationMs: expect.any(Number) }]);
    expect(events.filter(event => event.type === "message_complete")).toMatchObject([
      { blocks: [{ kind: "thinking", text: "First phase", streamBlockId: ids[0], durationMs: expect.any(Number) }, { kind: "text", text: "Report" }] },
      { blocks: [{ kind: "thinking", text: "Next phase", streamBlockId: ids[2], durationMs: expect.any(Number) }], stopReason: "end_turn" }
    ]);
    f.emit.mockClear();
    await f.send();
    thought("No attempt");
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    const completion = f.emit.mock.calls.map(([event]) => event).find(event => event.type === "message_complete");
    expect(completion?.blocks).toEqual([{ kind: "thinking", text: "No attempt", redacted: false }]);
    expect(f.emitBackground).not.toHaveBeenCalled();
  } finally { await f.adapter.dispose(); }
});

const taskSource = "002e8b6a-fdcf-48df-a2bb-330875e51695/task-28";
const taskReceipt = [
  "user", "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
  "", "<SYSTEM_MESSAGE>", "[Message]", "timestamp=2026-10-24T11:24:44.009Z", "sender=" + taskSource,
  "priority=MESSAGE_PRIORITY_HIGH", 'content=Task id "' + taskSource + '" finished.',
  "private command output", "noise </SYSTEM_MESSAGE>", "</SYSTEM_MESSAGE> extra", "</SYSTEM_MESSAGE>"
].join("\n");

it("filters matching Antigravity receipts at every split without losing surrounding text or fenced samples", () => {
  const input = "Waiting\n" + taskReceipt + "\nDone";
  for (let i = 0; i <= input.length; i++) {
    const stream = new AntigravityTaskReceipts();
    expect(stream.push(input.slice(0, i)) + stream.push(input.slice(i)) + stream.flush(true)).toBe("Waiting\nDone");
  }
  const samples = [taskReceipt.replace('task-28"', 'task-33"'), taskReceipt.replace("finished", "finishedEarly"),
    taskReceipt.slice(0, taskReceipt.indexOf("priority")), "user\nThe following", "user\nordinary",
    taskReceipt.replace(/^/gmu, "> "), "````text\n" + taskReceipt + "\n```\n" + taskReceipt + "\n````\n"];
  for (const sample of samples) {
    const stream = new AntigravityTaskReceipts();
    expect([...sample].map(char => stream.push(char)).join("") + stream.flush(true)).toBe(sample);
  }
  const stream = new AntigravityTaskReceipts();
  for (const status of ["failed", "was cancelled", "was canceled"]) {
    const line = taskReceipt.slice(5).replace("finished", status).replaceAll("\n", "\r\n") + "\r\n";
    expect([...line].map(char => stream.push(char)).join("")).toBe("");
  }
  expect(stream.push("Next")).toBe("Next");
});

it.each(["antigravity", "engine"])("owns receipt filtering at the original ACP message and provider (%s)", async engine => {
  const f = acpLifecycleFixture(undefined, "local", undefined, undefined, engine);
  const update = (patch: object) => f.receive({ method: "session/update", params: { sessionId: "native", update: patch } });
  const chunk = (text: string, messageId: string) => update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
  try {
    await f.start();
    await f.adapter.send({ text: "Run", disposition: "prompt", images: [], files: [], mentions: [] },
      { ...f.context, inputQueueItemId: "queue-1", inputAttemptId: "attempt-1" });
    chunk("user", "first");
    update({ sessionUpdate: "tool_call", toolCallId: "job", title: "Test", status: "in_progress" });
    const split = taskReceipt.indexOf("private");
    chunk(taskReceipt.slice(0, split), "notice");
    update({ sessionUpdate: "plan", entries: [{ content: "Check" }] });
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
    update({ sessionUpdate: "tool_call_update", toolCallId: "job", status: "completed" });
    chunk(taskReceipt.slice(split) + "\nDone", "notice");
    chunk(taskReceipt.slice(0, split), "truncated");
    chunk("After", "next");
    chunk("user\nThe following", "partial");
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    const events = f.emit.mock.calls.map(([event]) => event);
    const body = engine === "antigravity" ? "Done" : taskReceipt + "\nDone" + taskReceipt.slice(0, split);
    const expected = "user" + body + "Afteruser\nThe following";
    expect(events.flatMap(event => event.type === "text_delta" ? [event.delta] : []).join("")).toBe(expected);
    expect(events.flatMap(event => event.type === "message_complete" ? event.blocks : [])
      .flatMap(block => block.kind === "text" ? [block.text] : []).join("")).toBe(expected);
    expect(events.filter(event => event.type === "tool_result" && !event.isError)).toHaveLength(2);
    if (engine === "antigravity") expect(JSON.stringify(events)).not.toContain("private command");
    chunk(taskReceipt + "\nBackground", "idle");
    update({ sessionUpdate: "tool_call", toolCallId: "other", title: "Next", status: "completed" });
    await vi.waitFor(() => expect(f.emitBackground.mock.calls.at(-1)?.[2]).toMatchObject({ type: "tool_result", callId: "other" }));
    expect(f.emitBackground.mock.calls[0]?.[2]).toMatchObject({ type: "text_delta",
      delta: engine === "antigravity" ? "Background" : taskReceipt + "\nBackground" });
  } finally { await f.adapter.dispose(); }
});

it("closes only distinct known ACP message IDs before the one prompt settlement", async () => {
  const f = acpLifecycleFixture(undefined, "local");
  const chunk = (text: string, messageId?: unknown, sessionId = "native") => ({ method: "session/update", params: {
    sessionId, update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } }
  } });
  try {
    await f.start();
    await f.adapter.send({ text: "Run", disposition: "prompt", images: [], files: [], mentions: [] },
      { ...f.context, inputQueueItemId: "queue-1", inputAttemptId: "attempt-1" });
    f.receive(chunk("First", "engine-first"));
    f.receive(chunk(" ", "engine-first"));
    f.receive(chunk("re"));
    f.receive(chunk("ply", "invalid\nidentifier"));
    f.receive(chunk(".", { id: "fake" }));
    f.receive(chunk("Ignored", "wrong", "foreign"));
    f.receivePromptChunk(chunk("Second.", "engine-last"),
      { result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 4 } } }, chunk("Ignored", "after", "foreign"));
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    const events = f.emit.mock.calls.map(([event]) => event);
    const ids = events.flatMap(event => event.type === "text_delta" ? [event.blockId] : []);
    expect(new Set(ids.slice(0, 5)).size).toBe(1);
    expect(ids[5]).not.toBe(ids[0]);
    expect(ids.every(isAssistantStreamBlock)).toBe(true);
    expect(events.map(event => event.type)).toEqual([
      "text_delta", "text_delta", "text_delta", "text_delta", "text_delta", "message_complete",
      "text_delta", "usage", "message_complete", "done"
    ]);
    expect(events[5]).toEqual({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "First reply." }], nativeHistory: {} });
    expect(events[8]).toMatchObject({ blocks: [{ kind: "text", text: "Second." }], stopReason: "end_turn",
      usage: { totalTokens: 14, nativeAccounting: { sourceId: "acp-prompt:attempt-1" } } });
    expect(f.emitBackground).not.toHaveBeenCalled();
  } finally { await f.adapter.dispose(); }
});

it.each(["supported", "unsupported", "failed", "failed without resume"] as const)(
  "refreshes an effective local MCP change once before dispatch with reload %s", async scenario => {
    let revision = "original";
    type Open = NonNullable<ExtensionAcpAdapterOptions["openLocalMcp"]>;
    const candidates: Array<{ input: Parameters<Open>[0]; release: ReturnType<typeof vi.fn> }> = [];
    const open: Open = async (input, previous) => {
      if (previous === revision) return undefined;
      const release = vi.fn(async () => {});
      candidates.push({ input, release });
      return { fingerprint: revision, servers: [{ type: "http", name: revision, url: "http://127.0.0.1:8900", headers: [] }],
        assertCurrent: input.assertSessionCurrent, release };
    };
    const f = acpLifecycleFixture(undefined, "local", { open, reload: scenario === "failed without resume" ? "failed" : scenario,
      noResume: scenario === "failed without resume" });
    const send = () => f.adapter.send({ text: "Run", disposition: "prompt", images: [], files: [], mentions: [] },
      { ...f.context, inputQueueItemId: "queue", inputAttemptId: "attempt" });
    try {
      await f.start();
      expect(candidates[0]!.input).toMatchObject({ sessionId: f.context.sessionId, targetId: "project", generation: 1 });
      expect(() => candidates[0]!.input.beginToolCall()).toThrow();
      await send();
      const firstCall = candidates[0]!.input.beginToolCall();
      firstCall.assertCurrent();
      firstCall.release();
      f.finish("end_turn");
      await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
      expect(() => firstCall.assertCurrent()).toThrow();
      expect(candidates).toHaveLength(1);
      expect(f.methods).not.toContain("_session/set_mcp_servers");
      revision = "updated";
      await send();
      const resumed = scenario === "unsupported" || scenario === "failed";
      const changed = scenario !== "failed without resume";
      expect(f.methods.filter(m => m === "_session/set_mcp_servers")).toHaveLength(scenario === "unsupported" ? 0 : 1);
      expect(f.methods.filter(m => m === "session/load")).toHaveLength(resumed ? 1 : 0);
      expect(f.methods.filter(m => m === "session/new")).toHaveLength(1);
      expect(f.methods.filter(m => m === "session/prompt")).toHaveLength(2);
      expect(candidates[0]!.release).toHaveBeenCalledTimes(changed ? 1 : 0);
      expect(candidates[1]!.release).toHaveBeenCalledTimes(scenario === "supported" ? 0 : 1);
      if (changed) expect(() => candidates[0]!.input.beginToolCall()).toThrow();
      const active = changed ? candidates.at(-1)! : candidates[0]!;
      const liveCall = active.input.beginToolCall();
      liveCall.assertCurrent();
      liveCall.release();
      f.finish("end_turn");
    } finally { await f.adapter.dispose(); }
    for (const candidate of candidates) expect(candidate.release).toHaveBeenCalledOnce();
  }
);

it("does not replace tools underneath an active child or inject local routes into a hosted workspace", async () => {
  let revision = "original";
  const open = vi.fn<NonNullable<ExtensionAcpAdapterOptions["openLocalMcp"]>>(async (input, previous) => previous === revision ? undefined : {
    fingerprint: revision, servers: [], assertCurrent: input.assertSessionCurrent, release: async () => {}
  });
  const hosted = acpLifecycleFixture(undefined, "hosted", { open, reload: "supported" });
  try { await hosted.start(); expect(open).not.toHaveBeenCalled(); }
  finally { await hosted.adapter.dispose(); }
  const f = acpLifecycleFixture(undefined, "local", { open, reload: "supported" });
  try {
    await f.start();
    await f.send();
    f.receive({ method: "session/update", params: { sessionId: "native", update: {
      sessionUpdate: "subagent_update", sessionId: "child", state: { state: "running" }
    } } });
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    revision = "updated";
    await f.send();
    expect(open).toHaveBeenCalledTimes(2);
    expect(f.methods).not.toContain("_session/set_mcp_servers");
    f.finish("end_turn");
  } finally { await f.adapter.dispose(); }
});

it("keeps settled ACP tools closed across a long session and late background progress", async () => {
  const f = acpLifecycleFixture(undefined, "local");
  const tool = (id: string, status = "completed", sessionUpdate = "tool_call") => f.receive({
    method: "session/update", params: { sessionId: "native", update: {
      sessionUpdate, status, toolCallId: id, title: "Check", rawInput: { id }
    } }
  });
  try {
    await f.start();
    await f.send();
    for (let i = 0; i < 4097; i++) {
      tool("call-" + i);
      if (i % 64 === 63) await new Promise<void>(resolve => setImmediate(resolve));
    }
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit.mock.calls.at(-1)?.[0]).toEqual({ type: "done", outcome: "completed" }), { timeout: 10_000 });
    expect(f.emit.mock.calls.filter(([event]) => event.type === "tool_result")).toHaveLength(4097);
    tool("call-0", "in_progress", "tool_call_update");
    tool("call-0");
    tool("new");
    await vi.waitFor(() => expect(f.emitBackground.mock.calls.at(-1)?.[2]).toMatchObject({ type: "tool_result", callId: "new" }));
    expect(f.emitBackground.mock.calls.map(([, , event]) => event.type)).toEqual(["tool_start", "tool_result"]);
  } finally { await f.adapter.dispose(); }
}, 15_000);

it("keeps announced ACP children, peer messages and same-ID tools on their original runs", async () => {
  const f = acpLifecycleFixture(undefined, "local");
  const frame = (sessionId: string, update: object) => f.receive({ method: "session/update", params: { sessionId, update } });
  const announce = (owner: string, sessionId: string, status = "running") => frame(owner, {
    sessionUpdate: "subagent_update", sessionId, title: sessionId, state: { state: status, stopReason: "end_turn" }
  });
  const chunk = (id: string, text: string, sessionUpdate = "agent_message_chunk") =>
    frame(id, { sessionUpdate, content: { type: "text", text } });
  try {
    await f.start();
    expect((await f.adapter.describe()).capabilities.get("subagents.transcript")?.supported).toBe(true);
    expect((await f.adapter.describe()).capabilities.get("subagents.steer")?.supported).toBe(false);
    await f.adapter.send({ text: "Run", disposition: "prompt", images: [], files: [], mentions: [] },
      { ...f.context, inputQueueItemId: "queue-1", inputAttemptId: "attempt-1" });
    chunk("foreign", "unowned");
    announce("foreign", "ghost");
    frame("native", { sessionUpdate: "subagent_update", sessionId: "child", state: { state: "running" } });
    announce("native", "child");
    announce("child", "nested");
    announce("native", "sibling");
    announce("sibling", "child", "idle");
    frame("child", { sessionUpdate: "session_message", messageId: "relay", senderSessionId: "sibling",
      content: [{ type: "text", text: "peer update" }] });
    chunk("child", "private reasoning", "agent_thought_chunk");
    chunk("child", "one ");
    chunk("child", "answer");
    for (const id of ["child", "nested"]) {
      frame(id, { sessionUpdate: "tool_call", toolCallId: "same", title: "Count", status: "in_progress", rawInput: { count: 1 } });
      frame(id, { sessionUpdate: "tool_call_update", toolCallId: "same", status: "completed",
        content: [{ type: "content", content: { type: "text", text: id + " result" } }] });
    }
    announce("child", "nested", "idle");
    chunk("child", "done");
    announce("native", "child", "idle");
    announce("native", "child", "idle");
    chunk("child", "stale");
    chunk("native", "Parent reply");
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    const events = f.emit.mock.calls.map(([event]) => event);
    const runs = events.flatMap(event => event.type === "subagent_run" ? [event.run] : []);
    const child = runs.find(run => run.title === "child")!;
    expect(child).toMatchObject({ state: "running", sessionId: f.context.sessionId });
    expect(runs.filter(run => run.id === child.id).map(run => run.state)).toEqual(["running", "running", "completed"]);
    expect(events.flatMap(event => (event.type === "tool_start" || event.type === "tool_update")
      && event.callId === child.id ? [event.input] : [])).toEqual(["{}", JSON.stringify({ name: "child" })]);
    expect(runs.find(run => run.id === child.id && run.state === "completed")?.summary).toBe("done");
    const nested = runs.find(run => run.title === "nested")!;
    expect(nested.parentSubagentRunId).toBe(child.id);
    for (const run of [child, nested]) {
      expect(run.parentToolCallId).toBe(run.id);
      expect(events.filter(event => (event.type === "tool_start" || event.type === "tool_result") && event.callId === run.id))
        .toMatchObject([{ type: "tool_start", name: "acp:subagent" }, { type: "tool_result", name: "acp:subagent", isError: false }]);
    }
    const transcripts = events.flatMap(event => event.type === "subagent_transcript" ? [event] : []);
    const entries = transcripts.filter(event => event.subagentRunId === child.id).map(event => event.entry);
    expect(entries.map(entry => [entry.sequence, entry.role, entry.content])).toEqual([
      [1, "peer", "peer update"], [2, "subagent", "one answer"], [3, "tool", "Count"],
      [4, "tool", "child result"], [5, "subagent", "done"]
    ]);
    expect(entries[2]?.toolCallId).toBe(entries[3]?.toolCallId);
    expect(transcripts.find(event => event.subagentRunId === nested.id)?.entry.toolCallId).not.toBe(entries[2]?.toolCallId);
    expect(JSON.stringify(events)).not.toMatch(/unowned|private reasoning|stale|ghost/);
    const parent = events.filter(event => event.type === "message_complete");
    expect(JSON.stringify(parent)).toContain("Parent reply");
    expect(JSON.stringify(parent)).not.toContain("child result");
    await f.send();
    chunk("sibling", "late completion");
    announce("native", "sibling", "idle");
    await vi.waitFor(() => expect(f.emitBackground).toHaveBeenCalledWith(f.context.sessionId, expect.anything(),
      expect.objectContaining({ type: "subagent_transcript", entry: expect.objectContaining({ content: "late completion" }) }), "attempt-1"));
    await vi.waitFor(() => expect(f.emitBackground).toHaveBeenCalledWith(f.context.sessionId, expect.anything(),
      expect.objectContaining({ type: "tool_result", output: "late completion", callId: runs.find(run => run.title === "sibling")!.id }), "attempt-1"));
    f.finish("end_turn");
  } finally { await f.adapter.dispose(); }
});

it("updates the original ACP child card and bounds only its latest reply, never a peer, previous run or private thought", async () => {
  const f = acpLifecycleFixture(undefined, "local");
  const frame = (sessionId: string, update: object) => f.receive({ method: "session/update", params: { sessionId, update } });
  const announce = (state: string, extra = {}) => frame("native", { sessionUpdate: "subagent_update",
    sessionId: "worker", state: { state }, ...extra });
  const message = (text: string, extra = {}) => frame("worker", { sessionUpdate: "agent_message_chunk",
    content: { type: "text", text }, ...extra });
  try {
    await f.start();
    await f.send();
    announce("running");
    announce("running", { title: "Check changes", description: "Inspect" });
    announce("running", { title: "Check changes", description: "Inspect" });
    message("draft", { messageId: "progress" });
    message("Final ", { messageId: "reply" });
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({
      type: "subagent_transcript", entry: expect.objectContaining({ content: "Final " })
    })));
    message("Bearer example-credential-not-for-display\n" + "x".repeat(10_000), { messageId: "reply" });
    message("private", { sessionUpdate: "agent_thought_chunk" });
    message("foreign", { sessionUpdate: "session_message", messageId: "s", senderSessionId: "other" });
    message("parent", { sessionUpdate: "user_message_chunk" });
    announce("idle");
    announce("running");
    announce("idle");
    announce("running");
    message("earlier", { sessionUpdate: "session_message_chunk", messageId: "d" });
    message("  corrected  ", { sessionUpdate: "session_message", messageId: "d", senderSessionId: "worker" });
    announce("idle");
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    const events = f.emit.mock.calls.map(([event]) => event);
    const completed = events.flatMap(e => e.type === "subagent_run" && e.run.state === "completed" ? [e.run] : []);
    expect(completed).toHaveLength(3);
    expect(new Set(completed.map(run => run.id)).size).toBe(3);
    const [first, second, third] = completed;
    expect(first!.summary).toMatch(/^Final .*REDACTED.*\nx+…$/u);
    expect(first!.summary).toHaveLength(8_192);
    expect(second!.summary).toBeUndefined();
    expect(third!.summary).toBe("corrected");
    expect(events.filter(e => e.type === "tool_update")).toMatchObject([{ callId: first!.id,
      input: JSON.stringify({ name: "Check changes", description: "Inspect" }) }]);
    expect(events.flatMap(e => e.type === "tool_result" ? [e.output] : [])).toEqual([first!.summary, "", "corrected"]);
    expect(JSON.stringify(events)).not.toMatch(/example-credential-not-for-display|private/u);
  } finally { await f.adapter.dispose(); }
});

it("limits child approvals to the same live prompt and workspace and rechecks after the decision", async () => {
  const f = acpLifecycleFixture(undefined, "local");
  const child = (sessionId: string, extra: object = {}) => f.receive({ method: "session/update",
    params: { sessionId: "native", update: { sessionUpdate: "subagent_update", sessionId, ...extra } } });
  try {
    await f.start();
    await f.send();
    child("known", { cwd: f.context.target.workspaceRoot });
    child("outside", { cwd: "/different/project" });
    child("more", { additionalDirectories: ["/extra"] });
    child("other");
    f.requestInteraction.mockResolvedValueOnce({ kind: "selected", value: "allow_once" });
    for (const [pos, id] of ["ghost", "outside", "more", "known"].entries()) {
      f.receive(permissionRequest(800 + pos, id));
      await vi.waitFor(() => expect(f.replies).toHaveLength(pos + 1));
    }
    expect(f.requestInteraction).toHaveBeenCalledTimes(1);
    expect(f.replies.slice(0, 3).map(item => item.result)).toEqual(Array(3).fill({ outcome: { outcome: "cancelled" } }));
    expect(f.replies[3]?.result).toEqual({ outcome: { outcome: "selected", optionId: "go" } });
    let finish!: () => void;
    f.requestInteraction.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ kind: "selected", value: "allow_once" });
    }));
    f.receive(permissionRequest(804, "known"));
    await vi.waitFor(() => expect(f.requestInteraction).toHaveBeenCalledTimes(2));
    child("known", { state: { state: "idle", stopReason: "end_turn" } });
    child("known", { state: { state: "running" } });
    finish();
    await vi.waitFor(() => expect(f.replies[4]).toEqual({ id: 804, result: { outcome: { outcome: "cancelled" } } }));
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    await f.send();
    f.receive(permissionRequest(805, "other"));
    await vi.waitFor(() => expect(f.replies[5]).toEqual({ id: 805, result: { outcome: { outcome: "cancelled" } } }));
    expect(f.requestInteraction).toHaveBeenCalledTimes(2);
    f.finish("end_turn");
  } finally { await f.adapter.dispose(); }
});

it("closes admitted text and thinking only at effective foreground tool and plan updates", async () => {
  const f = acpLifecycleFixture(undefined, "local");
  const update = (body: object) => f.receive({ method: "session/update", params: { sessionId: "native", update: body } });
  const text = (value: string, sessionUpdate = "agent_message_chunk") =>
    update({ sessionUpdate, messageId: "same", content: { type: "text", text: value } });
  const plan = (content: string) => update({ sessionUpdate: "plan", entries: [{ content }] });
  const tool = (status: string, toolCallId = "file") => update({ sessionUpdate: "tool_call_update", toolCallId, status });
  try {
    await f.start();
    await f.send();
    tool("in_progress", "prior");
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    f.emit.mockClear();
    await f.adapter.send({ text: "Run", disposition: "prompt", images: [], files: [], mentions: [] },
      { ...f.context, inputQueueItemId: "queue-1", inputAttemptId: "attempt-1" });
    text("Before ");
    tool("completed", "prior");
    plan(" ");
    tool("completed", "invalid id ");
    text("plan.");
    plan("Inspect");
    text("Considering ", "agent_thought_chunk");
    plan("Inspect");
    text("details.", "agent_thought_chunk");
    tool("in_progress");
    text("Reading ");
    tool("in_progress");
    text("file.");
    tool("completed");
    text("After ");
    tool("completed");
    text("tool.");
    plan("Write");
    text("Done.");
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    const events = f.emit.mock.calls.map(([event]) => event);
    const activity = events.filter(event => event.type !== "text_delta" && (event.type !== "thinking_delta" || event.final));
    const callId = events.flatMap(event => event.type === "tool_start" && event.name === "update_plan" ? [event.callId] : [])[0];
    expect(callId).toBeTruthy();
    const thought = events.find(event => event.type === "thinking_delta");
    expect(activity).toMatchObject([
      { type: "message_complete", blocks: [{ text: "Before plan." }] },
      { type: "tool_start", name: "update_plan", callId },
      { type: "thinking_delta", final: true, finalText: "Considering details.", durationMs: expect.any(Number) },
      { type: "message_complete", blocks: [{ kind: "thinking", streamBlockId: thought?.blockId, durationMs: expect.any(Number) }] },
      { type: "tool_start", callId: "file" },
      { type: "message_complete", blocks: [{ text: "Reading file." }] },
      { type: "tool_result", callId: "file" },
      { type: "message_complete", blocks: [{ text: "After tool." }] },
      { type: "tool_update", name: "update_plan", callId },
      { type: "tool_result", name: "update_plan", callId },
      { type: "message_complete", blocks: [{ text: "Done." }], stopReason: "end_turn" },
      { type: "done", outcome: "completed" }
    ]);
    expect(f.emitBackground.mock.calls.map(call => call[2])).toMatchObject([{ type: "tool_result", callId: "prior" }]);
  } finally { await f.adapter.dispose(); }
});

it.each(["plan", "tool_call"])("does not publish a %s after cancellation during an ACP segment flush", async kind => {
  const f = acpLifecycleFixture(undefined, "local"), gate = holdProjection();
  const update = (body: object) => f.receive({ method: "session/update", params: { sessionId: "native", update: body } });
  try {
    await f.start();
    const context = { ...f.context, inputQueueItemId: "queue-1", inputAttemptId: "attempt-1" };
    await f.adapter.send({ text: "Run", disposition: "prompt", images: [], files: [], mentions: [] }, context);
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "First" } });
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledOnce());
    f.emit.mockImplementationOnce(() => gate.pending);
    update({ sessionUpdate: kind, entries: [{ content: "Inspect" }], toolCallId: "late" });
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "message_complete" })));
    await f.adapter.abort(context);
    f.finish("cancelled");
    gate.release();
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "aborted" }));
    expect(f.emit.mock.calls.map(([event]) => event.type)).toEqual(["text_delta", "message_complete", "done"]);
    expect(f.emitBackground).not.toHaveBeenCalled();
  } finally { gate.release(); await f.adapter.dispose(); }
});

it("does not publish another ACP message after cancellation during a segment flush", async () => {
  const f = acpLifecycleFixture(undefined, "local"), gate = holdProjection();
  const chunk = (text: string) => f.receive({ method: "session/update", params: { sessionId: "native",
    update: { sessionUpdate: "agent_message_chunk", messageId: text, content: { type: "text", text } } } });
  try {
    await f.start();
    const context = { ...f.context, inputQueueItemId: "queue-1", inputAttemptId: "attempt-1" };
    await f.adapter.send({ text: "Run", disposition: "prompt", images: [], files: [], mentions: [] }, context);
    chunk("First");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledOnce());
    f.emit.mockImplementationOnce(() => gate.pending);
    chunk("Second");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "message_complete" })));
    await f.adapter.abort(context);
    f.finish("cancelled");
    gate.release();
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "aborted" }));
    expect(f.emit.mock.calls.map(([event]) => event)).toMatchObject([
      { type: "text_delta", delta: "First" }, { type: "message_complete", blocks: [{ kind: "text", text: "First" }] },
      { type: "done", outcome: "aborted" }
    ]);
    expect(f.emitBackground).not.toHaveBeenCalled();
  } finally { gate.release(); await f.adapter.dispose(); }
});

it("requests a graceful task stop from ACP without closing the writer after five seconds", async () => {
  const f = acpLifecycleFixture(undefined, "local");
  try {
    await f.start();
    await f.send();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await f.adapter.abort({ ...f.context, gracefulStop: true });
    await vi.advanceTimersByTimeAsync(5001);
    expect(f.methods.filter(name => name === "session/cancel")).toHaveLength(1);
    expect(f.closeProcess).not.toHaveBeenCalled();
    vi.useRealTimers();
    f.finish("cancelled");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "aborted" }));
  } finally { vi.useRealTimers(); await f.adapter.dispose(); }
});

it("replaces one bound ACP plan per prompt without admitting foreign, malformed, duplicate or late snapshots", async () => {
  const f = acpLifecycleFixture();
  const update = (body: object, sessionId = "native") => f.receive({ method: "session/update", params: { sessionId, update: body } });
  const plan = (entries: unknown[], sessionId?: string) => update({ sessionUpdate: "plan", entries }, sessionId);
  try {
    const binding = await f.start();
    await f.send();
    plan([{ content: "wrong task" }], "foreign");
    plan([{ content: "Inspect", status: "in_progress", priority: "high", private: "drop" }, { title: "Test" }]);
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledOnce());
    const first = f.emit.mock.calls[0]![0];
    if (first.type !== "tool_start") throw new Error("Expected the first plan snapshot.");
    expect(f.emit.mock.calls[0]![1]?.fields["runtimeActivity"]).toBe("snapshot");
    const identity = { callId: first.callId, name: "update_plan", nativeHistory: {} };
    expect(first).toEqual({ ...identity, type: "tool_start", input: JSON.stringify({ plan: [
      { step: "Inspect", status: "in_progress" }, { step: "Test", status: "pending" }
    ] }) });
    plan([{ step: "Inspect", status: "running" }, { content: "Test", status: "pending" }]);
    plan([{ content: "partial" }, { content: " " }]);
    plan([{ content: "x".repeat(8_192) }]);
    update({ sessionUpdate: "tool_call", title: "Other", toolCallId: first.callId, status: "completed" });
    update({ sessionUpdate: "plan_update", plan: { entries: [
      { content: "Inspect", status: "done" }, { step: "Test", status: "inProgress", _meta: { secret: "drop" } }
    ] } });
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    expect(f.emit.mock.calls.map(([event]) => event)).toEqual([
      first, { ...identity, type: "tool_update", output: "", outputMode: "replace", input: JSON.stringify({ plan: [
        { step: "Inspect", status: "completed" }, { step: "Test", status: "in_progress" }
      ] }) },
      { ...identity, type: "tool_result", output: "", isError: false }, { type: "done", outcome: "completed" }
    ]);
    f.emit.mockClear();
    plan([{ content: "after completion" }]);
    await f.send();
    plan([{ content: "Authorization: Bearer abcdefghijklmnopqrstuvwxyz" }]);
    plan([]);
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    const resumed = f.emit.mock.calls.map(([event]) => event);
    const next = resumed[0];
    if (next?.type !== "tool_start") throw new Error("Expected a new plan identity.");
    expect(next.callId).not.toBe(first.callId);
    expect(next.input).toContain("[REDACTED]");
    expect(next.input).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(resumed).toEqual([
      next, expect.objectContaining({ type: "tool_update", callId: next.callId, input: '{"plan":[]}', outputMode: "replace" }),
      expect.objectContaining({ type: "tool_result", callId: next.callId, isError: false }), { type: "done", outcome: "completed" }
    ]);
    expect(f.emitBackground).not.toHaveBeenCalled();
    await f.adapter.closeSession(binding, f.context);
  } finally { await f.adapter.dispose(); }
});

it.each(["result", "error"] as const)("keeps only the ACP plan preceding the prompt %s in a single wire chunk", async kind => {
  const f = acpLifecycleFixture();
  const plan = (content: string) => ({ method: "session/update", params: {
    sessionId: "native", update: { sessionUpdate: "plan", entries: [{ content }] }
  } });
  try {
    await f.start();
    await f.send();
    f.receivePromptChunk(plan("before"), kind === "result"
      ? { result: { stopReason: "end_turn" } } : { error: { code: -32603, message: "Rejected" } }, plan("after"));
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: kind === "result" ? "completed" : "failed" }));
    const events = f.emit.mock.calls.map(([event]) => event);
    expect(events.filter(event => event.type.startsWith("tool_"))).toEqual([
      expect.objectContaining({ type: "tool_start", name: "update_plan", input: '{"plan":[{"step":"before","status":"pending"}]}' }),
      expect.objectContaining({ type: "tool_result", name: "update_plan", isError: kind === "error" })
    ]);
    expect(f.emitBackground).not.toHaveBeenCalled();
  } finally { await f.adapter.dispose(); }
});

it("keeps the previous ACP model on a rejected native load without cooling all alternatives", async () => {
  const f = acpLifecycleFixture(undefined, "local");
  try {
    const binding = await f.start();
    await f.adapter.closeSession(binding, f.context);
    const resetsAt = 1_900_000_000_123;
    f.rejectLoad({ code: -32603, message: "private-message", data: {
      _meta: { joko: { kind: "usage-limit", model: "previous-model", resetsAt } }
    } });
    await expect(f.adapter.resumeSession(binding, f.context)).rejects.toMatchObject({ publicError: {
      code: "ACP_OTHER_MODEL_LIMITED", usageResetAt: resetsAt, stateMayHaveChanged: false
    } });
    expect(f.cool).toHaveBeenCalledExactlyOnceWith({ kind: "usage-limit", resetsAt }, "previous-model");
    expect(f.methods.filter(name => name === "session/new" || name === "session/load")).toEqual(["session/new", "session/load"]);
    expect(f.releaseProcess).toHaveBeenCalledTimes(2);
  } finally { await f.adapter.dispose(); }
});

it("discards a late quota rejection after the ACP prompt is cancelled", async () => {
  const f = acpLifecycleFixture(undefined, "local");
  try {
    await f.start();
    await f.send();
    await f.adapter.abort(f.context);
    const foreign = { method: "session/update", params: { sessionId: "foreign", update: {} } };
    f.receivePromptChunk(foreign, { error: { code: -32003, message: "Quota exceeded: 429" } }, foreign);
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "aborted" }));
    expect(f.cool).not.toHaveBeenCalled();
    expect(f.emit.mock.calls.some(([event]) => event.type === "error")).toBe(false);
  } finally { await f.adapter.dispose(); }
});

it.each([undefined, "active", "earlier"])("scopes a prompt quota to the failing model without replaying or disclosing it (%s)", async model => {
  const f = acpLifecycleFixture(undefined, "local", undefined, () => [
    { id: "model", category: "model", type: "select", currentValue: "active", options: [{ value: "active", name: "Active" }] }
  ]);
  try {
    await f.start();
    await f.send();
    const resetsAt = 1_900_000_000_123;
    const foreign = { method: "session/update", params: { sessionId: "foreign", update: { sessionUpdate: "usage_update", used: 1, size: 2 } } };
    f.receivePromptChunk(foreign, { error: { code: -32603, message: "Internal error: provider.quota HTTP 429 private-message",
      ...(model && { data: { _meta: { joko: { kind: "usage-limit", model, resetsAt, key: "private-key" } } } }) } }, foreign);
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "failed" }));
    expect(f.prompts).toHaveLength(1);
    expect(f.cool).toHaveBeenCalledExactlyOnceWith({ kind: "usage-limit", errorStatus: 429, ...(model && { resetsAt }) }, model ?? "active");
    const events = f.emit.mock.calls.map(([event]) => event);
    expect(events.filter(event => event.type === "error")).toMatchObject([{ terminal: true,
      error: { code: model === "earlier" ? "ACP_OTHER_MODEL_LIMITED" : "ACP_MODEL_LIMITED",
        errorStatus: 429, ...(model && { usageResetAt: resetsAt }), retryable: false } }]);
    expect(JSON.stringify(events)).not.toMatch(/earlier|private-|provider\.quota/u);
  } finally { await f.adapter.dispose(); }
});

it.each([1110505, undefined])("reports the rejected ACP input over a stale reading without charging tokens or replaying (%s)", async count => {
  const f = acpLifecycleFixture();
  try {
    const binding = await f.start();
    await f.send();
    const reading = (sessionId: string) => ({ method: "session/update", params: { sessionId,
      update: { sessionUpdate: "usage_update", used: 910000, size: 1048576 } } });
    const reason = "INVALID_ARGUMENT (code 400): The input token count exceeds the maximum number of tokens allowed (1048576)";
    f.receivePromptChunk(reading("native"), { error: { code: -32603, message:
      reason + (count ? "; input token count: " + count : "") + "." } }, reading("foreign"));
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "failed" }));
    expect(f.prompts).toHaveLength(1);
    const events = f.emit.mock.calls.map(([event]) => event);
    expect(events.filter(event => event.type === "error")).toMatchObject([
      { terminal: true, error: { code: "CONTEXT_OVERFLOW", retryable: false } }
    ]);
    const usage = { contextTokens: count ?? 1048576, contextWindow: 1048576, totalTokens: 0, cost: 0,
      nativeAccounting: { sourceId: binding.opaqueRef, tokensComplete: false, costComplete: false } };
    expect(events.filter(event => event.type === "usage")).toMatchObject([{ usage: { contextTokens: 910000 } }, { usage }]);
    expect((await f.adapter.inspectSession(binding, f.context)).usage).toMatchObject(usage);
    expect(JSON.stringify(events)).not.toContain("INVALID_ARGUMENT");
  } finally { await f.adapter.dispose(); }
});

it("classifies unreadable ACP media once without retrying the original prompt or exposing its diagnostic", async () => {
  const f = acpLifecycleFixture();
  try {
    await f.start();
    await f.send();
    const unrelated = { method: "session/update", params: { sessionId: "foreign", update: { sessionUpdate: "usage_update", used: 1, size: 2 } } };
    f.receivePromptChunk(unrelated, { error: { code: -32603, message:
      "agent executor error: INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed." } }, unrelated);
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "failed" }));
    expect(f.prompts).toHaveLength(1);
    expect(f.emit.mock.calls.map(([event]) => event).filter(event => event.type === "error")).toMatchObject([
      { terminal: true, error: { code: "ACP_UNREADABLE_MEDIA", retryable: true, stateMayHaveChanged: true } }
    ]);
    expect(JSON.stringify(f.emit.mock.calls)).not.toContain("INVALID_ARGUMENT");
  } finally { await f.adapter.dispose(); }
});

it("classifies an ACP prompt policy rejection without disclosing the upstream diagnostic", async () => {
  const f = acpLifecycleFixture();
  try {
    await f.start();
    await f.send();
    const update = { method: "session/update", params: { sessionId: "native", update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial." }
    } } };
    f.receivePromptChunk(update, { error: { code: -32603, message: "private diagnostic",
      data: { error: { code: "content_policy_violation" } } } }, update);
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "failed" }));
    expect(f.emit.mock.calls.map(([event]) => event).filter(event => event.type === "error")).toMatchObject([
      { terminal: true, error: { code: "CONTENT_POLICY", retryable: false } }
    ]);
    expect(JSON.stringify(f.emit.mock.calls)).not.toContain("private diagnostic");
  } finally { await f.adapter.dispose(); }
});

it("does not bind a queued idle ACP plan to the next prompt after session/load", async () => {
  const f = acpLifecycleFixture();
  let releaseGate!: () => void;
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  const update = (body: object) => f.receive({ method: "session/update", params: { sessionId: "native", update: body } });
  try {
    const binding = await f.start();
    await f.adapter.closeSession(binding, f.context);
    await f.adapter.resumeSession(binding, f.context);
    f.emitBackground.mockImplementationOnce(() => gate);
    update({ sessionUpdate: "usage_update", used: 42, size: 100 });
    await vi.waitFor(() => expect(f.emitBackground).toHaveBeenCalledOnce());
    update({ sessionUpdate: "plan", entries: [{ content: "stale" }] });
    await f.send();
    update({ sessionUpdate: "plan", entries: [{ content: "fresh" }] });
    releaseGate();
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    expect(f.emit.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ type: "tool_start", name: "update_plan", input: '{"plan":[{"step":"fresh","status":"pending"}]}' }),
      expect.objectContaining({ type: "tool_result", name: "update_plan" }), { type: "done", outcome: "completed" }
    ]);
    expect(f.emitBackground).toHaveBeenCalledOnce();
  } finally { releaseGate(); await f.adapter.dispose(); }
});

it.each(["cancelled", "refusal"] as const)("does not report a successful ACP plan for %s", async stopReason => {
  const f = acpLifecycleFixture();
  const plan = () => f.receive({ method: "session/update", params: { sessionId: "native", update: {
    sessionUpdate: "plan", entries: [{ content: "Inspect", status: "in_progress" }]
  } } });
  try {
    await f.start();
    await f.send();
    plan();
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledOnce());
    if (stopReason === "cancelled") {
      await f.adapter.abort(f.context);
      f.receive({ method: "session/update", params: { sessionId: "native", update: { sessionUpdate: "plan", entries: [] } } });
    }
    f.finish(stopReason);
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: stopReason === "cancelled" ? "aborted" : "failed" }));
    const events = f.emit.mock.calls.map(([event]) => event);
    expect(events.filter(event => event.type.startsWith("tool_"))).toEqual([
      expect.objectContaining({ type: "tool_start", name: "update_plan" }),
      expect.objectContaining({ type: "tool_result", name: "update_plan", ...(stopReason === "cancelled" ? { aborted: true } : { isError: true }) })
    ]);
    expect(f.emitBackground).not.toHaveBeenCalled();
  } finally { await f.adapter.dispose(); }
});

it("keeps a resumable ACP session idle when its writer vanishes before prompt dispatch", async () => {
  const f = acpLifecycleFixture();
  try {
    const binding = await f.start();
    f.idle.mockClear();
    f.loseWriter();
    await expect(f.send()).rejects.toThrow("could not accept the prompt");
    expect(f.idle).toHaveBeenCalledOnce();
    expect(f.emit).not.toHaveBeenCalled();
    await f.emitExit();
    await vi.waitFor(() => expect(f.adapter.hasConfirmedIdleSessionExit(f.context.sessionId, binding)).toBe(true));
    await f.adapter.resumeSession(binding, f.context);
    await f.send();
    expect(f.methods).toEqual(["initialize", "session/new", "initialize", "session/load", "session/prompt"]);
  } finally { await f.adapter.dispose(); }
});

it("releases hosted ACP routes after projection authority is retired and the process confirms exit", async () => {
  const f = acpLifecycleFixture();
  await f.start();
  await f.send();
  f.receive({ method: "session/update", params: { sessionId: "native", update: {
    sessionUpdate: "tool_call", toolCallId: "live", title: "Build", status: "in_progress"
  } } });
  await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "tool_start", callId: "live" })));
  f.lifetime.abort();
  f.closeProcess.mockRejectedValueOnce(new Error("Process exit is unconfirmed."));
  await expect(f.adapter.dispose()).rejects.toThrow("has not confirmed exit");
  expect(f.releaseProcess).not.toHaveBeenCalled();
  expect(f.releaseHosted).not.toHaveBeenCalled();
  await Promise.all([f.adapter.dispose(), f.adapter.dispose()]);
  expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "tool_result", callId: "live", aborted: true }));
  expect(f.releaseProcess).toHaveBeenCalledOnce();
  expect(f.releaseHosted).toHaveBeenCalledOnce();
});

it("keeps ACP audio metadata and sibling results without persisting raw bytes before the display limit", async () => {
  const f = acpLifecycleFixture();
  try {
    await f.start();
    await f.send();
    const raw = { content: [{ type: "audio", data: "voice-bytes".repeat(900), mimeType: "audio/wav" },
      { type: "text", text: "transcript" }, { type: "audio", data: "not binary", mimeType: "text/plain" }] };
    for (const [toolCallId, rawOutput] of [["object", raw], ["json", JSON.stringify(raw)]] as const) {
      f.receive({ method: "session/update", params: { sessionId: "native", update: {
        sessionUpdate: "tool_call", toolCallId, title: "Record", status: "completed", rawOutput,
        rawInput: { source: { type: "image", data: "image-bytes".repeat(900) }, label: "retain me" }
      } } });
      await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({
        type: "tool_result", callId: toolCallId, output: JSON.stringify({ content: [
          { ...raw.content[0], data: "[audio omitted]" }, ...raw.content.slice(1)
        ] })
      })));
    }
    expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "tool_start",
      input: JSON.stringify({ source: "[image omitted]", label: "retain me" }) }));
    expect(JSON.stringify(f.emit.mock.calls.map(([payload]) => payload))).not.toMatch(/voice-bytes|image-bytes/u);
  } finally { await f.adapter.dispose(); }
});

it("summarizes ACP tools from their latest reported locations and original command result", async () => {
  const f = acpLifecycleFixture();
  const update = (toolCallId: string, sessionUpdate: string, fields: Record<string, unknown>) => {
    f.receive({ method: "session/update", params: { sessionId: "native", update: { sessionUpdate, toolCallId, ...fields } } });
  };
  try {
    await f.start();
    await f.send();
    update("edit", "tool_call", { title: "Reformat sources", locations: [{ path: "src/estimate.ts" }] });
    update("edit", "tool_call_update", { kind: "edit", locations: [{ path: "src/editor.ts", line: 4 }], status: "completed" });
    update("cleared", "tool_call", { title: "Proposed change", kind: "edit", locations: [{ path: "src/abandoned.ts" }] });
    update("cleared", "tool_call_update", { locations: [], status: "completed" });
    update("read", "tool_call", { title: "Edit", kind: "read", locations: [{ path: "src/read-only.ts" }],
      rawInput: { path: "src/read-only.ts" }, status: "completed" });
    update("check", "tool_call", { title: "Run workspace checks", kind: "execute" });
    update("check", "tool_call_update", { rawInput: { command: ["pnpm", "test"] } });
    update("check", "tool_call_update", { rawInput: null, status: "failed", rawOutput: "FAIL editor.test.ts" });
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "tool_result", callId: "check", isError: true })));

    const history = f.emit.mock.calls.flatMap(([payload], index): PersistedSessionEvent[] => {
      if (payload.type !== "tool_start" && payload.type !== "tool_update" && payload.type !== "tool_result") return [];
      return [{
        id: "event-" + index, globalCursor: BigInt(index + 1), sequence: BigInt(index + 1), revision: 1n, emittedAt: index,
        backendId: "engine", sessionId: "hosted", targetId: "project", generation: 1, traceId: "test",
        runId: "run", payload
      }];
    });
    const messages = sessionHandoffMessages(history);
    const handoff = buildSessionHandoffText(messages, { sessionId: "hosted", fromLabel: "ACP", toLabel: "Pi", mode: "full" });
    const ledger = handoff.split("== Work ledger (auto-extracted) ==\n")[1]!.split("\n\n")[0]!;
    expect(ledger.split("\n")).toEqual(expect.arrayContaining(["- src/editor.ts", "- pnpm test → failed", "- editor.test.ts"]));
    expect(ledger).not.toMatch(/estimate\.ts|abandoned\.ts|read-only\.ts|workspace checks/u);
    expect(messages.filter(message => message.role === "tool_use")).toHaveLength(4);
  } finally { await f.adapter.dispose(); }
});

function permissionRequest(id: number, sessionId = "native") {
  return { id, method: "session/request_permission", params: {
    sessionId, toolCall: { title: "Build" },
    options: [{ kind: "allow_once", optionId: "go" }, { kind: "reject_once", optionId: "stop" }]
  } };
}

function holdProjection() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

it("keeps the original ACP permission option and request ID on a live prompt only", async () => {
  const f = acpLifecycleFixture();
  try {
    await f.start();
    await f.send();
    f.requestInteraction.mockResolvedValueOnce({ kind: "selected", value: "allow_once" })
      .mockResolvedValueOnce({ kind: "selected", value: "deny_once" });
    f.receive(permissionRequest(700, "other"));
    await vi.waitFor(() => expect(f.replies).toHaveLength(1));
    f.receive(permissionRequest(701));
    await vi.waitFor(() => expect(f.replies).toHaveLength(2));
    f.receive(permissionRequest(702));
    await vi.waitFor(() => expect(f.replies).toHaveLength(3));
    expect(f.replies).toEqual([
      { id: 700, result: { outcome: { outcome: "cancelled" } } },
      { id: 701, result: { outcome: { outcome: "selected", optionId: "go" } } },
      { id: 702, result: { outcome: { outcome: "selected", optionId: "stop" } } }
    ]);
    expect(f.requestInteraction).toHaveBeenCalledTimes(2);
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
  } finally { await f.adapter.dispose(); }
});

it.each(["ask", "bypassPermissions"] as const)("denies shell desktop input before %s but keeps mounted MCP authority", async mode => {
  const f = acpLifecycleFixture(undefined, "local", { reload: "supported", open: async input => ({
    fingerprint: "one", servers: [{ type: "http", name: "test__server", url: "http://127.0.0.1:8900", headers: [] }],
    assertCurrent: input.assertSessionCurrent, release: async () => {}
  }) });
  try {
    await f.start();
    await f.adapter.setPermissionMode(mode, f.context);
    await f.send();
    f.requestInteraction.mockResolvedValue({ kind: "selected", value: "allow_once" });
    const send = async (id: number, title: string, command = "xdotool type x", hasDeny = true) => {
      const req = permissionRequest(id);
      if (!hasDeny) req.params.options.pop();
      req.params.toolCall = { ...{ kind: "execute", toolCallId: "shell-" + id, rawInput: { command } }, title };
      f.receive(req);
      await vi.waitFor(() => expect(f.replies).toHaveLength(id));
      return f.replies.at(-1);
    };
    const report = (status: string) => f.receive({ method: "session/update", params: { sessionId: "native",
      update: { sessionUpdate: "tool_call_update", title: "Shell", toolCallId: "shell-1", status } } });
    report("in_progress");
    for (const [i, name] of ["Shell", "mcp__other__fake", "mcp__test__server__"].entries()) {
      expect(await send(i + 1, name)).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "stop" } } });
    }
    report("completed");
    expect(await send(4, "Shell", "wtype x", false)).toMatchObject({ result: { outcome: { outcome: "cancelled" } } });
    expect(f.requestInteraction).not.toHaveBeenCalled();
    const allowed = { result: { outcome: { outcome: "selected", optionId: "go" } } };
    for (const [i, name] of ["mcp__test__server__run", "mcp:test__server:run", "test__server___run"].entries()) {
      expect(await send(i + 5, name)).toMatchObject(allowed);
    }
    expect(await send(8, "Search", "rg 'xdotool type' src")).toMatchObject(allowed);
    expect(f.requestInteraction).toHaveBeenCalledTimes(mode === "ask" ? 4 : 0);
    expect(f.emit.mock.calls.map(([event]) => event).filter(e => e.type === "tool_result")).toEqual(
      [1, 2, 3, 4].map(id => expect.objectContaining({ callId: "shell-" + id, isError: true,
        output: expect.stringContaining("SHELL_DESKTOP_INPUT_NOT_ALLOWED") })));
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
  } finally { await f.adapter.dispose(); }
});

it.each(["ask", "bypassPermissions"] as const)("cancels ambiguous ACP option IDs before selecting a %s response", async mode => {
  const f = acpLifecycleFixture(undefined, "local");
  try {
    await f.start();
    await f.adapter.setPermissionMode(mode, f.context);
    await f.send();
    f.requestInteraction.mockResolvedValue({ kind: "selected", value: "deny_once" });
    const shared = permissionRequest(707), persistent = permissionRequest(708), oversized = permissionRequest(709);
    shared.params.options[1] = { kind: "reject_once", optionId: "go" };
    const alias = { kind: "allow_always", optionId: mode === "ask" ? "stop" : "go" };
    persistent.params.options.push(alias);
    const extras = Array.from({ length: 14 }, (_, i) => ({ kind: "other", optionId: "other-" + i }));
    oversized.params.options.push(...extras, alias);
    const tooMany = permissionRequest(710);
    tooMany.params.options.push(...extras, { kind: "reject_always", optionId: "never" });
    for (const [index, request] of [shared, persistent, oversized, tooMany].entries()) {
      f.receive(request);
      await vi.waitFor(() => expect(f.replies).toHaveLength(index + 1));
    }
    expect(f.requestInteraction).not.toHaveBeenCalled();
    expect(f.replies).toEqual([707, 708, 709, 710].map(id => ({ id, result: { outcome: { outcome: "cancelled" } } })));
    const valid = permissionRequest(711);
    valid.params.options.push(...extras.slice(0, 12), { kind: "allow_always", optionId: "persist" },
      { kind: "reject_always", optionId: "never" });
    f.receive(valid);
    await vi.waitFor(() => expect(f.replies).toHaveLength(5));
    expect(f.requestInteraction).toHaveBeenCalledTimes(mode === "ask" ? 1 : 0);
    expect(f.replies[4]).toEqual({ id: 711, result: { outcome: { outcome: "selected", optionId: mode === "ask" ? "stop" : "go" } } });
    f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
  } finally { await f.adapter.dispose(); }
});

it.each(["retired before opening", "revised while waiting", "current"] as const)(
  "checks the original local ACP permission authority when %s", async phase => {
    const f = acpLifecycleFixture(undefined, "local"), human = holdProjection();
    let revision = "original";
    const assertCurrent = vi.fn((expected?: string) => {
      if (phase === "retired before opening" || expected !== undefined && expected !== revision) throw new Error("Retired authority.");
    });
    try {
      await f.start();
      await f.send({ required: false, capture: () => revision, assertCurrent, review: async () => { throw new Error("Unexpected review."); } });
      f.requestInteraction.mockImplementationOnce(async () => {
        if (phase === "revised while waiting") await human.pending;
        return { kind: "selected", value: "allow_once" } as const;
      });
      f.receive(permissionRequest(705));
      if (phase === "revised while waiting") {
        await vi.waitFor(() => expect(f.requestInteraction).toHaveBeenCalledOnce());
        revision = "replacement";
        human.release();
      }
      await vi.waitFor(() => expect(f.replies).toHaveLength(1));
      expect(f.requestInteraction).toHaveBeenCalledTimes(phase === "retired before opening" ? 0 : 1);
      if (phase !== "retired before opening") expect(assertCurrent).toHaveBeenLastCalledWith("original");
      expect(f.replies).toEqual([{ id: 705, result: { outcome: phase === "current"
        ? { outcome: "selected", optionId: "go" } : { outcome: "cancelled" } } }]);
      f.finish("end_turn");
      await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    } finally { human.release(); await f.adapter.dispose(); }
  });

it.each(["hosted", "bypassPermissions", "legacy local"] as const)(
  "keeps the existing ACP permission path for %s", async mode => {
    const f = acpLifecycleFixture(undefined, mode === "hosted" ? "hosted" : "local");
    const unexpected = vi.fn((): never => { throw new Error("Unexpected local manual authority check."); });
    try {
      await f.start();
      if (mode === "bypassPermissions") await f.adapter.setPermissionMode(mode, f.context);
      await f.send(mode === "legacy local" ? undefined : {
        required: false, capture: unexpected, assertCurrent: unexpected, review: unexpected
      });
      f.requestInteraction.mockResolvedValueOnce({ kind: "selected", value: "allow_once" });
      f.receive(permissionRequest(706));
      await vi.waitFor(() => expect(f.replies).toHaveLength(1));
      expect(unexpected).not.toHaveBeenCalled();
      expect(f.requestInteraction).toHaveBeenCalledTimes(mode === "bypassPermissions" ? 0 : 1);
      expect(f.replies).toEqual([{ id: 706, result: { outcome: { outcome: "selected", optionId: "go" } } }]);
      f.finish("end_turn");
      await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    } finally { await f.adapter.dispose(); }
  });

it.each(["ask", "bypassPermissions"] as const)("cancels a same-chunk ACP permission after the prompt reply in %s", async mode => {
  const f = acpLifecycleFixture(), block = holdProjection();
  try {
    await f.start();
    await f.adapter.setPermissionMode(mode, f.context);
    await f.send();
    f.emit.mockImplementationOnce(() => block.pending);
    f.requestInteraction.mockResolvedValue({ kind: "selected", value: "allow_once" });
    f.receivePromptChunk({ method: "session/update", params: { sessionId: "native",
      update: { sessionUpdate: "plan", entries: [{ content: "Before reply" }] }
    } }, { result: { stopReason: "end_turn" } }, permissionRequest(703));
    await vi.waitFor(() => expect(f.replies).toHaveLength(1));
    expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "tool_start", name: "update_plan" }),
      { namespace: "acp.plan", fields: { runtimeActivity: "snapshot" } });
    expect(f.emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "done" }));
    expect(f.requestInteraction).not.toHaveBeenCalled();
    expect(f.replies).toEqual([{ id: 703, result: { outcome: { outcome: "cancelled" } } }]);
    block.release();
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
  } finally { block.release(); await f.adapter.dispose(); }
});

it.each(["draining", "next prompt"] as const)("rejects an old human approval when the ACP owner is %s", async phase => {
  const f = acpLifecycleFixture(), block = holdProjection(), human = holdProjection();
  try {
    await f.start();
    await f.send();
    f.requestInteraction.mockImplementationOnce(async () => {
      await human.pending;
      return { kind: "selected", value: "allow_once" } as const;
    });
    f.receive(permissionRequest(704));
    await vi.waitFor(() => expect(f.requestInteraction).toHaveBeenCalledOnce());
    const signal = f.requestInteraction.mock.calls[0]![1]?.signal;
    if (phase === "draining") {
      f.emit.mockImplementationOnce(() => block.pending);
      f.receive({ method: "session/update", params: { sessionId: "native",
        update: { sessionUpdate: "plan", entries: [{ content: "Before reply" }] } } });
      await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "tool_start", name: "update_plan" }),
        { namespace: "acp.plan", fields: { runtimeActivity: "snapshot" } }));
    }
    f.finish("end_turn");
    if (phase === "next prompt") {
      await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
      await f.send();
    }
    human.release();
    await vi.waitFor(() => expect(f.replies).toHaveLength(1));
    expect(signal?.aborted).toBe(phase === "next prompt");
    expect(f.replies).toEqual([{ id: 704, result: { outcome: { outcome: "cancelled" } } }]);
    block.release();
    if (phase === "next prompt") f.finish("end_turn");
    await vi.waitFor(() => expect(f.emit.mock.calls.filter(([event]) => event.type === "done")).toHaveLength(phase === "next prompt" ? 2 : 1));
  } finally { human.release(); block.release(); await f.adapter.dispose(); }
});

it("restores Claude ACP's negotiated manual mode before reporting Ask", async () => {
  const f = acpLifecycleFixture({ agentName: "@agentclientprotocol/claude-agent-acp", choices: ["default", "accept_edits"] });
  try {
    const binding = await f.start();
    await f.adapter.setPermissionMode("acceptEdits", f.context);
    expect(f.mode).toBe("accept_edits");
    await f.adapter.setPermissionMode("ask", f.context);
    expect(f.mode).toBe("default");
    expect(await f.adapter.inspectSession(binding, f.context)).toMatchObject({ permissionMode: "ask" });
  } finally { await f.adapter.dispose(); }
});

it("requires a manual option and a confirmed ACP permission change before admitting a prompt", async () => {
  const unknown = acpLifecycleFixture({ choices: ["code", "accept_edits"] });
  try {
    await expect(unknown.start()).rejects.toThrow("did not confirm the requested session");
    expect(unknown.methods).toEqual(["initialize", "session/new"]);
  } finally { await unknown.adapter.dispose(); }
  const unconfirmed = acpLifecycleFixture({ choices: ["ask", "accept_edits"] });
  try {
    await unconfirmed.start();
    unconfirmed.omitModeReceipt();
    await expect(unconfirmed.adapter.setPermissionMode("acceptEdits", unconfirmed.context)).rejects.toThrow("did not confirm this permission mode");
    await expect(unconfirmed.send()).rejects.toThrow("could not accept the prompt");
    expect(unconfirmed.methods).toEqual(["initialize", "session/new", "session/set_config_option"]);
  } finally { await unconfirmed.adapter.dispose(); }
});

it.each(["process stop", "snapshot cleanup"] as const)("keeps the original ACP session outcome when %s fails", async stage => {
  const f = acpLifecycleFixture({ choices: ["code", "accept_edits"] });
  const cleanup = stage === "process stop" ? f.closeProcess : f.releaseProcess;
  const failure = new Error(`Temporary ${stage} failure.`);
  cleanup.mockRejectedValueOnce(failure);
  try {
    await expect(f.start()).rejects.toMatchObject({
      cause: failure,
      publicError: { code: "ACP_SESSION_OUTCOME_UNKNOWN", retryable: false, stateMayHaveChanged: true }
    });
    expect(f.methods).toEqual(["initialize", "session/new"]);
    expect(cleanup).toHaveBeenCalledOnce();
  } finally { await f.adapter.dispose(); }
  expect(cleanup).toHaveBeenCalledTimes(2);
  expect(f.releaseHosted).toHaveBeenCalledOnce();
});

it("canonicalizes ACP handshake cwd identically across session/new, session/load, and session/resume while preserving POSIX trailing spaces", async () => {
  expect(canonicalAcpCwd("\\\\?\\D:\\Work\\Repo\\")).toBe("D:/Work/Repo");
  expect(canonicalAcpCwd("D:\\")).toBe("D:/");
  expect(canonicalAcpCwd("\\\\?\\UNC\\server\\share\\folder\\")).toBe("//server/share/folder");
  expect(canonicalAcpCwd("/tmp/repo ")).toBe("/tmp/repo ");

  const seenCwds: Array<{ method: string; cwd: string }> = [];
  let peer!: JsonRpcRecordChannelHandlers;
  let running = false;
  const open = async () => ({
    transport: new StdioJsonRpcTransport({
      channelFactory: () => ({
        get running() { return running; },
        async start(handlers) { peer = handlers; running = true; },
        async close() { running = false; },
        async write(bytes, admission) {
          if (await admission?.beforeWrite?.() === false || admission?.finalBeforeWrite?.() === false) return;
          const { id, method, params } = JSON.parse(bytes.toString("utf8")) as { id: number; method: string; params: { cwd?: string } };
          if (method === "initialize") {
            peer.onData(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true } } } }) + "\n");
          } else if (method === "session/new" || method === "session/resume") {
            seenCwds.push({ method, cwd: params.cwd ?? "" });
            peer.onData(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "native-cwd" } }) + "\n");
          }
        }
      })
    }),
    assertCurrent() {},
    release: async () => {}
  });
  const adapter = new ExtensionAcpAdapter({
    id: "engine", name: "Engine", generation: 1, approved: () => true,
    open, catalogChanged() {}, sessionCatalogChanged() {}, emitBackground: async () => {}, readBlob: async () => new Uint8Array()
  });
  try {
    const baseContext: AdapterContext = {
      sessionId: "cwd-session", generation: 1, signal: new AbortController().signal,
      target: { id: "project", backendId: "engine", displayName: "Project", workspaceRoot: "D:\\Work\\Project\\", managed: false, trusted: true },
      emit: async () => {}, requestInteraction: async () => ({ kind: "cancelled" }), artifactCapacityBytes: 1024,
      storeArtifact: async () => { throw new Error("Unexpected artifact"); }
    };
    const binding = await adapter.createSession({ target: baseContext.target, permissionMode: "ask", fastMode: false }, baseContext);
    await adapter.closeSession(binding, baseContext);
    const resumeContext: AdapterContext = {
      ...baseContext,
      binding,
      target: { ...baseContext.target, workspaceRoot: "D:/Work/Project" }
    };
    await adapter.resumeSession(binding, resumeContext);
    expect(seenCwds).toEqual([
      { method: "session/new", cwd: "D:/Work/Project" },
      { method: "session/resume", cwd: "D:/Work/Project" }
    ]);
  } finally {
    await adapter.dispose();
  }
});

it("settles ACP stopReason=refusal as a CONTENT_POLICY failure and emits deduplicated automatic compaction boundaries", async () => {
  let peer!: JsonRpcRecordChannelHandlers;
  let running = false;
  let promptId = 0;
  const receive = (record: object) => peer.onData(JSON.stringify({ jsonrpc: "2.0", ...record }) + "\n");
  const transport = new StdioJsonRpcTransport({
    channelFactory: () => ({
      get running() { return running; },
      async start(handlers) { peer = handlers; running = true; },
      async close() { running = false; },
      async write(bytes, admission) {
        if (await admission?.beforeWrite?.() === false || admission?.finalBeforeWrite?.() === false) return;
        const { id, method } = JSON.parse(bytes.toString("utf8")) as { id: number; method: string };
        if (method === "initialize") receive({ id, result: { protocolVersion: 1 } });
        else if (method === "session/new") receive({ id, result: { sessionId: "native-acp" } });
        else if (method === "session/prompt") promptId = id;
      }
    })
  });
  const emit = vi.fn<AdapterContext["emit"]>(async () => {});
  const emitBackground = vi.fn<ExtensionAcpAdapterOptions["emitBackground"]>(async () => {});
  const adapter = new ExtensionAcpAdapter({
    id: "engine", name: "Engine", generation: 1, approved: () => true,
    open: async () => ({ transport, assertCurrent() {}, release: async () => {} }),
    catalogChanged() {}, sessionCatalogChanged() {}, emitBackground, readBlob: async () => new Uint8Array()
  });
  const context: AdapterContext = {
    sessionId: "acp-session", generation: 1, signal: new AbortController().signal,
    target: { id: "project", backendId: "engine", displayName: "Project", workspaceRoot: process.cwd(), managed: false, trusted: true },
    emit, requestInteraction: async () => ({ kind: "cancelled" }), artifactCapacityBytes: 1024,
    storeArtifact: async () => { throw new Error("Unexpected artifact"); }
  };
  try {
    await adapter.createSession({ target: context.target, permissionMode: "ask", fastMode: false }, context);

    // 1. Mid-turn usage cliff-drop emits a single automatic compaction boundary and flushes prior text.
    await adapter.send({ text: "Turn 1", disposition: "prompt", images: [], files: [], mentions: [] }, context);
    receive({ method: "session/update", params: { sessionId: "native-acp", update: { sessionUpdate: "usage_update", used: 486_723, size: 1_048_576 } } });
    receive({ method: "session/update", params: { sessionId: "native-acp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Before compact" } } } });
    receive({ method: "session/update", params: { sessionId: "native-acp", update: { sessionUpdate: "usage_update", used: 45_177, size: 1_048_576 } } });
    // Duplicate compaction signals for the same compaction must not emit a second boundary.
    receive({ method: "session/update", params: { sessionId: "native-acp", update: { sessionUpdate: "context_compacted" } } });
    receive({ method: "session/update", params: { sessionId: "native-acp", update: { sessionUpdate: "usage_update", used: 45_177, size: 1_048_576, _meta: { joko: { compacted: true } } } } });
    receive({ id: promptId, result: { stopReason: "end_turn" } });

    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    const compactions = emit.mock.calls.map(([event]) => event).filter(event => event.type === "compaction");
    expect(compactions).toEqual([
      expect.objectContaining({
        type: "compaction",
        state: "completed",
        reason: "auto",
        automatic: true,
        tokensBefore: 486_723,
        tokensAfter: 45_177
      })
    ]);

    // 2. stopReason: "refusal" settles as CONTENT_POLICY failure rather than completed.
    emit.mockClear();
    await adapter.send({ text: "Refused turn", disposition: "prompt", images: [], files: [], mentions: [] }, context);
    receive({ method: "session/update", params: { sessionId: "native-acp", update: { sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Run", status: "in_progress" } } });
    receive({ id: promptId, result: { stopReason: "refusal" } });

    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ type: "done", outcome: "failed" }));
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      type: "tool_result",
      callId: "tool-1",
      aborted: true
    }));
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      type: "error",
      terminal: true,
      error: expect.objectContaining({
        code: "CONTENT_POLICY",
        retryable: false
      })
    }));
    expect(emit).not.toHaveBeenCalledWith({ type: "done", outcome: "completed" });
  } finally {
    await adapter.dispose();
  }
});

it("negotiates ACP _session/steering, gates on pending permissions, disables on -32601, and distinguishes rejection vs transport loss", async () => {
  const createSteerFixture = (options: { readonly steeringSupported: boolean; readonly onSteer?: (id: number, params: Record<string, unknown>, receive: (message: unknown) => void, closeTransport: () => void) => void }) => {
    let peer!: JsonRpcRecordChannelHandlers;
    let running = false;
    let promptId = 0;
    const steerCalls: Record<string, unknown>[] = [];
    const emit = vi.fn(async () => undefined);
    const requestInteraction = vi.fn(async () => ({ kind: "selected" as const, value: "allow_once" }));
    const catalogChanged = vi.fn();
    const receive = (message: unknown) => peer.onData(JSON.stringify({ jsonrpc: "2.0", ...(message as Record<string, unknown>) }) + "\n");
    const closeTransport = () => {
      running = false;
      peer.onExit(new TransportFault("process_exited", "Engine dropped mid-steer."));
    };
    const adapter = new ExtensionAcpAdapter({
      id: "engine-steer",
      generation: 1,
      name: "Steer Engine",
      approved: () => true,
      open: async () => ({
        transport: new StdioJsonRpcTransport({
          channelFactory: () => ({
            get running() { return running; },
            async start(handlers) { peer = handlers; running = true; },
            async close() { running = false; },
            async write(bytes, admission) {
              if (await admission?.beforeWrite?.() === false || admission?.finalBeforeWrite?.() === false) return;
              const { id, method, params } = JSON.parse(bytes.toString("utf8")) as { id: number; method: string; params: Record<string, unknown> };
              if (method === "initialize") {
                receive({
                  id,
                  result: {
                    protocolVersion: 1,
                    ...(options.steeringSupported ? { _meta: { steering: { supported: true } } } : {})
                  }
                });
              } else if (method === "session/new") {
                receive({ id, result: { sessionId: "native-steer" } });
              } else if (method === "session/prompt") {
                promptId = id;
              } else if (method === "_session/steering") {
                steerCalls.push(params);
                options.onSteer?.(id, params, receive, closeTransport);
              }
            }
          })
        }),
        assertCurrent: () => undefined,
        release: async () => undefined
      }),
      readBlob: async () => new Uint8Array(),
      catalogChanged,
      sessionCatalogChanged: () => undefined,
      emitBackground: async () => undefined
    });
    const context: AdapterContext = {
      sessionId: "session-steer",
      generation: 1,
      target: { id: "target-steer", backendId: "engine-steer", displayName: "Repo", workspaceRoot: "D:\\repo", managed: false, trusted: true },
      signal: new AbortController().signal,
      emit,
      requestInteraction,
      storeArtifact: async () => { throw new Error("not used"); },
      artifactCapacityBytes: 1024 * 1024
    };
    const start = () => adapter.createSession({
      target: context.target, fastMode: false, permissionMode: "ask"
    }, context);
    const finishPrompt = () => receive({ id: promptId, result: { stopReason: "end_turn" } });
    return { adapter, context, emit, requestInteraction, catalogChanged, steerCalls, receive, start, finishPrompt };
  };

  // 1. Advertises turn.steer when _meta.steering.supported === true, sends idleBehavior: "promptRequired",
  //    refuses while permission is pending, and distinguishes promptRequired vs injected/queued.
  let steerMode: "injected" | "queued" | "promptRequired" = "injected";
  const f = createSteerFixture({
    steeringSupported: true,
    onSteer: (id, _params, receive) => {
      receive({ id, result: { outcome: steerMode } });
    }
  });
  let releasePermission!: () => void;
  const pendingPermission = new Promise<void>((resolve) => { releasePermission = resolve; });
  try {
    await f.start();
    expect((await f.adapter.describe()).capabilities.get("turn.steer")?.supported).toBe(true);
    expect(f.catalogChanged).toHaveBeenCalledWith(expect.objectContaining({ steering: true }));

    // Refuses when idle (no active turn)
    await expect(f.adapter.send({
      text: "Too early", disposition: "steer", images: [], files: [], mentions: []
    }, f.context)).rejects.toMatchObject({
      publicError: { code: "NATIVE_STEER_NOT_ACTIVE", stateMayHaveChanged: false }
    });
    expect(f.steerCalls).toHaveLength(0);

    // Start active turn
    await f.adapter.send({ text: "Initial turn", disposition: "prompt", images: [], files: [], mentions: [] }, {
      ...f.context, inputQueueItemId: "q-1", inputAttemptId: "a-1"
    });
    f.receive({ method: "session/update", params: { sessionId: "native-steer", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working..." } } } });

    // Refuses while a permission interaction is pending (without touching the wire)
    f.requestInteraction.mockImplementationOnce(async () => {
      await pendingPermission;
      return { kind: "selected", value: "allow_once" } as const;
    });
    f.receive({
      id: 901,
      method: "session/request_permission",
      params: {
        sessionId: "native-steer",
        toolCall: { title: "Edit file" },
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }]
      }
    });
    await vi.waitFor(() => expect(f.requestInteraction).toHaveBeenCalledOnce());
    await expect(f.adapter.send({
      text: "Blocked by permission", disposition: "steer", images: [], files: [], mentions: []
    }, f.context)).rejects.toMatchObject({
      publicError: { code: "NATIVE_STEER_NOT_ACTIVE", stateMayHaveChanged: false }
    });
    expect(f.steerCalls).toHaveLength(0);
    releasePermission();
    await vi.waitFor(() => expect(f.requestInteraction).toHaveBeenCalledOnce());
    // Allow permission handler finally block to settle
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Injected steer succeeds with idleBehavior: "promptRequired" and flushes pending turn text segment
    steerMode = "injected";
    const onSteerDispatch = vi.fn();
    await f.adapter.send({
      text: "Focus on tests", disposition: "steer", images: [], files: [], mentions: []
    }, { ...f.context, onNativeTurnDispatch: onSteerDispatch });
    expect(onSteerDispatch).toHaveBeenCalledOnce();
    expect(f.steerCalls[0]).toEqual({
      sessionId: "native-steer",
      prompt: [{ type: "text", text: "Focus on tests" }],
      _meta: { steering: { idleBehavior: "promptRequired" } }
    });
    expect(f.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "message_complete", role: "assistant" }));

    // Queued steer succeeds
    steerMode = "queued";
    await f.adapter.send({ text: "Queued note", disposition: "steer", images: [], files: [], mentions: [] }, f.context);

    // promptRequired explicit rejection sets stateMayHaveChanged: false
    steerMode = "promptRequired";
    await expect(f.adapter.send({
      text: "Just finished", disposition: "steer", images: [], files: [], mentions: []
    }, f.context)).rejects.toMatchObject({
      publicError: { code: "NATIVE_STEER_NOT_ACTIVE", stateMayHaveChanged: false }
    });

    f.finishPrompt();
    await vi.waitFor(() => expect(f.emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
  } finally {
    releasePermission();
    await f.adapter.dispose();
  }

  // 2. -32601 disables steering for this instance and updates describe().capabilities.get("turn.steer") to false
  const fUnsupported = createSteerFixture({
    steeringSupported: true,
    onSteer: (id, _params, receive) => {
      receive({ id, error: { code: -32601, message: "Method not found" } });
    }
  });
  try {
    await fUnsupported.start();
    expect((await fUnsupported.adapter.describe()).capabilities.get("turn.steer")?.supported).toBe(true);
    await fUnsupported.adapter.send({ text: "Start", disposition: "prompt", images: [], files: [], mentions: [] }, fUnsupported.context);
    await expect(fUnsupported.adapter.send({
      text: "Steer unsupported", disposition: "steer", images: [], files: [], mentions: []
    }, fUnsupported.context)).rejects.toMatchObject({
      publicError: { code: "ACP_STEERING_UNSUPPORTED", stateMayHaveChanged: false }
    });
    expect((await fUnsupported.adapter.describe()).capabilities.get("turn.steer")?.supported).toBe(false);
    // Subsequent steer fails locally without writing to wire
    await expect(fUnsupported.adapter.send({
      text: "Second steer", disposition: "steer", images: [], files: [], mentions: []
    }, fUnsupported.context)).rejects.toMatchObject({
      publicError: { code: "ACP_STEERING_UNSUPPORTED", stateMayHaveChanged: false }
    });
    expect(fUnsupported.steerCalls).toHaveLength(1);
    fUnsupported.finishPrompt();
  } finally {
    await fUnsupported.adapter.dispose();
  }

  // 3. Transport drop mid-steer reports stateMayHaveChanged: true (unknown outcome)
  const fDrop = createSteerFixture({
    steeringSupported: true,
    onSteer: (_id, _params, _receive, closeTransport) => {
      closeTransport();
    }
  });
  try {
    await fDrop.start();
    await fDrop.adapter.send({ text: "Start", disposition: "prompt", images: [], files: [], mentions: [] }, fDrop.context);
    await expect(fDrop.adapter.send({
      text: "Dropped mid-flight", disposition: "steer", images: [], files: [], mentions: []
    }, fDrop.context)).rejects.toMatchObject({
      publicError: { code: "ACP_STEERING_OUTCOME_UNKNOWN", stateMayHaveChanged: true }
    });
  } finally {
    await fDrop.adapter.dispose();
  }
});

it("injects workspace skill briefings, expands /skill, accepts input.mentions, enforces hostToolsOnly, and allows own-peer ACP model-group delegation while forbidding guest share", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "joko-acp-d2d6-")));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "App.tsx"), "export const App = () => null;");
  mkdirSync(join(root, ".agents", "skills", "verify-ui"), { recursive: true });
  writeFileSync(
    join(root, ".agents", "skills", "verify-ui", "SKILL.md"),
    "---\nname: verify-ui\ndescription: Verify rendered UI states\n---\nCheck every button.\n"
  );
  const seenPrompts: unknown[] = [];
  let seenSessionNewMeta: unknown;
  let peer!: JsonRpcRecordChannelHandlers;
  let running = false;
  let promptId = 0;
  const openTransport = async () => ({
    transport: new StdioJsonRpcTransport({
      channelFactory: () => ({
        get running() { return running; },
        async start(handlers) { peer = handlers; running = true; },
        async close() { running = false; },
        async write(bytes, admission) {
          if (await admission?.beforeWrite?.() === false || admission?.finalBeforeWrite?.() === false) return;
          const { id, method, params } = JSON.parse(bytes.toString("utf8")) as { id: number; method: string; params: Record<string, unknown> };
          if (method === "initialize") {
            peer.onData(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } }) + "\n");
          } else if (method === "session/new") {
            seenSessionNewMeta = params["_meta"];
            peer.onData(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "native-d2d6" } }) + "\n");
          } else if (method === "session/prompt") {
            promptId = id;
            seenPrompts.push(params["prompt"]);
          }
        }
      })
    }),
    assertCurrent: () => undefined,
    release: async () => undefined
  });

  const emit = vi.fn(async () => undefined);
  const adapter = new ExtensionAcpAdapter({
    id: "engine-skills",
    generation: 1,
    name: "Skills Engine",
    approved: () => true,
    open: openTransport,
    readBlob: async () => new Uint8Array(),
    catalogChanged: () => undefined,
    sessionCatalogChanged: () => undefined,
    emitBackground: async () => undefined
  });
  const context: AdapterContext = {
    sessionId: "session-skills",
    generation: 1,
    target: { id: "target-skills", backendId: "engine-skills", displayName: "Repo", workspaceRoot: root, managed: false, trusted: true },
    signal: new AbortController().signal,
    emit,
    requestInteraction: async () => ({ kind: "cancelled" }),
    storeArtifact: async () => { throw new Error("unused"); },
    artifactCapacityBytes: 1024 * 1024
  };
  try {
    expect((await adapter.describe()).capabilities.get("input.mention")?.supported).toBe(true);
    await adapter.createSession({ target: context.target, fastMode: false, permissionMode: "ask" }, context);
    await adapter.send({
      text: "/verify-ui checkout",
      disposition: "prompt",
      images: [],
      files: [],
      mentions: [{ kind: "workspace_file", label: "App.tsx", reference: "src/App.tsx" }]
    }, context);
    const firstPromptText = JSON.stringify(seenPrompts[0]);
    expect(firstPromptText).toContain("<available_skills>");
    expect(firstPromptText).toContain("verify-ui");
    expect(firstPromptText).toContain("<referenced_context>");
    expect(firstPromptText).toContain("src/App.tsx");
    expect(seenPrompts[0]).toContainEqual({ type: "resource_link", uri: pathToFileURL(join(root, "src", "App.tsx")).href, name: "App.tsx" });
    expect(firstPromptText).toContain("Check every button.");
    expect(firstPromptText).toContain("checkout");
    peer.onData(JSON.stringify({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } }) + "\n");
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
  } finally {
    await adapter.dispose();
  }

  // hostToolsOnly handshake sends _meta.joko.hostToolsOnly and terminates immediately on subagent_update or unauthorized tool_call
  const execution: HostedExecution = {
    trust: "guest",
    guestHome: root,
    providerId: "engine-host-tools",
    modelIds: ["default"],
    workspace: { root, platform: "linux", shell: "bash", isGitRepository: false, additionalRoots: [] },
    source: { sessionId: "source", targetId: "project", generation: 1 },
    channel: { endpoint: "http://127.0.0.1:1234/hosted-agent", bearer: "x".repeat(48) },
    assertCurrent() {}
  };
  const hostToolsAdapter = new ExtensionAcpAdapter({
    id: "engine-host-tools",
    generation: 1,
    name: "Host Tools Engine",
    approved: () => true,
    remoteWorkspace: () => ({ toolsOnSource: true, isolatedGuests: true, hostToolsOnly: true }),
    hosted: {
      execution,
      servers: [{ type: "http", name: "app_tools", url: "http://127.0.0.1:9999/mcp", headers: [] }],
      assertModelAllowed: () => undefined,
      release: async () => undefined,
      hostToolsOnly: { storageDirectory: root, allowedServerNames: ["app_tools"] }
    },
    open: openTransport,
    readBlob: async () => new Uint8Array(),
    catalogChanged: () => undefined,
    sessionCatalogChanged: () => undefined,
    emitBackground: async () => undefined
  });
  const hostEmit = vi.fn(async () => undefined);
  const hostContext: AdapterContext = {
    ...context,
    sessionId: "session-host-tools",
    target: { id: "virtual", backendId: "engine-host-tools", displayName: "Virtual", workspaceRoot: root, managed: true, trusted: false },
    hostedExecution: execution,
    emit: hostEmit
  };
  try {
    await hostToolsAdapter.createSession({ target: hostContext.target, providerId: "engine-host-tools", modelId: "default", fastMode: false, permissionMode: "ask" }, hostContext);
    expect(seenSessionNewMeta).toEqual({ joko: { hostToolsOnly: true, storageDirectory: root } });
    await hostToolsAdapter.send({ text: "Use app tool", disposition: "prompt", images: [], files: [], mentions: [] }, hostContext);
    // Unauthorized non-app tool call immediately stops the session
    peer.onData(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "native-d2d6", update: { sessionUpdate: "tool_call", toolCallId: "bad-1", name: "Bash", title: "Bash", status: "in_progress" } }
    }) + "\n");
    await vi.waitFor(() => expect(hostEmit).toHaveBeenCalledWith({ type: "done", outcome: "failed" }));
  } finally {
    await hostToolsAdapter.dispose();
    rmSync(root, { recursive: true, force: true });
  }

  // Own paired-computer ("device") ACP plugin engine allowed in ProviderGroupDirectory, while guest "share" remains forbidden
  const model = { providerId: "ext-acp", modelId: "default", displayName: "Default", api: "acp", contextWindow: 128_000, maxOutputTokens: 4096, supportsImages: false, thinkingLevels: [], cost: {} };
  const makeSource = (kind: "local" | "device" | "share", key: string, nodeId: string): ProviderGroupDirectorySource => ({
    key,
    kind,
    agentKind: ACP_ENGINE_KIND,
    backendId: "ext-acp",
    nativeBackendId: "ext-acp",
    providerId: "ext-acp",
    providerName: "Ext ACP",
    displayName: key,
    nodeId,
    available: true,
    remotelyEnabled: true,
    models: [model],
    assertCurrent: () => undefined
  });
  const localSrc = makeSource("local", "local:ext-acp", "local-node");
  const deviceSrc = makeSource("device", "device:mac:ext-acp", "mac-node");
  const shareSrc = makeSource("share", "share:guest:ext-acp", "guest-node");
  const directory = new ProviderGroupDirectory({
    ownerGeneration: () => "1",
    sources: () => [localSrc, deviceSrc, shareSrc],
    quotas: new ProviderGroupQuotaReader({ readLocal: async () => undefined, readRemote: async () => undefined }),
    running: () => 0
  });
  expect(directory.candidates({ backendId: "ext-acp", providerId: "ext-acp" }).map(item => item.key))
    .toEqual(["local:ext-acp", "device:mac:ext-acp"]);
  const deviceStatus = await directory.read(
    { key: deviceSrc.key, kind: "device", displayName: "Mac", backendId: "ext-acp", nativeBackendId: "ext-acp", providerId: "ext-acp", nodeId: "mac-node", capacity: 2, weight: 1, paused: false },
    { agentKind: ACP_ENGINE_KIND, modelId: "default", ownTask: true },
    new AbortController().signal
  );
  expect(deviceStatus.available).toBe(true);
  const shareStatus = await directory.read(
    { key: shareSrc.key, kind: "share", displayName: "Guest", backendId: "ext-acp", nativeBackendId: "ext-acp", providerId: "ext-acp", nodeId: "guest-node", capacity: 2, weight: 1, paused: false },
    { agentKind: ACP_ENGINE_KIND, modelId: "default", ownTask: true },
    new AbortController().signal
  );
  expect(shareStatus.available).toBe(false);
});

it("handles ACP elicitation/create form questions, validates schemas, blocks steering while pending, and disables elicitation under hostToolsOnly", async () => {
  const responses = new Map<number, Record<string, unknown>>();
  const steerCalls: Record<string, unknown>[] = [];
  let seenInitCapabilities: unknown;
  let peer!: JsonRpcRecordChannelHandlers;
  let running = false;
  let promptId = 0;

  const sendToAdapter = (targetPeer: JsonRpcRecordChannelHandlers, message: Record<string, unknown>) => {
    targetPeer.onData(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  };

  const adapter = new ExtensionAcpAdapter({
    id: "ext:elicit",
    name: "Elicit ACP",
    version: "1.0.0",
    generation: 1,
    approved: () => true,
    readBlob: async () => new Uint8Array(),
    emitBackground: async () => undefined,
    sessionCatalogChanged: () => undefined,
    catalogChanged: () => undefined,
    open: async () => ({
      transport: new StdioJsonRpcTransport({
        channelFactory: () => ({
          get running() { return running; },
          async start(handlers) { peer = handlers; running = true; },
          async close() { running = false; },
          async write(bytes, admission) {
            if (await admission?.beforeWrite?.() === false || admission?.finalBeforeWrite?.() === false) return;
            const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
            const id = parsed["id"] as number | undefined;
            const method = parsed["method"];
            if (typeof id === "number" && method === undefined) {
              responses.set(id, parsed);
              return;
            }
            queueMicrotask(() => {
              if (method === "initialize") {
                seenInitCapabilities = (parsed["params"] as Record<string, unknown>)?.["clientCapabilities"];
                sendToAdapter(peer, {
                  id,
                  result: {
                    protocolVersion: 1,
                    agentCapabilities: { promptCapabilities: { image: false } },
                    _meta: { steering: { supported: true } }
                  }
                });
              } else if (method === "session/new") {
                sendToAdapter(peer, { id, result: { sessionId: "native-elicit" } });
              } else if (method === "session/prompt") {
                promptId = id!;
              } else if (method === "_session/steering") {
                steerCalls.push(parsed["params"] as Record<string, unknown>);
                sendToAdapter(peer, { id, result: { outcome: "injected" } });
              } else if (method === "session/cancel") {
                if (promptId !== 0) {
                  const pending = promptId;
                  promptId = 0;
                  sendToAdapter(peer, { id: pending, result: { stopReason: "cancelled" } });
                }
              }
            });
          }
        })
      }),
      assertCurrent: () => undefined,
      release: async () => undefined
    })
  });

  const emit = vi.fn(async () => undefined);
  const requestInteraction = vi.fn();
  const target: TargetDescriptor = {
    id: "target-elicit", backendId: "ext:elicit", displayName: "Workspace", workspaceRoot: tmpdir(), managed: false, trusted: true
  };
  let context: AdapterContext = {
    sessionId: "sess-elicit", target, generation: 1, signal: new AbortController().signal, artifactCapacityBytes: 1024 * 1024,
    emit, requestInteraction, storeArtifact: async () => { throw new Error("unused"); }
  };

  let releasePending!: () => void;
  const pendingGate = new Promise<void>((resolve) => { releasePending = resolve; });

  try {
    expect((await adapter.describe()).capabilities.get("interaction.question")?.supported).toBe(true);
    const binding = await adapter.createSession({
      target, providerId: "ext:elicit", modelId: "default", permissionMode: "ask", fastMode: false
    }, context);
    context = { ...context, binding };
    expect(seenInitCapabilities).toEqual({ elicitation: { form: {} }, subagents: {} });

    await adapter.send({ text: "Start task", disposition: "prompt", images: [], files: [], mentions: [] }, {
      ...context, inputQueueItemId: "q-elicit-1", inputAttemptId: "a-elicit-1"
    });

    // 1. Single-select + multi-select + absorbed _other write-in + boolean + integer; also blocks steering while pending
    requestInteraction.mockImplementationOnce(async (payload) => {
      expect(payload).toMatchObject({
        id: expect.stringMatching(/^acp-elicitation-/u),
        kind: "question",
        fields: [
          expect.objectContaining({ id: "framework", kind: "single", allowOther: true, required: false }),
          expect.objectContaining({ id: "targets", kind: "multiple", allowOther: true, minimumSelections: 1, maximumSelections: 2 }),
          expect.objectContaining({ id: "strict", kind: "boolean", required: true }),
          expect.objectContaining({ id: "retries", kind: "text", required: true })
        ]
      });
      await pendingGate;
      return {
        kind: "question",
        answers: {
          framework: { kind: "single", selection: { kind: "other", text: "SolidJS" } },
          targets: { kind: "multiple", choiceIds: ["web"], otherText: "cli" },
          strict: { kind: "boolean", value: true },
          retries: { kind: "text", value: "3" }
        }
      } as const;
    });

    sendToAdapter(peer, {
      id: 701,
      method: "elicitation/create",
      params: {
        sessionId: "native-elicit",
        mode: "form",
        message: "Choose project options",
        requestedSchema: {
          type: "object",
          required: ["strict", "retries"],
          properties: {
            framework: { type: "string", title: "Framework", enum: ["react", "vue"], enumNames: ["React", "Vue"] },
            framework_other: { type: "string" },
            targets: { type: "array", title: "Targets", minItems: 1, maxItems: 2, items: { oneOf: [{ const: "web", title: "Web" }, { const: "ios", title: "iOS" }] } },
            targets_other: { type: "string" },
            strict: { type: "boolean", title: "Strict mode" },
            retries: { type: "integer", title: "Retries", minimum: 1, maximum: 5 }
          }
        }
      }
    });

    await vi.waitFor(() => expect(requestInteraction).toHaveBeenCalledTimes(1));

    // Steering MUST be refused locally while elicitation is waiting for answer
    await expect(adapter.send({
      text: "Steer while question open", disposition: "steer", images: [], files: [], mentions: []
    }, context)).rejects.toMatchObject({
      publicError: { code: "NATIVE_STEER_NOT_ACTIVE", stateMayHaveChanged: false }
    });
    expect(steerCalls).toHaveLength(0);

    // Resolve question and verify encoded response + steering unblocked
    releasePending();
    await vi.waitFor(() => expect(responses.has(701)).toBe(true));
    expect(responses.get(701)).toMatchObject({
      id: 701,
      result: {
        action: "accept",
        content: {
          framework_other: "SolidJS",
          targets: ["web"],
          targets_other: "cli",
          strict: true,
          retries: 3
        }
      }
    });

    // Now steering succeeds!
    await adapter.send({ text: "Steer after answer", disposition: "steer", images: [], files: [], mentions: [] }, context);
    expect(steerCalls).toHaveLength(1);

    // 2. Rejects unsupported mode ("url") and secret properties with -32602
    sendToAdapter(peer, { id: 702, method: "elicitation/create", params: { sessionId: "native-elicit", mode: "url", url: "https://example.test" } });
    sendToAdapter(peer, {
      id: 703,
      method: "elicitation/create",
      params: {
        sessionId: "native-elicit",
        mode: "form",
        requestedSchema: { type: "object", properties: { token: { type: "string", format: "password" } } }
      }
    });
    await vi.waitFor(() => expect(responses.has(702) && responses.has(703)).toBe(true));
    expect(responses.get(702)).toMatchObject({ id: 702, error: { code: -32602 } });
    expect(responses.get(703)).toMatchObject({ id: 703, error: { code: -32602 } });

    // 3. Schema invariant violation (out-of-range integer) encodes as decline, cancelled decision encodes as cancel
    requestInteraction.mockResolvedValueOnce({ kind: "question", answers: { retries: { kind: "text", value: "99" } } });
    sendToAdapter(peer, {
      id: 704,
      method: "elicitation/create",
      params: {
        sessionId: "native-elicit",
        mode: "form",
        requestedSchema: { type: "object", required: ["retries"], properties: { retries: { type: "integer", minimum: 1, maximum: 5 } } }
      }
    });
    await vi.waitFor(() => expect(responses.has(704)).toBe(true));
    expect(responses.get(704)).toMatchObject({ id: 704, result: { action: "decline" } });

    requestInteraction.mockResolvedValueOnce({ kind: "cancelled" });
    sendToAdapter(peer, {
      id: 705,
      method: "elicitation/create",
      params: {
        sessionId: "native-elicit",
        mode: "form",
        requestedSchema: { type: "object", properties: { note: { type: "string" } } }
      }
    });
    await vi.waitFor(() => expect(responses.has(705)).toBe(true));
    expect(responses.get(705)).toMatchObject({ id: 705, result: { action: "cancel" } });

    requestInteraction.mockResolvedValueOnce({ kind: "cancelled", questionDenial: "Relay to Lead" });
    sendToAdapter(peer, {
      id: 706, method: "elicitation/create", params: {
        sessionId: "native-elicit", mode: "form",
        requestedSchema: { type: "object", properties: { note: { type: "string" } } }
      }
    });
    await vi.waitFor(() => expect(responses.has(706)).toBe(true));
    expect(responses.get(706)).toMatchObject({ id: 706, result: { action: "decline" } });

    // Finish active turn cleanly
    const finished = promptId;
    promptId = 0;
    sendToAdapter(peer, { id: finished, result: { stopReason: "end_turn" } });
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
  } finally {
    releasePending();
    await adapter.dispose();
  }

  // 4. hostToolsOnly omits elicitation client capability and rejects elicitation/create with -32601
  const hostResponses = new Map<number, Record<string, unknown>>();
  let hostInitCaps: unknown;
  let hostPeer!: JsonRpcRecordChannelHandlers;
  let hostRunning = false;
  const hostRoot = tmpdir();
  const hostExecution: HostedExecution = {
    trust: "owner",
    workspace: { root: hostRoot, platform: "linux", shell: "bash", isGitRepository: false, additionalRoots: [] },
    source: { sessionId: "sess-host-only", targetId: "target-host-only", generation: 1 },
    channel: { endpoint: "http://127.0.0.1:1234/hosted-agent", bearer: "y".repeat(48) },
    assertCurrent() {}
  };
  const hostAdapter = new ExtensionAcpAdapter({
    id: "ext:elicit-host-only",
    name: "Host Only ACP",
    version: "1.0.0",
    generation: 1,
    approved: () => true,
    remoteWorkspace: () => ({ toolsOnSource: true, isolatedGuests: false, hostToolsOnly: true }),
    readBlob: async () => new Uint8Array(),
    emitBackground: async () => undefined,
    sessionCatalogChanged: () => undefined,
    catalogChanged: () => undefined,
    hosted: {
      execution: hostExecution,
      servers: [{ type: "http", name: "app-mcp", url: "http://127.0.0.1:4321/mcp", headers: [] }],
      release: async () => undefined,
      assertModelAllowed: () => undefined,
      hostToolsOnly: { storageDirectory: hostRoot }
    },
    open: async () => ({
      transport: new StdioJsonRpcTransport({
        channelFactory: () => ({
          get running() { return hostRunning; },
          async start(handlers) { hostPeer = handlers; hostRunning = true; },
          async close() { hostRunning = false; },
          async write(bytes, admission) {
            if (await admission?.beforeWrite?.() === false || admission?.finalBeforeWrite?.() === false) return;
            const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
            const id = parsed["id"] as number | undefined;
            const method = parsed["method"];
            if (typeof id === "number" && method === undefined) {
              hostResponses.set(id, parsed);
              return;
            }
            queueMicrotask(() => {
              if (method === "initialize") {
                hostInitCaps = (parsed["params"] as Record<string, unknown>)?.["clientCapabilities"];
                sendToAdapter(hostPeer, {
                  id,
                  result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } }
                });
              } else if (method === "session/new") {
                sendToAdapter(hostPeer, { id, result: { sessionId: "native-host-only" } });
              }
            });
          }
        })
      }),
      assertCurrent: () => undefined,
      release: async () => undefined
    })
  });
  const hostTarget: TargetDescriptor = {
    id: "target-host-only", backendId: "ext:elicit-host-only", displayName: "Host Only", workspaceRoot: hostRoot, managed: true, trusted: false
  };
  try {
    expect((await hostAdapter.describe()).capabilities.get("interaction.question")?.supported).toBe(false);
    await hostAdapter.createSession({
      target: hostTarget,
      providerId: "ext:elicit-host-only", modelId: "default", permissionMode: "ask", fastMode: false
    }, { ...context, sessionId: "sess-host-only", target: hostTarget, hostedExecution: hostExecution });
    expect(hostInitCaps).toEqual({});
    sendToAdapter(hostPeer, {
      id: 801,
      method: "elicitation/create",
      params: { sessionId: "native-host-only", mode: "form", requestedSchema: { type: "object", properties: { q: { type: "string" } } } }
    });
    await vi.waitFor(() => expect(hostResponses.has(801)).toBe(true));
    expect(hostResponses.get(801)).toMatchObject({ id: 801, error: { code: -32601 } });
  } finally {
    await hostAdapter.dispose();
  }
});

it("wires managed and global skills on local ACP adapters and uses materialized Source managed/ancestor skills without host leakage on hosted ACP", async () => {
  const root = mkdtempSync(join(tmpdir(), "joko-acp-d2d6-full-"));
  const repoRoot = join(root, "monorepo", "packages", "app");
  const ancestorSkillDir = join(root, "monorepo", ".agents", "skills", "team-ancestor");
  const managedSkillDir = join(root, "managed", "shadowed-skill");
  const globalSkillDir = join(root, "global-skills", "global-audit");
  const shadowWorkspace = join(root, "hosted-shadow");
  mkdirSync(join(repoRoot, ".agents", "skills", "shadowed-skill"), { recursive: true });
  mkdirSync(ancestorSkillDir, { recursive: true });
  mkdirSync(managedSkillDir, { recursive: true });
  mkdirSync(globalSkillDir, { recursive: true });
  mkdirSync(shadowWorkspace, { recursive: true });
  writeFileSync(join(root, "monorepo", ".git"), "gitdir: .git-stub\n");
  writeFileSync(
    join(repoRoot, ".agents", "skills", "shadowed-skill", "SKILL.md"),
    "---\nname: shadowed-skill\ndescription: Repo copy\n---\nREPO_COPY_BODY\n"
  );
  writeFileSync(
    join(ancestorSkillDir, "SKILL.md"),
    "---\nname: team-ancestor\ndescription: Ancestor workspace skill\n---\nANCESTOR_BODY\n"
  );
  writeFileSync(
    join(managedSkillDir, "SKILL.md"),
    "---\nname: shadowed-skill\ndescription: Approved managed copy\n---\nMANAGED_PRIORITY_BODY\n"
  );
  writeFileSync(
    join(globalSkillDir, "SKILL.md"),
    "---\nname: global-audit\ndescription: User global audit\n---\nGLOBAL_AUDIT_BODY\n"
  );

  const seenPrompts: string[] = [];
  let peer!: JsonRpcRecordChannelHandlers;
  let running = false;
  const openChannel = async () => ({
    transport: new StdioJsonRpcTransport({
      channelFactory: () => ({
        get running() { return running; },
        async start(handlers) { peer = handlers; running = true; },
        async close() { running = false; },
        async write(bytes, admission) {
          if (await admission?.beforeWrite?.() === false || admission?.finalBeforeWrite?.() === false) return;
          const { id, method, params } = JSON.parse(bytes.toString("utf8")) as { id: number; method: string; params: Record<string, unknown> };
          queueMicrotask(() => {
            if (method === "initialize") {
              peer.onData(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } }) + "\n");
            } else if (method === "session/new") {
              peer.onData(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: `native-${id}` } }) + "\n");
            } else if (method === "session/prompt") {
              const blocks = (params["prompt"] as Array<{ text?: string }>) ?? [];
              seenPrompts.push(blocks.map(block => block.text ?? "").join("\n---\n"));
              peer.onData(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }) + "\n");
            }
          });
        }
      })
    }),
    assertCurrent: () => undefined,
    release: async () => undefined
  });

  const emit = vi.fn(async () => undefined);
  const localTarget: TargetDescriptor = {
    id: "target-local-skills", backendId: "ext:local-skills", displayName: "App", workspaceRoot: repoRoot, managed: false, trusted: true
  };
  let localContext: AdapterContext = {
    sessionId: "sess-local-skills", target: localTarget, generation: 1, signal: new AbortController().signal, artifactCapacityBytes: 1024 * 1024,
    emit, requestInteraction: async () => ({ kind: "cancelled" }), storeArtifact: async () => { throw new Error("unused"); }
  };

  // 1. Local ACP adapter merges managed (highest priority), ancestor, repo, and global skills
  const localAdapter = new ExtensionAcpAdapter({
    id: "ext:local-skills",
    name: "Local Skills ACP",
    version: "1.0.0",
    generation: 1,
    approved: () => true,
    globalSkillDirs: [join(root, "global-skills")],
    resolveManagedSkills: async () => [{
      name: "shadowed-skill",
      description: "Approved managed copy",
      path: join(managedSkillDir, "SKILL.md"),
      scope: "user",
      managed: true
    }],
    open: openChannel,
    readBlob: async () => new Uint8Array(),
    catalogChanged: () => undefined,
    sessionCatalogChanged: () => undefined,
    emitBackground: async () => undefined
  });

  try {
    const binding = await localAdapter.createSession({
      target: localTarget, providerId: "ext:local-skills", modelId: "default", permissionMode: "ask", fastMode: false
    }, localContext);
    localContext = { ...localContext, binding };
    await localAdapter.send({ text: "/shadowed-skill inspect", disposition: "prompt", images: [], files: [], mentions: [] }, localContext);
    await vi.waitFor(() => expect(seenPrompts.length).toBe(1));
    expect(seenPrompts[0]).toContain("MANAGED_PRIORITY_BODY");
    expect(seenPrompts[0]).not.toContain("REPO_COPY_BODY");
    expect(seenPrompts[0]).toContain("team-ancestor");
    expect(seenPrompts[0]).toContain("global-audit");
  } finally {
    await localAdapter.dispose();
  }

  // 2. Cross-machine Source snapshots ancestor .agents/skills + materialized approved skills; hosted ACP isolates from execution host globals
  const { snapshotSourceInstructions } = await import("./hosted-agent-source-instructions.js");
  const { materializeHostedProjectFiles } = await import("./hosted-agent-project-files.js");
  const snapshotted = await snapshotSourceInstructions(localContext, {
    files: [
      { path: ".agents/skills/shadowed-skill/SKILL.md", content: "---\nname: shadowed-skill\ndescription: Repo copy\n---\nREPO_COPY_BODY\n" },
      { path: ".agents/skills/approved-deadbeef/SKILL.md", content: "---\nname: shadowed-skill\ndescription: Source approved managed\n---\nSOURCE_MANAGED_BODY\n" }
    ],
    nativeKind: ACP_ENGINE_KIND,
    assertCurrent: () => undefined,
    home: root
  });
  expect(snapshotted.some(file => file.path.includes("ancestor-") && file.path.endsWith("/team-ancestor/SKILL.md"))).toBe(true);
  const materialized = await materializeHostedProjectFiles({
    root: shadowWorkspace,
    files: snapshotted,
    assertCurrent: () => undefined
  });

  const aliases = join(shadowWorkspace, ".claude", "skills");
  mkdirSync(aliases, { recursive: true });
  symlinkSync(join(shadowWorkspace, ".agents", "skills", "approved-deadbeef"), join(aliases, "source-alias"),
    process.platform === "win32" ? "junction" : "dir");
  const hostedExecution: HostedExecution = {
    trust: "owner",
    workspace: { root: shadowWorkspace, platform: "linux", shell: "bash", isGitRepository: false, additionalRoots: [], contextFiles: materialized },
    source: { sessionId: "src-1", targetId: "tgt-1", generation: 1 },
    channel: { endpoint: "http://127.0.0.1:4321/hosted", bearer: "z".repeat(48) },
    assertCurrent() {}
  };
  const hostedAdapter = new ExtensionAcpAdapter({
    id: "ext:hosted-skills",
    name: "Hosted Skills ACP",
    version: "1.0.0",
    generation: 1,
    approved: () => true,
    remoteWorkspace: () => ({ toolsOnSource: true, isolatedGuests: false, hostToolsOnly: false }),
    // Deliberately provide host-local global/managed skill sources to verify hosted mode NEVER leaks them
    globalSkillDirs: [join(root, "global-skills")],
    resolveManagedSkills: async () => [{
      name: "host-leaked-skill",
      description: "Must never leak to hosted session",
      path: join(globalSkillDir, "SKILL.md"),
      scope: "user",
      managed: true
    }],
    hosted: {
      execution: hostedExecution,
      servers: [{ type: "http", name: "joko_workspace", url: "http://127.0.0.1:9999/mcp", headers: [] }],
      assertModelAllowed: () => undefined,
      release: async () => undefined
    },
    open: openChannel,
    readBlob: async () => new Uint8Array(),
    catalogChanged: () => undefined,
    sessionCatalogChanged: () => undefined,
    emitBackground: async () => undefined
  });
  const hostedTarget: TargetDescriptor = {
    id: "hosted-target-1", backendId: "ext:hosted-skills", displayName: "Hosted", workspaceRoot: shadowWorkspace, managed: true, trusted: false
  };
  let hostedContext: AdapterContext = {
    sessionId: "sess-hosted-skills", target: hostedTarget, generation: 1, signal: new AbortController().signal, artifactCapacityBytes: 1024 * 1024,
    hostedExecution, emit, requestInteraction: async () => ({ kind: "cancelled" }), storeArtifact: async () => { throw new Error("unused"); }
  };

  try {
    const binding = await hostedAdapter.createSession({
      target: hostedTarget, providerId: "ext:hosted-skills", modelId: "default", permissionMode: "ask", fastMode: false
    }, hostedContext);
    hostedContext = { ...hostedContext, binding };
    emit.mockClear();
    await hostedAdapter.send({ text: "/source-alias run", disposition: "prompt", images: [], files: [], mentions: [] }, hostedContext);
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    expect(seenPrompts).toHaveLength(2);
    const hostedBlocks = seenPrompts[1]!.split("\n---\n");
    const skillsBriefing = hostedBlocks.find(block => block.includes("<available_skills>")) ?? "";
    const expandedSkill = hostedBlocks.find(block => block.includes("<skill ")) ?? "";
    expect(skillsBriefing).toContain("approved-deadbeef");
    expect(skillsBriefing).not.toContain("source-alias");
    expect(skillsBriefing).toContain("team-ancestor");
    expect(skillsBriefing).not.toContain("global-audit");
    expect(skillsBriefing).not.toContain("host-leaked-skill");
    expect(expandedSkill).toContain("SOURCE_MANAGED_BODY");
    expect(expandedSkill).not.toContain("REPO_COPY_BODY");
    emit.mockClear();
    await hostedAdapter.send({ text: "/shadowed-skill again", disposition: "prompt", images: [], files: [], mentions: [] }, hostedContext);
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith({ type: "done", outcome: "completed" }));
    expect(seenPrompts).toHaveLength(3);
    expect(seenPrompts[2]).toContain("SOURCE_MANAGED_BODY");
    expect(seenPrompts[2]).not.toContain("REPO_COPY_BODY");
  } finally {
    await hostedAdapter.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

it("negotiates sessionParams.systemPrompt (append) and confirmed contextSnapshot, falling back to first-turn briefing on legacy engines", async () => {
  const root = mkdtempSync(join(tmpdir(), "joko-acp-d2d3-"));
  const skillDir = join(root, ".agents", "skills", "inspect-code");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), "---\nname: inspect-code\ndescription: Inspect code\n---\nBody\n");
  const target: TargetDescriptor = { id: "target-d2d3", backendId: "ext:d2d3", displayName: "D2D3", workspaceRoot: root, managed: false, trusted: true };

  async function runScenario(opts: {
    readonly initResult: Record<string, unknown>;
    readonly sessionNewMeta?: Record<string, unknown>;
    readonly dropSupportOnResume?: boolean;
    readonly snapshotText?: string;
    readonly systemPromptText?: string;
    readonly onApplied?: (id: string) => void;
    readonly hostToolsOnly?: boolean;
  }) {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    let peer!: JsonRpcRecordChannelHandlers;
    let running = false;
    const open = vi.fn(async () => ({
      transport: new StdioJsonRpcTransport({
        channelFactory: () => ({
          get running() { return running; },
          async start(handlers) { peer = handlers; running = true; },
          async close() { running = false; },
          async write(bytes, admission) {
            if (await admission?.beforeWrite?.() === false || admission?.finalBeforeWrite?.() === false) return;
            const { id, method, params } = JSON.parse(bytes.toString("utf8")) as { id: number; method: string; params: Record<string, unknown> };
            requests.push({ method, params });
            if (method === "initialize") {
              const resumed = opts.dropSupportOnResume && requests.some(req => req.method === "session/new");
              const caps = resumed ? { agentCapabilities: { loadSession: true } } : opts.initResult;
              peer.onData(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, ...caps } }) + "\n");
            } else if (method === "session/new" || method === "session/load") {
              const sessionNewMeta = opts.dropSupportOnResume ? params["_meta"] : opts.sessionNewMeta;
              peer.onData(JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: { sessionId: "sess-native-1", ...(sessionNewMeta ? { _meta: sessionNewMeta } : {}) }
              }) + "\n");
            } else if (method === "session/prompt") {
              peer.onData(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }) + "\n");
            }
          }
        })
      }),
      assertCurrent() {},
      release: async () => {}
    }));
    const hostedExecution: HostedExecution | undefined = opts.hostToolsOnly ? {
      trust: "guest", guestHome: root, providerId: "ext:d2d3", modelIds: ["default"],
      workspace: { root, platform: "linux", shell: "bash", isGitRepository: false, additionalRoots: [] },
      source: { sessionId: "src", targetId: "target-d2d3", generation: 1 },
      channel: { endpoint: "http://127.0.0.1:1/hosted", bearer: "k".repeat(48) }, assertCurrent() {}
    } : undefined;
    const adapter = new ExtensionAcpAdapter({
      id: "ext:d2d3", name: "D2D3", generation: 1, approved: () => true,
      globalSkillDirs: [],
      ...(opts.systemPromptText !== undefined ? { resolveSessionSystemPrompt: () => opts.systemPromptText } : {}),
      ...(opts.dropSupportOnResume ? { contextSnapshots: new AcpContextSnapshots() } : {}),
      ...(opts.snapshotText !== undefined ? {
        resolveContextSnapshot: () => ({ snapshotId: "snap-1", text: opts.snapshotText!, onApplied: opts.onApplied })
      } : {}),
      ...(hostedExecution ? {
        remoteWorkspace: () => ({ toolsOnSource: true, isolatedGuests: true, hostToolsOnly: true }),
        hosted: {
          execution: hostedExecution,
          servers: [{ type: "http", name: "app", url: "http://127.0.0.1:999/mcp", headers: [] }],
          assertModelAllowed() {},
          release: async () => {},
          hostToolsOnly: { storageDirectory: root }
        }
      } : {}),
      open, readBlob: async () => new Uint8Array(), catalogChanged() {}, sessionCatalogChanged() {}, emitBackground: async () => {}
    });
    const sessionTarget = hostedExecution ? { ...target, managed: true, trusted: false } : target;
    let context: AdapterContext = {
      sessionId: "task-d2d3", target: sessionTarget, generation: 1, signal: new AbortController().signal,
      ...(hostedExecution ? { hostedExecution } : {}),
      emit: async () => {}, requestInteraction: async () => ({ kind: "cancelled" }),
      artifactCapacityBytes: 1024, storeArtifact: async () => { throw new Error("unused"); }
    };
    try {
      const binding = await adapter.createSession({
        target: sessionTarget, providerId: "ext:d2d3", modelId: "default", permissionMode: "ask", fastMode: false
      }, context);
      context = { ...context, binding };
      await adapter.send({ text: "hello", disposition: "prompt", images: [], files: [], mentions: [] }, context);
      await vi.waitFor(() => expect(requests.some(req => req.method === "session/prompt")).toBe(true));
      if (opts.dropSupportOnResume) {
        for (const text of ["after downgrade", "after delivery"]) {
          await vi.waitFor(() => expect(adapter.readLiveTurnRunning(binding, context)).toBe(false));
          await adapter.detachSession(binding, context);
          await adapter.resumeSession(binding, context);
          await adapter.send({ text, disposition: "prompt", images: [], files: [], mentions: [] }, context);
        }
      }
      return requests;
    } finally {
      await adapter.dispose();
    }
  }

  try {
    const snapshots = new AcpContextSnapshots();
    const local: AdapterContext = {
      sessionId: "task-d2d3", target, generation: 1, signal: new AbortController().signal,
      emit: async () => {}, requestInteraction: async () => ({ kind: "cancelled" }),
      artifactCapacityBytes: 1024, storeArtifact: async () => { throw new Error("unused"); }
    };
    const account = { id: "original", directory: root, providerId: "engine" };
    const open = (id = "original", servers = ["a", "b"], context = local) =>
      snapshots.open(context, 1, { ...account, id }, "native", servers);
    const created = snapshots.open(local, 1, account, undefined, ["b", "a", "b"]).read("briefing");
    expect(open().legacyDispatched).toBeUndefined();
    created.onApplied!("native");
    expect(open().read("briefing").snapshotId).toBe(created.snapshotId);
    expect(open().read("new instructions").snapshotId).not.toBe(created.snapshotId);
    expect(open("another").read("briefing").snapshotId).not.toBe(created.snapshotId);
    expect(open("original", ["a"]).read("briefing").snapshotId).not.toBe(created.snapshotId);
    expect(open("original", ["a", "b"], { ...local, sessionId: "another" }).legacyDispatched).toBeUndefined();
    expect(open("original", ["a", "b"], { ...local, target: { ...target, workspaceRoot: join(root, "other") } }).legacyDispatched).toBeUndefined();
    const stale = open().legacyDispatched!;
    open().read("new instructions").onApplied!("native");
    stale();
    expect(open().legacyDispatched).toBeDefined();
    open().legacyDispatched!();
    expect(open().legacyDispatched).toBeUndefined();
    snapshots.clear();
    expect(open().read("briefing").snapshotId).not.toBe(created.snapshotId);

    // 1. Explicit object `sessionCapabilities.systemPrompt` negotiates append system prompt and avoids duplicate first-turn briefing.
    const negotiated = await runScenario({
      initResult: { agentCapabilities: { sessionCapabilities: { systemPrompt: {} } } },
      systemPromptText: "Session policy: be concise."
    });
    const newReq = negotiated.find(req => req.method === "session/new")!;
    expect(newReq.params["systemPrompt"]).toEqual({
      mode: "append",
      content: [{ type: "text", text: expect.stringContaining("Session policy: be concise.") }]
    });
    expect((newReq.params["systemPrompt"] as { content: [{ text: string }] }).content[0].text).toContain("inspect-code");
    const promptReq = negotiated.find(req => req.method === "session/prompt")!;
    expect(promptReq.params["prompt"]).toEqual([{ type: "text", text: "hello" }]);

    // 2. Non-object `systemPrompt: true` does NOT negotiate systemPrompt — falls back to first-turn prefix injection.
    const legacy = await runScenario({
      initResult: { agentCapabilities: { sessionCapabilities: { systemPrompt: true } } },
      systemPromptText: "Session policy: legacy fallback."
    });
    expect(legacy.find(req => req.method === "session/new")!.params["systemPrompt"]).toBeUndefined();
    const legacyPromptTexts = (legacy.find(req => req.method === "session/prompt")!.params["prompt"] as Array<{ text: string }>).map(b => b.text);
    expect(legacyPromptTexts[0]).toBe("Session policy: legacy fallback.");
    expect(legacyPromptTexts.some(t => t.includes("inspect-code"))).toBe(true);
    expect(legacyPromptTexts.at(-1)).toBe("hello");

    // 3. Confirmed `_meta.joko.contextSnapshot` succeeds and calls onApplied; unconfirmed snapshot fails closed.
    const onApplied = vi.fn();
    const snapOk = await runScenario({
      initResult: { _meta: { joko: { contextSnapshot: { version: 1, maxUtf8Bytes: 4096 } } } },
      sessionNewMeta: { joko: { contextSnapshot: { snapshotId: "snap-1" } } },
      snapshotText: "Confirmed snapshot body",
      systemPromptText: "Should not send when snapshot applies",
      onApplied
    });
    expect(snapOk.find(req => req.method === "initialize")!.params["_meta"]).toEqual({ joko: { contextSnapshot: { version: 1 } } });
    expect(snapOk.find(req => req.method === "session/new")!.params["_meta"]).toEqual({
      joko: { contextSnapshot: { version: 1, snapshotId: "snap-1", text: "Confirmed snapshot body" } }
    });
    expect(snapOk.find(req => req.method === "session/new")!.params["systemPrompt"]).toBeUndefined();
    expect(snapOk.find(req => req.method === "session/prompt")!.params["prompt"]).toEqual([{ type: "text", text: "hello" }]);
    expect(onApplied).toHaveBeenCalledWith("sess-native-1");

    await expect(runScenario({
      initResult: { _meta: { joko: { contextSnapshot: { version: 1, maxUtf8Bytes: 4096 } } } },
      sessionNewMeta: { joko: { contextSnapshot: { snapshotId: "wrong-id" } } },
      snapshotText: "Must fail closed when unconfirmed"
    })).rejects.toThrow(/context snapshot/i);

    // 4. Oversized snapshot falls back to append systemPrompt.
    const oversized = await runScenario({
      initResult: {
        agentCapabilities: { sessionCapabilities: { systemPrompt: {} } },
        _meta: { joko: { contextSnapshot: { version: 1, maxUtf8Bytes: 8 } } }
      },
      snapshotText: "This snapshot exceeds 8 UTF-8 bytes",
      systemPromptText: "Fallback append prompt"
    });
    expect(oversized.find(req => req.method === "session/new")!.params["_meta"]).toBeUndefined();
    expect(oversized.find(req => req.method === "session/new")!.params["systemPrompt"]).toMatchObject({ mode: "append" });

    const atLimit = "界".repeat(10_922) + "ab";
    expect(Buffer.byteLength(atLimit, "utf8")).toBe(32_768);
    const generous = { _meta: { joko: { contextSnapshot: { version: 1, maxUtf8Bytes: 262_144 } } } };
    const exact = await runScenario({ initResult: generous, snapshotText: atLimit,
      sessionNewMeta: { joko: { contextSnapshot: { snapshotId: "snap-1" } } } });
    expect(exact.find(req => req.method === "session/new")!.params["_meta"]).toMatchObject({
      joko: { contextSnapshot: { snapshotId: "snap-1", text: atLimit } }
    });
    const tooLarge = await runScenario({ initResult: generous, snapshotText: atLimit + "c", systemPromptText: "Original policy" });
    expect(tooLarge.find(req => req.method === "session/new")!.params["_meta"]).toBeUndefined();
    expect(tooLarge.find(req => req.method === "session/prompt")!.params["prompt"]).toEqual([
      { type: "text", text: "Original policy" }, { type: "text", text: expect.stringContaining("inspect-code") }, { type: "text", text: "hello" }
    ]);

    const downgrade = await runScenario({ initResult: generous, dropSupportOnResume: true, systemPromptText: "Scoped instructions" });
    expect(downgrade.filter(row => row.method === "session/load").map(row => row.params["_meta"])).toEqual([undefined, undefined]);
    expect(downgrade.filter(row => row.method === "session/prompt").map(row => row.params["prompt"])).toEqual([
      [{ type: "text", text: "hello" }],
      [{ type: "text", text: "Scoped instructions" }, { type: "text", text: expect.stringContaining("inspect-code") },
        { type: "text", text: "after downgrade" }],
      [{ type: "text", text: "after delivery" }]
    ]);

    // 5. hostToolsOnly never sends systemPrompt or contextSnapshot even when advertised.
    const isolated = await runScenario({
      initResult: {
        agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { systemPrompt: {} } },
        _meta: { joko: { contextSnapshot: { version: 1, maxUtf8Bytes: 4096 } } }
      },
      snapshotText: "Must never leak in hostToolsOnly",
      systemPromptText: "Must never leak in hostToolsOnly",
      hostToolsOnly: true
    });
    expect(isolated.find(req => req.method === "initialize")!.params["_meta"]).toBeUndefined();
    const isolatedNew = isolated.find(req => req.method === "session/new")!;
    expect(isolatedNew.params["systemPrompt"]).toBeUndefined();
    expect(isolatedNew.params["_meta"]).toEqual({ joko: { hostToolsOnly: true, storageDirectory: root } });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
