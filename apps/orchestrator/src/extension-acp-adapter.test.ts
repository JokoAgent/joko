import { StdioJsonRpcTransport, type JsonRpcRecordChannelHandlers } from "@joko/adapter-codex";
import type { AdapterContext } from "@joko/core";
import { expect, it, vi } from "vitest";
import { ExtensionAcpAdapter, type ExtensionAcpAdapterOptions } from "./extension-acp-adapter.js";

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
