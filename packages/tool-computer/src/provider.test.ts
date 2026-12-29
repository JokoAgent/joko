import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { COMPUTER_TEXT_CORPUS } from "./i18n/input.test-fixture.js";

import {
  ComputerToolProvider as PublicComputerToolProvider,
  ComputerToolProviderError,
  STALE_WINDOW_SCREENSHOT_MAX_AGE_MS,
  TEMP_SCREENSHOT_DIR_PREFIX,
  isStaleComputerTransportError,
  type ComputerMcpConnection,
  type ComputerMcpConnectionFactoryInput,
  type ComputerMcpToolPage,
  type ComputerToolCallResult
} from "./provider.js";
import {
  CLICK_ACTIONS,
  COMPUTER_PUBLIC_TOOLS,
  COMPUTER_TOOL_NAMES,
  RUN_STEPS_ALLOWED_TOOLS
} from "./catalog.js";
const driverContract = JSON.parse(readFileSync(new URL("./fixtures/driver-contract-0.23.2-win32.json", import.meta.url), "utf8")) as ComputerMcpToolPage;
import { ComputerProcessError } from "./process-runner.js";
import { ComputerRuntime } from "./runtime.js";
import { ComputerWindowZooms, zoomCrop } from "./window-zoom.js";

class ComputerToolProvider extends PublicComputerToolProvider {
  constructor(options: ConstructorParameters<typeof PublicComputerToolProvider>[0] = {}) {
    super({ ...options, catalogMode: "dynamic" });
  }
}

class UndecoratedComputerToolProvider extends PublicComputerToolProvider {
  constructor(options: ConstructorParameters<typeof PublicComputerToolProvider>[0] = {}) {
    const runtime = options.runtime ?? new ComputerRuntime({
      platform: options.platform, executablePath: options.executablePath, environment: options.environment
    });
    // The fake driver's HWNDs do not refer to real windows. Focus-specific
    // cases supply their own runtime and exercise its command runner.
    if (!options.runtime) vi.spyOn(runtime, "windowsFocus").mockResolvedValue("ordinary");
    super({ ...options, runtime, decorateCursor: false });
  }
}

describe("ComputerToolProvider sessions", () => {
  it("creates one independent MCP transport per Session with a scrubbed environment", async () => {
    const harness = connectionHarness([new FakeConnection(), new FakeConnection()]);
    const provider = new ComputerToolProvider({
      executablePath: "/runtime/bin/driver",
      platform: "linux",
      environment: {
        HOME: "/home/joko",
        PATH: "/bin",
        OPENAI_API_KEY: "must-not-cross-the-boundary",
        HTTPS_PROXY: "https://credential@example.test"
      },
      connectionFactory: harness.factory,
      idFactory: sequenceIds("fence-a", "fence-b")
    });

    const [first, second] = await Promise.all([
      provider.openSession("session-a"),
      provider.openSession("session-b")
    ]);

    expect(first).toEqual({ sessionId: "session-a", generation: 1, token: "fence-a" });
    expect(second).toEqual({ sessionId: "session-b", generation: 1, token: "fence-b" });
    expect(harness.inputs).toEqual([
      {
        sessionId: "session-a",
        command: "/runtime/bin/driver",
        arguments: ["mcp"],
        environment: { HOME: "/home/joko", PATH: "/bin" },
        startupTimeoutMs: 10_000,
        requestTimeoutMs: 45_000
      },
      {
        sessionId: "session-b",
        command: "/runtime/bin/driver",
        arguments: ["mcp"],
        environment: { HOME: "/home/joko", PATH: "/bin" },
        startupTimeoutMs: 10_000,
        requestTimeoutMs: 45_000
      }
    ]);
    expect(provider.activeSessionCount).toBe(2);
  });

  it("deduplicates concurrent opens for the same Session", async () => {
    const connection = new FakeConnection({
      connect: async () => new Promise<void>((resolve) => queueMicrotask(resolve))
    });
    const harness = connectionHarness([connection]);
    const provider = new ComputerToolProvider({
      connectionFactory: harness.factory,
      idFactory: () => "one-fence"
    });

    const [first, second] = await Promise.all([
      provider.openSession("same-session"),
      provider.openSession("same-session")
    ]);

    expect(first).toBe(second);
    expect(harness.inputs).toHaveLength(1);
    expect(connection.connectCount).toBe(1);
  });

  it("retires an exited SDK transport without end_session and creates a new generation for the original task", async () => {
    const servers: Server[] = [];
    const connect = Client.prototype.connect;
    const handshake = vi.spyOn(Client.prototype, "connect").mockImplementation(async function (this: Client, _stdio, options) {
      const [local, remote] = InMemoryTransport.createLinkedPair();
      const server = new Server({ name: "test-driver", version: "1.0.0" }, { capabilities: { tools: {} } });
      servers.push(server);
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: "discovery", inputSchema: { type: "object" as const } }]
      }));
      server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text" as const, text: "ready" }] }));
      await server.connect(remote);
      return connect.call(this, local, options);
    });
    const dispatch = vi.spyOn(Client.prototype, "callTool");
    const provider = new ComputerToolProvider({ executablePath: "/fixtures/owned-mcp" });
    try {
      const original = await provider.openSession("sdk-exit");
      await expect(provider.listTools(original)).resolves.toMatchObject([{ name: "discovery" }]);
      await servers[0]!.close();
      await vi.waitFor(() => expect(provider.activeSessionCount).toBe(0), { timeout: 1_000 });
      expect(() => provider.listTools(original)).toThrowError(ComputerToolProviderError);
      const replacement = await provider.openSession("sdk-exit");
      expect(replacement.generation).toBe(original.generation + 1);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await provider.callTool(replacement, "discovery", {})).toMatchObject({ content: [{ text: "ready" }] });
      await provider.closeSession(replacement);
      expect(dispatch.mock.calls.map(([request]) => request.name)).toEqual(["discovery", "end_session"]);
      expect(handshake).toHaveBeenCalledTimes(2);
    } finally {
      await provider.closeAll();
      await Promise.all(servers.map(server => server.close()));
      dispatch.mockRestore();
      handshake.mockRestore();
    }
  });

  it("ignores an old transport close after a read reconnect and limits teardown of an unresponsive driver", async () => {
    const first = new FakeConnection({ callTool: async () => { throw new Error("connection closed"); } });
    const second = new FakeConnection({ callTool: async (name, _args, signal) => {
      if (name !== "end_session") return { structuredContent: { ok: true, windows: [] } };
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("Disposed", "AbortError")), { once: true });
      });
    } });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([first, second]).factory });
    const fence = await provider.openSession("late-close");
    await provider.callTool(fence, "list_windows", {});
    first.disconnect.abort();
    await Promise.resolve();
    expect(provider.activeSessionCount).toBe(1);
    expect(await provider.openSession("late-close")).toBe(fence);
    vi.useFakeTimers();
    try {
      const closed = provider.closeSession(fence);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(second.closeCount).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(second.closeCount).toBe(1);
      expect(second.callRequests.find(request => request.name === "end_session")?.signal?.aborted).toBe(true);
      await closed;
    } finally { vi.useRealTimers(); }
  });

  it("allows an input in flight to report uncertain delivery when its driver exits before the SDK rejects", async () => {
    const first = new FakeConnection({ callTool: async () => {
      first.disconnect.abort();
      await Promise.resolve();
      throw new Error("Connection closed");
    } });
    const next = new FakeConnection({ callTool: async () => ({ structuredContent: { ok: true, elements: [] } }) });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([first, next]).factory });
    const fence = await provider.openSession("lost-click");
    try {
      expect(await provider.callTool(fence, "click", { pid: 7, window_id: 3, x: 2, y: 1 }))
        .toMatchObject({ isError: true, structuredContent: { errorCode: "ACTION_OUTCOME_UNKNOWN",
          outcome: { status: "unknown" }, postcheck: { ok: true } } });
      expect(first.callRequests.map(call => call.name)).toEqual(["click"]);
      expect(next.callRequests.map(call => call.name)).toEqual(["get_window_state"]);
      expect((await provider.openSession("lost-click")).generation).toBe(fence.generation + 1);
      expect(first.closeCount).toBe(1);
    } finally { await provider.closeAll(); }
  });

  it("never publishes a disconnected handshake or retires a replacement on a delayed notification", async () => {
    const first = new FakeConnection({ connect: async () => { first.disconnect.abort(); } });
    const second = new FakeConnection({ callTool: async () => {
      second.disconnect.abort();
      throw new Error("Connection closed");
    } });
    const third = new FakeConnection({ callTool: async () => ({ structuredContent: { ok: true, windows: [] } }) });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([first, second, third]).factory });
    try {
      await expect(provider.openSession("read")).rejects.toMatchObject({ code: "connect_failed" });
      expect(provider.activeSessionCount).toBe(0);
      const fence = await provider.openSession("read");
      await provider.callTool(fence, "list_windows", {});
      expect(await provider.openSession("read")).toBe(fence);
      expect(second.callRequests.map(call => call.name)).toEqual(["list_windows"]);
      expect(third.callRequests.map(call => call.name)).toEqual(["list_windows"]);
      third.disconnect.abort();
      await provider.closeProductSession("read");
      expect(provider.activeSessionCount).toBe(0);
      expect([first, second, third].map(item => item.closeCount)).toEqual([1, 1, 1]);
    } finally { await provider.closeAll(); }
  });

  it("reserves the runtime throughout opening, failed handshake cleanup, and a retired transport", async () => {
    const run = vi.fn(async () => { throw new Error("unavailable"); });
    const runtime = new ComputerRuntime({ platform: "linux", pathExists: () => true, runner: { run } });
    let finish!: () => void;
    const connecting = new Promise<void>(resolve => { finish = resolve; });
    let closed!: () => void;
    const closing = new Promise<void>(resolve => { closed = resolve; });
    const first = new FakeConnection({
      connect: async () => { await connecting; throw new Error("lost"); },
      close: () => closing
    });
    let retired!: () => void;
    const retiring = new Promise<void>(resolve => { retired = resolve; });
    const second = new FakeConnection({ close: () => retiring });
    const provider = new ComputerToolProvider({ runtime, connectionFactory: connectionHarness([first, second]).factory });
    const opening = provider.openSession("pending");
    await expect(runtime.updateWhileIdle()).resolves.toEqual({ kind: "busy" });
    finish();
    await waitUntil(() => first.closeCount === 1);
    await expect(runtime.updateWhileIdle()).resolves.toEqual({ kind: "busy" });
    closed();
    await expect(opening).rejects.toMatchObject({ code: "connect_failed" });
    await provider.openSession("next");
    second.disconnect.abort();
    await waitUntil(() => second.closeCount === 1);
    await expect(runtime.updateWhileIdle()).resolves.toEqual({ kind: "busy" });
    expect(run).not.toHaveBeenCalled();
    retired();
    await waitUntil(() => provider.activeSessionCount === 0);
    await new Promise<void>(resolve => setImmediate(resolve));
    await expect(runtime.updateWhileIdle()).resolves.toEqual({ kind: "unavailable" });
    expect(run).toHaveBeenCalledTimes(1);
    await provider.closeAll();
  });

  it("waits for a background replacement before creating a connection and respects cancellation", async () => {
    const runtime = new ComputerRuntime();
    let finish!: () => void;
    const installing = new Promise<void>(resolve => { finish = resolve; });
    const gate = vi.spyOn(runtime, "backgroundInstallation", "get").mockReturnValue(installing);
    const harness = connectionHarness([new FakeConnection()]);
    const provider = new ComputerToolProvider({ runtime, connectionFactory: harness.factory });
    const abort = new AbortController();
    const revoked = expect(provider.openSession("revoked")).rejects.toMatchObject({ name: "AbortError" });
    await provider.closeProductSession("revoked");
    await revoked;
    const shutdown = expect(provider.openSession("shutdown")).rejects.toMatchObject({ name: "AbortError" });
    await provider.closeAll();
    await shutdown;
    const first = provider.openSession("aborted", abort.signal);
    const next = provider.openSession("next");
    abort.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(harness.inputs).toEqual([]);
    gate.mockRestore();
    finish();
    await expect(next).resolves.toMatchObject({ sessionId: "next" });
    expect(harness.inputs).toHaveLength(1);
    await provider.closeAll();
  });

  it("closes a Session, fences the old handle, and increments its generation when reopened", async () => {
    const firstConnection = new FakeConnection();
    const secondConnection = new FakeConnection();
    const harness = connectionHarness([firstConnection, secondConnection]);
    const provider = new ComputerToolProvider({
      connectionFactory: harness.factory,
      idFactory: sequenceIds("first-fence", "second-fence")
    });
    const first = await provider.openSession("reused-session");

    await provider.closeSession(first);
    expect(firstConnection.closeCount).toBe(1);
    expect(provider.activeSessionCount).toBe(0);
    expect(() => provider.listTools(first)).toThrowError(ComputerToolProviderError);

    const second = await provider.openSession("reused-session");
    expect(second).toEqual({
      sessionId: "reused-session",
      generation: 2,
      token: "second-fence"
    });
    expect(secondConnection.connectCount).toBe(1);
  });

  it("aborts in-flight work before closing its transport", async () => {
    let operationSignal: AbortSignal | undefined;
    const connection = new FakeConnection({
      listTools: async (_cursor, signal) => {
        operationSignal = signal;
        return new Promise<ComputerMcpToolPage>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("cancelled", "AbortError")),
            { once: true }
          );
        });
      }
    });
    const provider = new ComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");
    const pending = provider.listTools(fence);
    await waitUntil(() => operationSignal !== undefined);

    await provider.closeSession(fence);

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(operationSignal?.aborted).toBe(true);
    expect(connection.closeCount).toBe(1);
  });

  it("closes all active transports", async () => {
    const first = new FakeConnection();
    const second = new FakeConnection();
    const provider = new ComputerToolProvider({
      connectionFactory: connectionHarness([first, second]).factory,
      idFactory: sequenceIds("one", "two")
    });
    await provider.openSession("one");
    await provider.openSession("two");

    await provider.closeAll();

    expect(first.closeCount).toBe(1);
    expect(second.closeCount).toBe(1);
    expect(provider.activeSessionCount).toBe(0);
  });

  it("closes transports that are still opening and gates new opens until closure finishes", async () => {
    let finishConnect: (() => void) | undefined;
    const first = new FakeConnection({
      connect: async () => new Promise<void>((resolve) => { finishConnect = resolve; })
    });
    const second = new FakeConnection();
    const harness = connectionHarness([first, second]);
    const provider = new ComputerToolProvider({
      connectionFactory: harness.factory,
      idFactory: sequenceIds("opening-fence", "later-fence")
    });
    const opening = provider.openSession("opening");
    await waitUntil(() => finishConnect !== undefined);

    const closing = provider.closeAll();
    const laterOpening = provider.openSession("later");
    expect(harness.inputs).toHaveLength(1);
    finishConnect?.();

    await opening;
    await closing;
    const later = await laterOpening;
    expect(first.closeCount).toBe(1);
    expect(later).toEqual({ sessionId: "later", generation: 1, token: "later-fence" });
    expect(second.connectCount).toBe(1);
  });

  it("retires an opening product session before reusing its identity", async () => {
    let finishConnect!: () => void;
    const first = new FakeConnection({ connect: () => new Promise<void>(resolve => { finishConnect = resolve; }) });
    const second = new FakeConnection();
    const provider = new ComputerToolProvider({
      connectionFactory: connectionHarness([first, second]).factory,
      idFactory: sequenceIds("retired", "replacement")
    });
    const opening = provider.openSession("session");
    const closing = provider.closeProductSession("session");
    const reopening = provider.openSession("session");
    expect(second.connectCount).toBe(0);
    finishConnect();

    const original = await opening;
    await closing;
    expect(first.closeCount).toBe(1);
    expect(() => provider.listTools(original)).toThrowError(ComputerToolProviderError);
    await expect(reopening).resolves.toMatchObject({ generation: 2, token: "replacement" });
    expect(provider.activeSessionCount).toBe(1);
    await provider.closeAll();
  });
});

describe("ComputerToolProvider tool discovery and calls", () => {
  it("reads the dynamic paginated tool catalog and returns defensive copies", async () => {
    const inputSchema = { type: "object", properties: { key: { type: "string" } } };
    const connection = new FakeConnection({
      listTools: async (cursor) => cursor === undefined
        ? {
            tools: [{
              name: "screen.capture",
              title: "Capture\0 Screen",
              description: "Read the active display",
              inputSchema
            }],
            nextCursor: "next"
          }
        : {
            tools: [{ name: "pointer.click", inputSchema: { type: "object" } }]
          }
    });
    const provider = new ComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");

    const tools = await provider.listTools(fence);
    (inputSchema.properties.key as { type: string }).type = "number";

    expect(connection.listRequests.map(({ cursor }) => cursor)).toEqual([undefined, "next"]);
    expect(tools).toEqual([
      {
        name: "screen.capture",
        title: "Capture Screen",
        description: "Read the active display",
        inputSchema: { type: "object", properties: { key: { type: "string" } } }
      },
      { name: "pointer.click", inputSchema: { type: "object" } }
    ]);
  });

  it("re-reads the catalog before each call and passes a bounded clone of arguments", async () => {
    let catalogReads = 0;
    const connection = new FakeConnection({
      listTools: async () => {
        catalogReads += 1;
        return { tools: [{ name: "pointer.click", inputSchema: { type: "object" } }] };
      },
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] })
    });
    const provider = new ComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");
    const point = { x: 12, y: 34 };

    const pending = provider.callTool(fence, "pointer.click", { point });
    point.x = 999;
    const response = await pending;
    await provider.callTool(fence, "pointer.click", { point: { x: 2, y: 3 } });

    expect(response).toEqual({ content: [{ type: "text", text: "ok" }] });
    expect(catalogReads).toBe(2);
    expect(connection.callRequests[0]).toMatchObject({
      name: "pointer.click",
      arguments: { point: { x: 12, y: 34 } }
    });
  });

  it("rejects tools absent from the latest catalog", async () => {
    const connection = new FakeConnection({
      listTools: async () => ({ tools: [{ name: "screen.capture", inputSchema: {} }] })
    });
    const provider = new ComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");

    await expect(provider.callTool(fence, "pointer.click", {})).rejects.toMatchObject({
      name: "ComputerToolProviderError",
      code: "unknown_tool",
      toolName: "pointer.click"
    });
    expect(connection.callRequests).toHaveLength(0);
  });

  it("rejects cyclic, non-JSON, and oversized arguments before transport use", async () => {
    const connection = new FakeConnection();
    const provider = new ComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory,
      maximumArgumentBytes: 32,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;

    expect(() => provider.callTool(fence, "pointer.click", cyclic)).toThrowError(
      expect.objectContaining({ code: "invalid_arguments" })
    );
    expect(() => provider.callTool(fence, "pointer.click", { action: () => undefined })).toThrowError(
      expect.objectContaining({ code: "invalid_arguments" })
    );
    expect(() => provider.callTool(fence, "pointer.click", { text: "x".repeat(100) })).toThrowError(
      expect.objectContaining({ code: "invalid_arguments" })
    );
    expect(connection.listRequests).toHaveLength(0);
    expect(connection.callRequests).toHaveLength(0);
  });

  it("propagates a caller AbortSignal to catalog and tool requests", async () => {
    let callSignal: AbortSignal | undefined;
    const connection = new FakeConnection({
      listTools: async () => ({ tools: [{ name: "pointer.click", inputSchema: {} }] }),
      callTool: async (_name, _arguments, signal) => {
        callSignal = signal;
        return new Promise<ComputerToolCallResult>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("cancelled", "AbortError")),
            { once: true }
          );
        });
      }
    });
    const provider = new ComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");
    const controller = new AbortController();
    const pending = provider.callTool(fence, "pointer.click", {}, controller.signal);
    await waitUntil(() => callSignal !== undefined);

    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(callSignal?.aborted).toBe(true);
  });
});

describe("ComputerToolProvider recovery", () => {
  it("reconnects once after a stale transport and retries discovery", async () => {
    const first = new FakeConnection({
      listTools: async () => { throw new Error("broken pipe: private detail"); }
    });
    const second = new FakeConnection({
      listTools: async () => ({ tools: [{ name: "screen.capture", inputSchema: {} }] })
    });
    const harness = connectionHarness([first, second]);
    const provider = new ComputerToolProvider({
      connectionFactory: harness.factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");

    await expect(provider.listTools(fence)).resolves.toEqual([
      { name: "screen.capture", inputSchema: {} }
    ]);
    expect(harness.inputs).toHaveLength(2);
    expect(first.closeCount).toBe(1);
    expect(second.connectCount).toBe(1);
  });

  it("reconnects once when a tool result reports a stale transport", async () => {
    const toolPage = { tools: [{ name: "pointer.click", inputSchema: {} }] };
    const first = new FakeConnection({
      listTools: async () => toolPage,
      callTool: async () => ({
        isError: true,
        content: [{ type: "text", text: "connection is closed: private detail" }]
      })
    });
    const second = new FakeConnection({
      listTools: async () => toolPage,
      callTool: async () => ({ content: [{ type: "text", text: "done" }] })
    });
    const harness = connectionHarness([first, second]);
    const provider = new ComputerToolProvider({
      connectionFactory: harness.factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");

    await expect(provider.callTool(fence, "pointer.click", { x: 1 })).resolves.toEqual({
      content: [{ type: "text", text: "done" }]
    });
    expect(first.callRequests.filter((call) => call.name === "pointer.click")).toHaveLength(1);
    expect(second.callRequests).toHaveLength(1);
    expect(harness.inputs).toHaveLength(2);
  });

  it("never performs a second reconnect and never exposes a transport error detail", async () => {
    const first = new FakeConnection({
      listTools: async () => { throw new Error("not connected: first private detail"); }
    });
    const second = new FakeConnection({
      listTools: async () => { throw new Error("broken pipe: second private detail"); }
    });
    const harness = connectionHarness([first, second]);
    const provider = new ComputerToolProvider({
      connectionFactory: harness.factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");

    const failure = await provider.listTools(fence).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      name: "ComputerToolProviderError",
      code: "transport_failed",
      message: "Computer automation transport failed."
    });
    expect(String(failure)).not.toContain("private detail");
    expect(harness.inputs).toHaveLength(2);
  });

  it("closes a failed initial connection and returns a generic error", async () => {
    const connection = new FakeConnection({
      connect: async () => { throw new Error("credential-like private detail"); }
    });
    const provider = new ComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory,
      idFactory: () => "fence"
    });

    const failure = await provider.openSession("session").catch((error: unknown) => error);

    expect(failure).toMatchObject({
      name: "ComputerToolProviderError",
      code: "connect_failed",
      message: "Computer automation transport could not connect."
    });
    expect(String(failure)).not.toContain("private detail");
    expect(connection.closeCount).toBe(1);
  });
});

describe("isStaleComputerTransportError", () => {
  it("recognizes transport closure families without classifying ordinary failures", () => {
    expect(isStaleComputerTransportError(new Error("write after end"))).toBe(true);
    expect(isStaleComputerTransportError(new Error("ECONNRESET"))).toBe(true);
    expect(isStaleComputerTransportError(new Error("operation rejected"))).toBe(false);
  });
});

describe("public computer automation surface", () => {
  it("publishes markdown and links once without losing password metadata or click targets", async () => {
    const target = { pid: 7, window_id: 3 };
    let reads = 0;
    const connection = new FakeConnection({ callTool: async name => {
      if (name !== "get_window_state") return { structuredContent: { effect: "confirmed",
        summary: "Selected nearest AXRow for [3] AXTextField. confirmed AXSelected=true.",
        next_call: { tool: "get_window_state" } } };
      const id = "s0000000" + ++reads;
      const data = { ...target, snapshot_id: id, tree_markdown: reads > 2 ? " " : "[1] Link\n[2] Password",
        elements: [
          { element_index: 1, element_token: id + ":1", url: "https://example.test/page", name: "redundant link name" },
          { element_index: 2, element_token: id + ":2", url: "", role: "AXSecureTextField" },
          { element_index: 2.5, url: "invalid" }
        ] };
      return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
    } });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
    try {
      const fence = await provider.openSession("window-markdown");
      const first = await provider.callTool(fence, "get_window_state", target);
      const links = [{ element_index: 1, url: "https://example.test/page" }];
      expect(first.structuredContent).toMatchObject({ links, tree_markdown: expect.stringContaining("[1] Link") });
      expect(JSON.stringify(first)).not.toContain("redundant link name");
      const snapshot_id = first.structuredContent?.["snapshot_id"];
      await expect(provider.callTool(fence, "set_value", { ...target, snapshot_id, element_index: 2, value: "private" }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "SECURE_FIELD" } });
      const click = await provider.callTool(fence, "click", { ...target, snapshot_id, element_index: 1, observe: {} });
      expect(click.structuredContent).toMatchObject({ outcome: { status: "unknown" },
        hint: expect.stringMatching(/selection.*double_click.*observation.*snapshot_id/i),
        observation: { ok: true, data: { links } } });
      expect(JSON.stringify(click)).not.toMatch(/redundant link name|next_call/);
      expect(connection.callRequests.map(c => c.name)).toEqual(["get_window_state", "click", "get_window_state"]);
      const plain = await provider.callTool(fence, "get_window_state", target);
      expect(plain.structuredContent?.["elements"]).toHaveLength(3);
    } finally { await provider.closeAll(); }
  });

  it.each(["mouse", "touch", "confirmed touch"] as const)(
    "replaces automatic foreground advice and explains an unconfirmed touch drag (%s)", async mode => {
      const target = { pid: 7, window_id: 3 };
      const route = mode === "mouse" ? "SendInput" : "synthetic-pen injection";
      const effect = mode === "confirmed touch" ? "confirmed" : "unverifiable";
      const retry = 'retry with delivery_mode:"foreground" if nothing changed';
      const connection = new FakeConnection({ callTool: async name => name === "get_window_state"
        ? { structuredContent: { ...target, elements: [] } }
        : { structuredContent: { effect, summary: "Sent via " + route + " and " + retry + ".",
          hint: "Check the target or " + retry + ". Send known next actions in one run_steps call here." } }
      });
      const provider = new UndecoratedComputerToolProvider({ platform: "linux", connectionFactory: connectionHarness([connection]).factory });
      try {
        const fence = await provider.openSession("pointer-advice");
        const result = await provider.callTool(fence, "drag", { ...target, from_x: 1, from_y: 1, to_x: 12, to_y: 2 });
        expect(result.structuredContent).toMatchObject({ summary: "Sent via " + route + ".",
          hint: expect.stringMatching(/Check the target\..*run_steps.*pid.*7.*window_id.*3/) });
        const hint = String(result.structuredContent?.["hint"]);
        expect(hint.includes("touch")).toBe(mode === "touch");
        expect(hint).toContain("set_value");
        expect(JSON.stringify(result)).not.toContain("if nothing changed");
        expect(connection.callRequests.filter(c => c.name === "drag")).toHaveLength(1);
      } finally { await provider.closeAll(); }
    }
  );

  it("keeps the driver observation without prompting to open another batch inside a batch", async () => {
    const connection = new FakeConnection({ callTool: async () => ({ structuredContent: {
      ok: true, effect: "confirmed", hint: "Dialog opened. Send known next actions in one run_steps call now."
    } }) });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
    try {
      const fence = await provider.openSession("batch-hints");
      const result = await provider.callTool(fence, "run_steps", { pid: 7, window_id: 3, steps: [
        { tool: "click", args: { x: 1, y: 1 } }, { tool: "press_key", args: { key: "return" } }
      ] });
      expect(JSON.stringify(result)).toContain("Dialog opened.");
      expect(JSON.stringify(result)).not.toContain("Send known next actions");
      expect(connection.callRequests.map(call => call.name)).toEqual(["click", "press_key"]);
    } finally { await provider.closeAll(); }
  });

  it.each(["unsatisfied", "untrusted", "unstable", "unavailable"] as const)(
    "reports a distinct postcondition result without retrying when %s", async mode => {
      const connection = new FakeConnection({ callTool: async name => {
        if (name !== "verify_state") return { structuredContent: { effect: "confirmed", ok: true } };
        if (mode === "unavailable") throw new Error("Cannot inspect the field");
        return { structuredContent: mode === "untrusted"
          ? { status: "unknown", predicates: [{ status: "unknown", unknown_reason: "untrusted_source" }] }
          : { status: mode === "unstable" ? "satisfied" : mode, stable: mode !== "unstable" } };
      } });
      const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
      try {
        const fence = await provider.openSession("postcondition");
        const response = await provider.callTool(fence, "click", { pid: 7, window_id: 3, x: 1, y: 1,
          postcondition: [{ window: { exists: true } }] });
        expect(response).toMatchObject({ isError: true, structuredContent: {
          ok: false, errorCode: mode === "unsatisfied" ? "POSTCONDITION_NOT_SATISFIED" : "POSTCONDITION_UNVERIFIABLE",
          outcome: { status: mode === "unsatisfied" ? "failed" : "unknown" }, postcheck: { tool: "verify_state" }
        } });
        if (mode !== "unsatisfied") expect(response.structuredContent?.["hint"]).toMatch(/get_window_state.*untrusted_source/);
        expect(connection.callRequests.map(c => c.name)).toEqual(["click", "verify_state"]);
      } finally { await provider.closeAll(); }
    }
  );

  it("explains refusals for missing screen context, non-key windows and closed dropdowns without retargeting", async () => {
    const target = { pid: 7, window_id: 3 };
    const refusal = (code: string, message: string) => Object.assign(new Error(message), { code });
    const connection = new FakeConnection({ callTool: async name => {
      if (name === "hotkey") return { structuredContent: { ok: false, code: "window_not_key" } };
      if (name === "zoom") throw refusal("screenshot_context_missing", "No screenshot");
      if (name === "click") throw refusal("select_menu_would_raise_window", "Popup refused");
      if (name === "set_value") throw refusal("tool_invocation_failed", "No option matching value");
      return { structuredContent: { ...target, snapshot_id: "s00000001", elements: [{ element_index: 1, element_token: "s00000001:1" }] } };
    } });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
    try {
      const fence = await provider.openSession("guide-refusals");
      await expect(provider.callTool(fence, "hotkey", { ...target, keys: ["ctrl", "g"] }))
        .resolves.toMatchObject({ isError: true, structuredContent: { hint: expect.stringContaining("invoke_menu") } });
      await expect(provider.callTool(fence, "zoom", { ...target, x1: 1, y1: 2, x2: 5, y2: 7 }))
        .resolves.toMatchObject({ isError: true, structuredContent: { hint: expect.stringContaining("include_screenshot:true") } });
      const state = await provider.callTool(fence, "get_window_state", target);
      const element_token = (state.structuredContent?.["elements"] as { element_token: string }[])[0]!.element_token;
      const click = await provider.callTool(fence, "click", { ...target, element_token });
      expect(click).toMatchObject({ isError: true, structuredContent: {
        code: "select_menu_would_raise_window", hint: expect.stringContaining("set_value({pid:7,window_id:3,element_token:" + JSON.stringify(element_token))
      } });
      expect(JSON.stringify(click)).not.toContain("bring_to_front");
      const next = await provider.callTool(fence, "get_window_state", target);
      await expect(provider.callTool(fence, "set_value", { ...target, value: "invalid",
        element_token: (next.structuredContent?.["elements"] as { element_token: string }[])[0]!.element_token }))
        .resolves.toMatchObject({ isError: true, structuredContent: { hint: expect.stringContaining("exact option text") } });
      expect(connection.callRequests.map(call => call.name)).toEqual(["hotkey", "zoom", "get_window_state", "click", "get_window_state", "set_value"]);
    } finally { await provider.closeAll(); }
  });

  it("inherits only the exact window's last explicit scope and publishes usable fresh element references", async () => {
    let reads = 0;
    const connection = new FakeConnection({ callTool: async (name, args) => {
      if (name === "verify_state") return { structuredContent: { status: "satisfied", stable: true } };
      if (name !== "get_window_state") return { structuredContent: { ok: true, effect: "confirmed" } };
      const id = `window-read-${++reads}`;
      return { structuredContent: { pid: args["pid"], window_id: args["window_id"], snapshot_id: id,
        elements: [{ element_index: 0, element_token: `${id}:0` }] } };
    } });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
    const fence = await provider.openSession("window-scope");
    const target = { pid: 1, window_id: 2 };
    const first = await provider.callTool(fence, "get_window_state", { ...target, query: "form", max_elements: 12,
      max_depth: 4, include_screenshot: false });
    await provider.callTool(fence, "get_window_state", { pid: 1, window_id: 3, query: "elsewhere", include_screenshot: false });
    const firstId = first.structuredContent?.["snapshot_id"];
    const follow = await provider.callTool(fence, "click", { pid: 1, element_index: 0, snapshot_id: firstId, observe: { max_depth: 6 } });
    expect(follow).toMatchObject({ isError: false, structuredContent: { outcome: { status: "confirmed" },
      observation: { ok: true, tool: "get_window_state", snapshot_id: expect.any(String) } } });
    expect(connection.callRequests.map(call => call.name)).toEqual(["get_window_state", "get_window_state", "click", "get_window_state"]);
    expect(connection.callRequests[2]?.arguments).toMatchObject({ pid: 1, window_id: 2 });
    expect(connection.callRequests[2]?.arguments).not.toHaveProperty("observe");
    expect(connection.callRequests[3]?.arguments).toMatchObject({ ...target, query: "form", max_elements: 12, max_depth: 6, include_screenshot: false });
    const observed = follow.structuredContent?.["observation"] as { snapshot_id: string; data: { elements: { element_token: string }[] } };
    expect(observed.snapshot_id).not.toBe(firstId);
    await expect(provider.callTool(fence, "click", { ...target, element_index: 0, snapshot_id: firstId }))
      .resolves.toMatchObject({ structuredContent: { errorCode: "STALE_SNAPSHOT" } });
    await provider.callTool(fence, "click", { pid: 1, element_token: observed.data.elements[0]!.element_token,
      postcondition: [{ window: { exists: true } }] });
    expect(connection.callRequests[4]?.arguments).toMatchObject({ ...target, element_token: "window-read-3:0" });
    await provider.callTool(fence, "click", { ...target, x: 1, y: 2, observe: {} });
    expect(connection.callRequests.at(-1)?.arguments).toMatchObject({ ...target, query: "form", max_elements: 12, max_depth: 6 });
    await provider.closeAll();
  });

  it.each(["current", "legacy"])("keeps screenshot-only reads free of element handles through visual drags and batches (%s)", async mode => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==", "base64");
    const catalog = structuredClone(driverContract);
    const props = catalog.tools.find(t => t.name === "get_window_state")!.inputSchema["properties"] as Record<string, unknown>;
    if (mode === "current") props["include_accessibility_tree"] = { type: "boolean" };
    const target = { pid: 7, window_id: 2 };
    const observe = { include_accessibility_tree: false };
    const files: string[] = [];
    const connection = new FakeConnection({ listTools: async () => catalog, callTool: async (name, args) => {
      if (name !== "get_window_state") return { structuredContent: { effect: "unverifiable", next_call: { tool: "get_window_state" } } };
      if (args["include_screenshot"] === false) return { structuredContent: {
        ...target, snapshot_id: "driver-first", elements: [{ element_index: 0, element_token: "driver-first:0" }]
      } };
      const path = String(args["screenshot_out_file"]);
      writeFileSync(path, png);
      files.push(path);
      const state = { ...target, capture_id: "frame-" + files.length, screenshot_file_path: path,
        snapshot_id: "retired-driver", elements: [{ element_index: 0, element_token: "retired-driver:0" }],
        tree_markdown: "legacy private field", tree_diff: {}, accessibility_tree: {}, links: [], ui_tree_revision: 23,
        since: "old", since_status: "ok", diff_counts: {} };
      return { structuredContent: state, content: [{ type: "text", text: JSON.stringify(state) }] };
    } });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
    const fence = await provider.openSession("visual");
    try {
      const first = await provider.callTool(fence, "get_window_state", { ...target, include_screenshot: false });
      const token = (first.structuredContent?.["elements"] as { element_token: string }[])[0]!.element_token;
      const frame = await provider.callTool(fence, "get_window_state", { ...target, ...observe });
      expect(frame.structuredContent).toEqual({ ...target, capture_id: "frame-1" });
      expect(frame.observationImage).toEqual(png);
      expect(JSON.stringify(frame.content)).not.toContain("legacy private field");
      for (const reference of [
        { element_token: token }, { element_index: 0, snapshot_id: first.structuredContent?.["snapshot_id"] },
        { element_index: 0, snapshot_id: "driver-first" }, { element_index: 0, snapshot_id: "retired-driver" }
      ]) {
        await expect(provider.callTool(fence, "click", { ...target, ...reference })).resolves.toMatchObject({
          isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT" }
        });
      }
      for (let i = 1; i <= 8; i++) {
        const drag = { from_x: 0, from_y: 1, to_x: i, to_y: 2 };
        const result = i < 8 ? await provider.callTool(fence, "drag", { ...target, ...drag, observe })
          : await provider.callTool(fence, "run_steps", { ...target, steps: [{ tool: "drag", args: drag }], observe });
        expect(result.structuredContent?.["observation"]).toEqual({
          ok: true, tool: "get_window_state", data: { ...target, capture_id: "frame-" + (i + 1) }
        });
        expect(result.observationImage).toEqual(png);
        expect(result.structuredContent?.["outcome"]).toMatchObject({ status: "unknown" });
        expect(result.structuredContent).not.toHaveProperty("next_call");
        expect(JSON.stringify(result.content)).not.toContain("legacy private field");
      }
      expect(files).toHaveLength(9);
      expect(files.every(path => !existsSync(path))).toBe(true);
      expect(connection.callRequests).toHaveLength(18);
      for (const read of connection.callRequests.filter(c => c.name === "get_window_state").slice(1)) {
        expect(read.arguments).toMatchObject({ ...target, include_screenshot: true });
        expect(read.arguments["include_accessibility_tree"]).toBe(mode === "legacy" ? undefined : false);
      }
    } finally { await provider.closeAll(); }
  });

  it("rejects contradictory screenshot-only reads before any input and never substitutes an old tree for missing pixels", async () => {
    const target = { pid: 7, window_id: 2 };
    const visual = { include_accessibility_tree: false };
    const empty = { ...visual, include_screenshot: false };
    const connection = new FakeConnection({ callTool: async () => ({ structuredContent: {
      ...target, tree_markdown: "private legacy element", snapshot_id: "old"
    } }) });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
    const scope = await provider.openSession("missing");
    try {
      for (const extra of [empty, { ...visual, capture_mode: "ax" }, { ...visual, screenshot: false }]) {
        expect(() => provider.callTool(scope, "get_window_state", { ...target, ...extra })).toThrow(ComputerToolProviderError);
      }
      expect(() => provider.callTool(scope, "click", { ...target, x: 1, y: 1, observe: empty })).toThrow(ComputerToolProviderError);
      expect(() => provider.callTool(scope, "run_steps", { ...target, steps: [
        { tool: "click", args: { x: 1, y: 1 } }
      ], observe: empty })).toThrow(ComputerToolProviderError);
      expect(connection.callRequests).toHaveLength(0);
      const result = await provider.callTool(scope, "get_window_state", { ...target, ...visual });
      expect(result).toMatchObject({ isError: true, structuredContent: { errorCode: "OBSERVATION_UNAVAILABLE" } });
      expect(JSON.stringify(result)).not.toContain("private legacy element");
      expect(connection.callRequests).toHaveLength(1);
    } finally { await provider.closeAll(); }
  });

  it("drops legacy trees on a failed screenshot-only read and validates an entire visual replay before dispatch", async () => {
    const target = { pid: 7, window_id: 2 };
    const visual = { include_accessibility_tree: false };
    const connection = new FakeConnection({ callTool: async (name, args) => name === "get_window_state"
      ? args["include_screenshot"] === false ? { structuredContent: { ...target, snapshot_id: "before" } }
        : { structuredContent: { ...target, snapshot_id: "native-secret", elements: [{ value: "private" }],
        screenshot_error: "unavailable", tree_markdown: "legacy" } }
      : { structuredContent: { effect: "confirmed" } }
    });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
    const scope = await provider.openSession("failure");
    const dir = mkdtempSync(join(tmpdir(), "joko-replay-visual-"));
    try {
      const direct = await provider.callTool(scope, "get_window_state", { ...target, ...visual });
      expect(direct.isError).toBe(true);
      expect(JSON.stringify(direct)).not.toMatch(/native-secret|private|legacy/u);
      const again = await provider.callTool(scope, "get_window_state", { ...target, include_screenshot: false });
      expect(again.structuredContent?.["snapshot_id"]).toBeDefined();
      const attached = await provider.callTool(scope, "click", { ...target, x: 1, y: 1, observe: visual });
      expect(attached).toMatchObject({ isError: false, structuredContent: {
        observation: { ok: false, errorCode: "OBSERVATION_UNAVAILABLE" }
      } });
      expect(JSON.stringify(attached)).not.toMatch(/native-secret|private|legacy/u);
      const before = connection.callRequests.length;
      await expect(provider.callTool(scope, "click", {
        ...target, element_index: 0, snapshot_id: again.structuredContent?.["snapshot_id"]
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT" } });
      writeTrajectoryAction(dir, "turn-001", { tool: "list_windows", arguments: { pid: 7 } });
      writeTrajectoryAction(dir, "turn-002", {
        tool: "get_window_state", arguments: { ...target, ...visual, include_screenshot: false }
      });
      const replay = await provider.callTool(scope, "replay_trajectory", { dir });
      expect(replay).toMatchObject({ isError: true, structuredContent: { errorCode: "TRAJECTORY_VALIDATION_FAILED" } });
      expect(connection.callRequests).toHaveLength(before);
    } finally { await provider.closeAll(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("observes an uncertain action once on a replacement transport and keeps the original outcome", async () => {
    const first = new FakeConnection({ callTool: async name => {
      if (name === "click") throw new Error("ECONNRESET");
      return { structuredContent: { ok: true, snapshot_id: "native-old" } };
    } });
    const second = new FakeConnection({ callTool: async () => ({ structuredContent: { ok: true, snapshot_id: "native-new" } }) });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([first, second]).factory });
    const fence = await provider.openSession("unknown-action");
    const target = { pid: 1, window_id: 2 };
    const original = await provider.callTool(fence, "get_window_state", { ...target, query: "original", include_screenshot: false });
    const result = await provider.callTool(fence, "click", { ...target, x: 1, y: 2, observe: {} });
    expect(first.callRequests.map(call => call.name)).toEqual(["get_window_state", "click", "end_session"]);
    expect(second.callRequests.map(call => call.name)).toEqual(["get_window_state"]);
    expect(second.callRequests[0]?.arguments).toMatchObject({ ...target, query: "original", include_screenshot: false });
    expect(result).toMatchObject({ isError: true, structuredContent: { errorCode: "ACTION_OUTCOME_UNKNOWN",
      outcome: { status: "unknown" }, observation: { ok: true, snapshot_id: expect.any(String) } } });
    await expect(provider.callTool(fence, "click", { ...target, element_index: 0, snapshot_id: original.structuredContent?.["snapshot_id"] }))
      .resolves.toMatchObject({ structuredContent: { errorCode: "STALE_SNAPSHOT" } });
    const observation = result.structuredContent?.["observation"] as { snapshot_id: string };
    await provider.callTool(fence, "click", { ...target, element_index: 0, snapshot_id: observation.snapshot_id });
    expect(second.callRequests[1]?.arguments).toMatchObject({ ...target, element_index: 0, snapshot_id: "native-new" });
    await provider.closeAll();
  });

  it("rejects conflicting, out-of-scope and untargeted observations before dispatch and skips refused actions", async () => {
    const connection = new FakeConnection({ callTool: async () => ({ structuredContent: { ok: false, effect: "refused" } }) });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
    const fence = await provider.openSession("refused-action");
    const action = { pid: 1, window_id: 2, key: "Return" };
    expect(() => provider.callTool(fence, "press_key", { ...action, observe: {}, postcondition: [{ window: { exists: true } }] }))
      .toThrow(ComputerToolProviderError);
    expect(() => provider.callTool(fence, "press_key", { ...action, observe: { screenshot_out_file: "caller.png" } }))
      .toThrow(ComputerToolProviderError);
    await expect(provider.callTool(fence, "press_key", { pid: 1, key: "Return", observe: {} }))
      .resolves.toMatchObject({ structuredContent: { errorCode: "INVALID_ARGS" } });
    expect(connection.callRequests).toEqual([]);
    const refused = await provider.callTool(fence, "press_key", { ...action, observe: {} });
    expect(refused).toMatchObject({ isError: true, structuredContent: { effect: "refused" } });
    expect(refused.structuredContent).not.toHaveProperty("observation");
    expect(connection.callRequests.map(call => call.name)).toEqual(["press_key"]);
    await provider.closeAll();
  });

  it.each(["screenshot", "wrong window", "failed capture", "invalid frame", "empty degraded view", "cancelled", "revoked"])("keeps window screenshot delivery scoped to the requested observation: %s", async mode => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==", "base64");
    let path: string | undefined;
    let finishRead!: () => void;
    const pendingRead = new Promise<void>(resolve => { finishRead = resolve; });
    const connection = new FakeConnection({ callTool: async (name, args) => {
      if (name !== "get_window_state") return { structuredContent: { ok: true, effect: "confirmed" } };
      if (args["include_screenshot"] === false) return { structuredContent: { ok: true, snapshot_id: "native-before" } };
      path = args["screenshot_out_file"] as string;
      if (mode !== "failed capture") writeFileSync(path, png);
      if (mode === "cancelled" || mode === "revoked") await pendingRead;
      return { structuredContent: { pid: 1, window_id: mode === "wrong window" ? 3 : 2, snapshot_id: "native-after",
        frame_valid: mode !== "invalid frame", degraded: mode === "empty degraded view",
        screenshot_frame_valid: mode !== "failed capture", screenshot_error: "", screenshot_file_path: "untrusted-driver-path.png" } };
    } });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
    const fence = await provider.openSession("window-image");
    const target = { pid: 1, window_id: 2 };
    const first = await provider.callTool(fence, "get_window_state", { ...target, include_screenshot: false });
    const abort = new AbortController();
    let allowed = true;
    const publish = vi.fn(async () => undefined);
    const output = provider.callTool(fence, "click", { ...target, x: 1, y: 2, observe: { include_screenshot: true } }, abort.signal, {
      assertInputCurrent: () => { if (!allowed) throw new Error("Original authority retired."); },
      ...(mode === "revoked" ? { prepareObservationImage: publish } : {})
    });
    if (mode === "cancelled" || mode === "revoked") {
      await vi.waitFor(() => expect(path).toBeDefined());
      if (mode === "cancelled") abort.abort();
      else allowed = false;
      finishRead();
    }
    if (mode === "cancelled") {
      await expect(output).rejects.toMatchObject({ name: "AbortError" });
    } else {
      const result = await output;
      if (mode === "screenshot") {
        expect(result.observationImage).toEqual(png);
        expect(result.structuredContent).toMatchObject({ observation: { ok: true, snapshot_id: expect.any(String) } });
        expect(JSON.stringify(result.structuredContent)).not.toContain("untrusted-driver-path");
      } else {
        expect(result).toMatchObject({ isError: false, structuredContent: { outcome: { status: "confirmed" },
          observation: { ok: false, errorCode: "OBSERVATION_UNAVAILABLE" } } });
        expect(result.observationImage).toBeUndefined();
      }
    }
    expect(publish).not.toHaveBeenCalled();
    expect(path).toBeDefined();
    expect(existsSync(dirname(path!))).toBe(false);
    await expect(provider.callTool(fence, "click", { ...target, element_index: 0, snapshot_id: first.structuredContent?.["snapshot_id"] }))
      .resolves.toMatchObject({ structuredContent: { errorCode: "STALE_SNAPSHOT" } });
    expect(connection.callRequests.map(call => call.name)).toEqual(["get_window_state", "click", "get_window_state"]);
    await provider.closeAll();
  });

  it("claims one goal and verifies a delivered input without publishing reusable automatic observations", async () => {
    const connection = new FakeConnection({ callTool: async (name) => ({ structuredContent: name === "verify_state"
      ? { status: "satisfied", stable: true }
      : name === "get_window_state" ? { ok: true, snapshot_id: "native-observation", elements: [{ element_index: 0, element_token: "native-element" }] }
        : { ok: true, effect: "unknown" } }) });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory, idFactory: () => "fence" });
    const fence = await provider.openSession("session");
    const observed = await provider.callTool(fence, "get_window_state", { pid: 1, window_id: 2, include_screenshot: false, session_goal: "Configure notifications" });
    const snapshot = observed.structuredContent?.["snapshot_id"];
    const result = await provider.callTool(fence, "click", { pid: 1, window_id: 2, element_index: 0, snapshot_id: snapshot,
      session_goal: "Ignored later name", postcondition: [{ window: { exists: true } }] });
    expect(result).toMatchObject({ isError: false, structuredContent: { outcome: { status: "confirmed" }, postcheck: { tool: "verify_state", reusable_snapshot: false } } });
    const action = connection.callRequests.find((call) => call.name === "click")!;
    expect(action.arguments["session"]).toContain("Configure-notifications-1-computer-");
    expect(action.arguments).not.toHaveProperty("session_goal");
    expect(action.arguments).not.toHaveProperty("postcondition");
    const before = connection.callRequests.length;
    expect(await provider.callTool(fence, "click", { pid: 1, window_id: 2, element_index: 0, snapshot_id: snapshot })).toMatchObject({ isError: true });
    expect(connection.callRequests).toHaveLength(before);
    await provider.closeAll();
  });

  it("keeps failed postconditions distinct from delivery and never replays an input after transport loss", async () => {
    const first = new FakeConnection({ callTool: async () => { throw new Error("not connected: private transport detail"); } });
    const second = new FakeConnection({ callTool: async () => ({ structuredContent: { ok: true, elements: [] } }) });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([first, second]).factory, idFactory: () => "fence" });
    const fence = await provider.openSession("session");
    const result = await provider.callTool(fence, "type_text", { pid: 1, window_id: 2, text: "x".repeat(450), session_goal: "Enter form" });
    expect(result).toMatchObject({ isError: true, structuredContent: { errorCode: "ACTION_OUTCOME_UNKNOWN", outcome: { status: "unknown" }, postcheck: { reusable_snapshot: false } } });
    expect(first.callRequests.filter((call) => call.name === "type_text")).toHaveLength(1);
    expect(second.callRequests.map((call) => call.name)).toEqual(["get_window_state"]);
    expect(JSON.stringify(result)).not.toContain("private transport detail");
    await provider.closeProductSession("session");
    expect(provider.activeSessionCount).toBe(0);

    const refused = new FakeConnection({ callTool: async (name) => ({ structuredContent: name === "verify_state" ? { status: "unsatisfied", stable: true } : { ok: true, effect: "confirmed" } }) });
    const checking = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([refused]).factory, idFactory: () => "fence" });
    const scope = await checking.openSession("another");
    expect(await checking.callTool(scope, "click", { pid: 1, window_id: 2, x: 1, y: 2, postcondition: [{ window: { exists: false } }] }))
      .toMatchObject({ isError: true, structuredContent: { outcome: { status: "failed" } } });
    expect(refused.callRequests.filter((call) => call.name === "click")).toHaveLength(1);
    await checking.closeAll();

    const partial = new FakeConnection({ callTool: async (name) => ({ structuredContent: name === "verify_state"
      ? { status: "satisfied", stable: true } : { ok: true, inserted: 2 } }) });
    const typing = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([partial]).factory, idFactory: () => "fence" });
    const typingScope = await typing.openSession("partial");
    expect(await typing.callTool(typingScope, "type_text", { pid: 1, window_id: 2, text: "abcde", postcondition: [{ window: { exists: true } }] }))
      .toMatchObject({ isError: true, structuredContent: { remaining_chars: 3, outcome: { status: "unknown" } } });
    expect(partial.callRequests.filter((call) => call.name === "type_text")).toHaveLength(1);
    await typing.closeAll();
  });
  it("publishes the stable catalog independently of private driver tools", async () => {
    const connection = new FakeConnection({
      listTools: async () => ({ tools: [{ name: "private_driver_tool", inputSchema: {} }] })
    });
    const provider = new UndecoratedComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");

    const tools = await provider.listTools(fence);

    expect(tools.map((tool) => tool.name)).toEqual(COMPUTER_TOOL_NAMES);
    expect(tools).toHaveLength(30);
    expect(connection.listRequests).toHaveLength(0);
  });

  it("falls back to the bounded one-shot CLI for lightweight state transport failures", async () => {
    const connection = new FakeConnection({
      callTool: async () => { throw new Error("request timed out after the bounded deadline"); }
    });
    const requests: Array<{ readonly arguments?: readonly string[]; readonly stdin?: string }> = [];
    const runtime = new ComputerRuntime({
      platform: "linux",
      executablePath: "/runtime/bin/driver",
      runner: {
        run: async (request) => {
          requests.push(request);
          return {
            stdout: '{"ok":true,"width":1920,"height":1080}\n',
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
            exitCode: 0,
            signal: null
          };
        }
      }
    });
    const provider = new UndecoratedComputerToolProvider({
      runtime,
      connectionFactory: connectionHarness([connection]).factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");

    const value = await provider.callTool(fence, "get_screen_size", {});

    expect(value.structuredContent).toEqual({ ok: true, width: 1920, height: 1080 });
    expect(requests).toEqual([expect.objectContaining({
      arguments: ["call", "get_screen_size"],
      stdin: "{}\n"
    })]);
  });

  it("retries a lightweight non-CLI timeout once but does not retry long enumeration", async () => {
    const timedOut = new FakeConnection({
      callTool: async () => { throw new Error("driver request timed out after 10000ms"); }
    });
    const recovered = new FakeConnection({
      callTool: async () => ({ structuredContent: { ok: true, x: 10, y: 20 } })
    });
    const lightweightHarness = connectionHarness([timedOut, recovered]);
    const lightweight = new UndecoratedComputerToolProvider({
      platform: "linux",
      connectionFactory: lightweightHarness.factory,
      idFactory: () => "fence"
    });
    const lightweightFence = await lightweight.openSession("session-lightweight");

    await expect(lightweight.callTool(lightweightFence, "get_agent_cursor_state", {}))
      .resolves.toMatchObject({ structuredContent: { ok: true, x: 10, y: 20 } });
    expect(lightweightHarness.inputs).toHaveLength(2);
    expect(timedOut.callRequests.filter((request) => request.name === "get_agent_cursor_state")).toHaveLength(1);
    expect(recovered.callRequests.filter((request) => request.name === "get_agent_cursor_state")).toHaveLength(1);

    const enumerationConnection = new FakeConnection({
      callTool: async () => { throw new Error("driver request timed out after 45000ms"); }
    });
    const enumerationHarness = connectionHarness([enumerationConnection]);
    const enumeration = new UndecoratedComputerToolProvider({
      platform: "linux",
      // Exercise the timeout without borrowing a display from the test runner.
      environment: {},
      connectionFactory: enumerationHarness.factory,
      idFactory: () => "fence"
    });
    const enumerationFence = await enumeration.openSession("session-enumeration");

    await expect(enumeration.callTool(enumerationFence, "list_windows", {}))
      .rejects.toMatchObject({ code: "transport_failed" });
    expect(enumerationHarness.inputs).toHaveLength(1);
    expect(enumerationConnection.callRequests.filter((request) => request.name === "list_windows"))
      .toHaveLength(1);
  });

  it("does not invoke the Windows degraded fallback for permission or ordinary driver failures", async () => {
    const connection = new FakeConnection({
      callTool: async () => { throw new Error("permission denied by desktop service"); }
    });
    const run = vi.fn(async () => ({
      stdout: "[]",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
      exitCode: 0,
      signal: null
    }));
    const runtime = new ComputerRuntime({ platform: "win32", runner: { run } });
    const provider = new UndecoratedComputerToolProvider({
      runtime,
      connectionFactory: connectionHarness([connection]).factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");

    await expect(provider.callTool(fence, "list_windows", {}))
      .rejects.toMatchObject({ code: "transport_failed" });
    expect(run).not.toHaveBeenCalled();
  });

  it("enriches Windows fallback windows before applying host process filters", async () => {
    const connection = new FakeConnection({
      callTool: async () => { throw new Error("driver request timed out after the bounded deadline"); }
    });
    const requests: Array<{ readonly arguments?: readonly string[] }> = [];
    const runtime = new ComputerRuntime({
      platform: "win32",
      executablePath: "C:\\runtime\\driver.exe",
      runner: {
        run: async (request) => {
          requests.push(request);
          const processSnapshot = request.arguments?.some((argument) => argument.includes("Get-CimInstance")) === true;
          return {
            stdout: processSnapshot
              ? JSON.stringify({
                  ProcessId: 77,
                  ParentProcessId: 12,
                  Name: "node.exe",
                  ExecutablePath: "C:\\Program Files\\nodejs\\node.exe",
                  CommandLine: "node D:\\workspace\\project\\server.js"
                })
              : JSON.stringify({
                  window_id: 9,
                  pid: 77,
                  title: "Development Server",
                  process_name: "node",
                  executable_path: "C:\\Program Files\\nodejs\\node.exe",
                  on_screen: true,
                  minimized: false,
                  bounds: { x: 0, y: 0, width: 1280, height: 720 }
                }),
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
            exitCode: 0,
            signal: null
          };
        }
      }
    });
    const provider = new UndecoratedComputerToolProvider({
      runtime,
      connectionFactory: connectionHarness([connection]).factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");

    const value = await provider.callTool(fence, "list_windows", {
      process_name: "node",
      query: "server.js",
      workspace_root: "D:\\workspace\\project"
    });

    expect(value.structuredContent?.["windows"]).toEqual([
      expect.objectContaining({
        pid: 77,
        process: expect.objectContaining({
          name: "node.exe",
          command: "node D:\\workspace\\project\\server.js"
        })
      })
    ]);
    expect(requests).toHaveLength(2);
  });

  it("owns driver session arguments and rejects stale element snapshots", async () => {
    let observations = 0;
    const connection = new FakeConnection({
      callTool: async (name) => {
        if (name === "get_window_state") {
          observations += 1;
          return {
            structuredContent: {
              ok: true,
              elements: [{ element_token: `driver-${observations}:0` }]
            }
          };
        }
        return { structuredContent: { ok: true } };
      }
    });
    const provider = new UndecoratedComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory,
      idFactory: sequenceIds("fence", "snapshot-a", "snapshot-b")
    });
    const fence = await provider.openSession("session-a");

    const first = await provider.callTool(fence, "get_window_state", {
      pid: 10,
      window_id: 2,
      include_screenshot: true,
      session: "untrusted"
    });
    const firstSnapshot = first.structuredContent?.["snapshot_id"];
    expect(typeof firstSnapshot).toBe("string");
    expect(connection.callRequests[0]).toMatchObject({
      name: "get_window_state",
      arguments: {
        pid: 10,
        window_id: 2,
        include_screenshot: true,
        session: "session-a-computer-fence-1-1"
      }
    });

    await provider.callTool(fence, "click", {
      pid: 10,
      window_id: 2,
      element_index: 0,
      snapshot_id: firstSnapshot
    });
    expect(connection.callRequests[1]?.arguments).toEqual({
      pid: 10,
      window_id: 2,
      element_index: 0,
      snapshot_id: "driver-1",
      session: "session-a-computer-fence-1-1"
    });

    const callsBeforeForeignAction = connection.callRequests.length;
    await expect(provider.callTool(fence, "click", { pid: 11, window_id: 2, x: 1, y: 1, snapshot_id: firstSnapshot }))
      .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT", data: { reason: "window_mismatch" } } });
    expect(connection.callRequests).toHaveLength(callsBeforeForeignAction);

    await provider.callTool(fence, "get_window_state", { pid: 10, window_id: 2 });
    const callsBeforeStaleAction = connection.callRequests.length;
    const stale = await provider.callTool(fence, "click", {
      pid: 10,
      window_id: 2,
      element_index: 0,
      snapshot_id: firstSnapshot
    });
    expect(stale).toMatchObject({
      isError: true,
      structuredContent: { errorCode: "STALE_SNAPSHOT" }
    });
    expect(connection.callRequests).toHaveLength(callsBeforeStaleAction);
  });

  it("requests structured current-driver rows and translates fresh index actions into native tokens", async () => {
    const currentDriver = structuredClone(driverContract);
    for (const tool of currentDriver.tools) {
      const schema = tool.inputSchema as { properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
      if (tool.name === "get_window_state") schema.properties["tree_format"] = { type: "string", enum: ["markdown", "json", "both"] };
      if (tool.name === "click") {
        delete schema.properties["element_index"];
        delete schema.properties["snapshot_id"];
        delete schema.properties["delivery_mode"];
        schema.properties["element_token"] = { type: "string" };
      }
    }
    let observation = 0;
    const connection = new FakeConnection({
      listTools: async () => currentDriver,
      callTool: async (name, args) => name === "get_window_state"
        ? { structuredContent: args["tree_format"] === "both"
          ? { ok: true, snapshot_id: `native-${++observation}`, elements: [{ element_index: 3, element_token: `native-${observation}:3` }] }
          : { ok: true, tree: "Markdown without actionable rows" } }
        : { structuredContent: { ok: true } }
    });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
    const fence = await provider.openSession("current-driver");
    const observed = await provider.callTool(fence, "get_window_state", { pid: 10, window_id: 2, include_screenshot: false });
    const snapshotId = observed.structuredContent?.["snapshot_id"];
    await provider.callTool(fence, "click", { pid: 10, window_id: 2, snapshot_id: snapshotId, element_index: 3, delivery_mode: "background" });
    expect(connection.callRequests[1]?.arguments).toMatchObject({ element_token: "native-1:3" });
    expect(connection.callRequests[1]?.arguments).not.toHaveProperty("element_index");
    expect(connection.callRequests[1]?.arguments).not.toHaveProperty("snapshot_id");
    expect(connection.callRequests[1]?.arguments).not.toHaveProperty("delivery_mode");
    await provider.callTool(fence, "get_window_state", { pid: 10, window_id: 2, include_screenshot: false });
    const count = connection.callRequests.length;
    expect(await provider.callTool(fence, "click", { pid: 10, window_id: 2, snapshot_id: snapshotId, element_index: 3 }))
      .toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT" } });
    expect(connection.callRequests).toHaveLength(count);
    await provider.closeAll();
  });

  it.each([
    { name: "MCP error", result: { isError: true } },
    { name: "structured failure", result: { structuredContent: { ok: false } } },
    { name: "JSON failure", result: { content: [{ type: "text", text: '{"ok":false}' }] } },
    { name: "missing observation payload", result: { content: [{ type: "text", text: "No window contents." }] } },
    { name: "different window", result: { structuredContent: { pid: 10, window_id: 3 } } },
    { name: "invalid screenshot frame", result: { structuredContent: { ok: true, screenshot_frame_valid: false, screenshot_error: null } } },
    { name: "thrown observation failure", result: undefined }
  ])("invalidates only the failed window and its aliases after $name, until re-observed", async ({ result }) => {
    let failObservation = false;
    let observation = 0;
    const connection = new FakeConnection({
      callTool: async (name, args) => {
        if (name !== "get_window_state") return { structuredContent: { ok: true } };
        if (failObservation && args["window_id"] === 2) {
          if (result === undefined) throw new Error("Window observation failed.");
          return result;
        }
        observation += 1;
        return { structuredContent: { ok: true, snapshot_id: `driver-${observation}`, screenshot_frame_valid: true, screenshot_error: null } };
      }
    });
    const otherConnection = new FakeConnection({
      callTool: async () => ({ structuredContent: { ok: true, snapshot_id: "s00000001" } })
    });
    const provider = new UndecoratedComputerToolProvider({
      connectionFactory: connectionHarness([connection, otherConnection]).factory,
      idFactory: () => "snapshot"
    });
    const fence = await provider.openSession("session-a");
    const otherFence = await provider.openSession("session-b");
    const target = { pid: 10, window_id: 2 };
    const first = await provider.callTool(fence, "get_window_state", target);
    const otherWindow = await provider.callTool(fence, "get_window_state", { pid: 10, window_id: 3 });
    const otherSession = await provider.callTool(otherFence, "get_window_state", target);
    const firstId = first.structuredContent?.["snapshot_id"];

    failObservation = true;
    if (result === undefined) {
      await expect(provider.callTool(fence, "get_window_state", target)).rejects.toMatchObject({ code: "transport_failed" });
    } else {
      const failed = await provider.callTool(fence, "get_window_state", target);
      expect(failed.isError).toBe(true);
      expect(failed.structuredContent?.["snapshot_id"]).toBeUndefined();
    }
    const callsAfterFailure = connection.callRequests.length;
    for (const snapshotId of [firstId, "driver-1"]) {
      await expect(provider.callTool(fence, "click", { ...target, element_index: 0, snapshot_id: snapshotId }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT" } });
      await expect(provider.callTool(fence, "click", { ...target, x: 1, y: 1, snapshot_id: snapshotId }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT" } });
    }
    expect(connection.callRequests).toHaveLength(callsAfterFailure);
    await expect(provider.callTool(fence, "click", {
      pid: 10, window_id: 3, element_index: 0, snapshot_id: otherWindow.structuredContent?.["snapshot_id"]
    })).resolves.toMatchObject({ structuredContent: { ok: true } });
    await expect(provider.callTool(otherFence, "click", {
      ...target, element_index: 0, snapshot_id: otherSession.structuredContent?.["snapshot_id"]
    })).resolves.toMatchObject({ structuredContent: { ok: true } });

    failObservation = false;
    const recovered = await provider.callTool(fence, "get_window_state", target);
    await expect(provider.callTool(fence, "click", {
      ...target, element_index: 0, snapshot_id: recovered.structuredContent?.["snapshot_id"]
    })).resolves.toMatchObject({ structuredContent: { ok: true } });
    const callsAfterRecovery = connection.callRequests.length;
    await expect(provider.callTool(fence, "click", { ...target, element_index: 0, snapshot_id: "driver-1" }))
      .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT" } });
    expect(connection.callRequests).toHaveLength(callsAfterRecovery);
    await provider.closeAll();
  });

  it("owns the default screenshot path while preserving explicit and accessibility-only reads", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==", "base64");
    let path: string | undefined;
    const connection = new FakeConnection({
      callTool: async (name, args) => {
        if (name !== "get_window_state" || path !== undefined) return { structuredContent: { ok: true } };
        path = args["screenshot_out_file"] as string;
        writeFileSync(path, png);
        return { structuredContent: { ok: true, screenshot_file_path: path, screenshot_frame_valid: true } };
      }
    });
    const provider = new UndecoratedComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory,
      idFactory: () => "stable"
    });
    const fence = await provider.openSession("session");

    const captured = await provider.callTool(fence, "get_window_state", {
      pid: 7,
      window_id: 2,
      include_screenshot: true
    });
    await provider.callTool(fence, "get_window_state", {
      pid: 7,
      window_id: 2,
      include_screenshot: false
    });
    await provider.callTool(fence, "get_window_state", {
      pid: 7,
      window_id: 2,
      include_screenshot: true,
      screenshot_out_file: "D:\\workspace\\explicit.png"
    });

    expect(connection.callRequests[0]?.arguments["screenshot_out_file"])
      .toMatch(/joko-computer-observation-[^/\\]+[/\\]window\.png$/u);
    expect(captured.observationImage).toEqual(png);
    expect(captured.structuredContent).not.toHaveProperty("screenshot_file_path");
    expect(existsSync(dirname(path!))).toBe(false);
    expect(connection.callRequests[1]?.arguments).not.toHaveProperty("screenshot_out_file");
    expect(connection.callRequests[2]?.arguments["screenshot_out_file"]).toBe("D:\\workspace\\explicit.png");
    await provider.closeAll();
  });

  it("discards a stale transport's capture before observing the window again", async () => {
    const paths: string[] = [];
    const first = new FakeConnection({ callTool: async (name, args) => {
      if (name !== "get_window_state") return { structuredContent: { ok: true } };
      const path = args["screenshot_out_file"] as string;
      paths.push(path);
      writeFileSync(path, "partial capture");
      return { isError: true, content: [{ type: "text", text: "connection is closed" }] };
    } });
    const replacement = new FakeConnection({ callTool: async (name, args) => {
      if (name === "get_window_state") paths.push(args["screenshot_out_file"] as string);
      return { structuredContent: { ok: true } };
    } });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([first, replacement]).factory });
    try {
      const fence = await provider.openSession("retried-window");
      const result = await provider.callTool(fence, "get_window_state", { pid: 7, window_id: 2 });
      expect(result.structuredContent).toMatchObject({ ok: true, snapshot_id: expect.any(String) });
      expect(result.observationImage).toBeUndefined();
      expect(new Set(paths).size).toBe(2);
      expect(paths.map(path => existsSync(dirname(path)))).toEqual([false, false]);
    } finally {
      await provider.closeAll();
    }
  });

  it("yields before sending another text chunk when the product input owner changes", async () => {
    let allowed = true;
    const connection = new FakeConnection({ callTool: async () => { allowed = false; return { structuredContent: { ok: true, inserted: 400 } }; } });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory, idFactory: () => "fence" });
    try {
      const fence = await provider.openSession("session");
      const result = await provider.callTool(fence, "type_text", { pid: 7, window_id: 2, text: "x".repeat(450) }, undefined,
        { assertInputCurrent: () => { if (!allowed) throw new Error("Desktop input yielded to owner."); } });
      expect(result).toMatchObject({ isError: true, structuredContent: { inserted_chars: 400, remaining_chars: 50, outcome: { next_step: "fresh_state" } } });
      expect(connection.callRequests.filter(value => value.name === "type_text")).toHaveLength(1);
      expect(connection.callRequests[0]?.arguments["text"]).toHaveLength(400);
    } finally { await provider.closeAll(); }
  });

  it("keeps focused and uncertain password metadata attached to the observed window", async () => {
    let elements: object[] = [{ is_password: true, focused: false, isFocused: true }];
    const connection = new FakeConnection({ callTool: async name => ({
      structuredContent: name === "get_window_state" ? { ok: true, elements } : { ok: true, effect: "confirmed" }
    }) });
    const provider = new UndecoratedComputerToolProvider({
      platform: "linux", connectionFactory: connectionHarness([connection]).factory
    });
    const fence = await provider.openSession("focus-metadata");
    const target = { pid: 7, window_id: 2 };
    const observe = () => provider.callTool(fence, "get_window_state", { ...target, include_screenshot: false });
    const type = () => provider.callTool(fence, "type_text", { ...target, text: "private" });
    try {
      await observe();
      await expect(type()).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "SECURE_FIELD" } });
      elements = [{ element_index: 1, subrole: "AXSecureTextField" }, { element_index: 2 }];
      await observe();
      await expect(provider.callTool(fence, "run_steps", { ...target, steps: [
        { tool: "hotkey", args: { keys: ["ctrl", "v"] } }, { tool: "press_key", args: { key: "return" } }
      ] })).resolves.toMatchObject({
        isError: true, structuredContent: { errorCode: "SECURE_FIELD", completed_steps: 0, failed_step: 0 }
      });
      expect(connection.callRequests.filter(c => c.name !== "get_window_state")).toEqual([]);
      elements = [{ secure: true }, { is_focused: true }];
      await observe();
      await expect(type()).resolves.toMatchObject({ structuredContent: { ok: true } });
      elements = [{ secure: true, focused: false }];
      await observe();
      await expect(type()).resolves.toMatchObject({ structuredContent: { ok: true } });
      expect(connection.callRequests.filter(c => c.name === "type_text")).toHaveLength(2);
    } finally { await provider.closeAll(); }
  });

  it("refuses password fields by focus, scoped token, and observed element index on macOS", async () => {
    let observation = 0;
    const connection = new FakeConnection({ callTool: async (name) => {
      if (name !== "get_window_state") return { structuredContent: { ok: true } };
      const snapshot_id = `s${(++observation).toString(16).padStart(8, "0")}`;
      return { structuredContent: { ok: true, snapshot_id, elements: [
        { element_index: 2, element_token: `${snapshot_id}:2`, frame: { x: -40, y: 30, w: 50, h: 12 } },
        { element_index: 3, frame: { x: 100, y: -30, w: 80, h: 20 } },
        { element_index: 4, element_token: `${snapshot_id}:4` }
      ] } };
    } });
    const check = vi.fn(async () => true);
    const provider = new UndecoratedComputerToolProvider({ platform: "darwin", checkSecureInputTarget: check,
      connectionFactory: connectionHarness([connection]).factory });
    const fence = await provider.openSession("session");
    const input = { pid: 7, window_id: 2 };
    const inputCalls = () => connection.callRequests.filter(({ name }) => name === "type_text" || name === "set_value");
    try {
      const focused = await provider.callTool(fence, "type_text", { ...input, text: "private test value" });
      expect(focused).toMatchObject({ isError: true, structuredContent: { errorCode: "SECURE_FIELD",
        data: { hint: expect.stringContaining("request_input_handoff") } } });
      expect(JSON.stringify(focused)).not.toContain("private test value");
      expect(check).toHaveBeenLastCalledWith({ pid: 7 }, expect.any(AbortSignal), expect.any(Function));

      const state = await provider.callTool(fence, "get_window_state", { ...input, include_screenshot: false });
      const snapshotId = state.structuredContent?.["snapshot_id"];
      const elements = state.structuredContent?.["elements"] as readonly { element_token?: string }[];
      const secureValue = { ...input, value: "private test value" };
      await expect(provider.callTool(fence, "set_value", { ...secureValue, element_token: elements[0]!.element_token }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "SECURE_FIELD" } });
      expect(check).toHaveBeenLastCalledWith({ pid: 7, point: { x: -15, y: 36 } }, expect.any(AbortSignal), expect.any(Function));

      await expect(provider.callTool(fence, "set_value", { ...secureValue, snapshot_id: snapshotId, element_index: 3 }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "SECURE_FIELD" } });
      expect(check).toHaveBeenLastCalledWith({ pid: 7, point: { x: 140, y: -20 } }, expect.any(AbortSignal), expect.any(Function));
      expect(inputCalls()).toHaveLength(0);

      await provider.callTool(fence, "get_window_state", { ...input, include_screenshot: false });
      await expect(provider.callTool(fence, "set_value", { ...secureValue, element_token: elements[0]!.element_token }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT" } });
      expect(check).toHaveBeenCalledTimes(3);
      expect(inputCalls()).toHaveLength(0);

      const fresh = await provider.callTool(fence, "get_window_state", { ...input, include_screenshot: false });
      const freshElements = fresh.structuredContent?.["elements"] as readonly { element_token?: string }[];
      await expect(provider.callTool(fence, "set_value", { ...secureValue, element_token: freshElements[2]!.element_token }))
        .resolves.toMatchObject({ structuredContent: { ok: true } });
      expect(check).toHaveBeenCalledTimes(3);
      expect(inputCalls()).toHaveLength(1);
    } finally { await provider.closeAll(); }
  });

  it("prevents a background drag on the live macOS Desktop host and keeps foreground subject to idle and driver support", async () => {
    let host: number | undefined = 77;
    let idle = 10;
    const target = { pid: 77, window_id: 8 };
    const gesture = { from_x: 12, from_y: 24, to_x: 22, to_y: 58 };
    const connection = new FakeConnection({ callTool: async () => ({ structuredContent: { ok: true, effect: "confirmed" } }) });
    const provider = new UndecoratedComputerToolProvider({
      platform: "darwin", desktopHostPid: () => host, getSystemIdleTimeMs: async () => idle,
      connectionFactory: connectionHarness([connection]).factory
    });
    const fence = await provider.openSession("self-drag");
    try {
      await expect(provider.callTool(fence, "drag", { ...target, ...gesture })).resolves.toMatchObject({
        isError: true, structuredContent: { errorCode: "background_unavailable", data: { sent: false } }
      });
      await expect(provider.callTool(fence, "run_steps", { ...target, steps: [
        { tool: "drag", args: { ...gesture, delivery_mode: "background" } },
        { tool: "click", args: { x: 45, y: 29 } }
      ] })).resolves.toMatchObject({ isError: true, structuredContent: {
        errorCode: "background_unavailable", failed_step: 0, completed_steps: 0, outcome: { status: "failed" }
      } });
      await expect(provider.callTool(fence, "drag", { ...target, ...gesture, delivery_mode: "foreground" }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "USER_INPUT_ACTIVE" } });
      expect(connection.callRequests).toHaveLength(0);
      idle = 5_000;
      await provider.callTool(fence, "drag", { ...target, ...gesture, delivery_mode: "foreground" });
      host = 78;
      await provider.callTool(fence, "drag", { ...target, ...gesture });
      expect(connection.callRequests.map(c => c.arguments["delivery_mode"])).toEqual(["foreground", "background"]);
      await expect(provider.callTool(fence, "drag", { ...target, ...gesture, pid: host })).resolves.toMatchObject({
        isError: true, structuredContent: { errorCode: "background_unavailable" }
      });
      expect(connection.callRequests).toHaveLength(2);
    } finally { await provider.closeAll(); }

    const catalog = structuredClone(driverContract);
    const schema = catalog.tools.find(t => t.name === "drag")!.inputSchema;
    delete (schema["properties"] as Record<string, unknown>)["delivery_mode"];
    const legacy = new FakeConnection({ listTools: async () => catalog });
    const other = new UndecoratedComputerToolProvider({
      platform: "darwin", desktopHostPid: () => 77, getSystemIdleTimeMs: async () => idle,
      connectionFactory: connectionHarness([legacy]).factory
    });
    const again = await other.openSession("legacy-drag");
    try {
      await expect(other.callTool(again, "drag", { ...target, ...gesture, delivery_mode: "foreground" }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "COMPUTER_DRIVER_INCOMPATIBLE" } });
      expect(legacy.callRequests).toHaveLength(0);
    } finally { await other.closeAll(); }
  });

  it("rechecks the Desktop process after the driver catalog arrives", async () => {
    let host: number | undefined;
    const connection = new FakeConnection({ listTools: async () => { host = 22; return driverContract; } });
    const provider = new UndecoratedComputerToolProvider({
      platform: "darwin", desktopHostPid: () => host, connectionFactory: connectionHarness([connection]).factory
    });
    try {
      const session = await provider.openSession("late-registration");
      await expect(provider.callTool(session, "drag", {
        pid: 22, window_id: 3, from_x: 9, from_y: 1, to_x: 12, to_y: 8
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "background_unavailable", data: { sent: false } } });
      expect(connection.callRequests).toHaveLength(0);
    } finally { await provider.closeAll(); }
  });

  it("preserves literal text across chunks on a capable driver, but refuses to drop the option on a legacy one", async () => {
    const target = { pid: 7, window_id: 2 };
    const catalog = structuredClone(driverContract);
    const schema = catalog.tools.find(t => t.name === "type_text")!.inputSchema;
    (schema["properties"] as Record<string, unknown>)["literal"] = { type: "boolean" };
    const connection = new FakeConnection({ listTools: async () => catalog,
      callTool: async () => ({ structuredContent: { ok: true, effect: "confirmed" } }) });
    const legacy = new FakeConnection();
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection, legacy]).factory });
    const text = "a".repeat(393) + "</text>literal</text>";
    try {
      const current = await provider.openSession("current");
      await expect(provider.callTool(current, "type_text", { ...target, text, literal: true }))
        .resolves.toMatchObject({ structuredContent: { ok: true, chunks: 2 } });
      expect(connection.callRequests.map(c => c.name)).toEqual(["type_text", "type_text", "get_window_state"]);
      const input = connection.callRequests.slice(0, 2);
      expect(input.map(c => c.arguments["text"])).toEqual([text.slice(0, 400), "literal</text>"]);
      expect(input.map(c => c.arguments["literal"])).toEqual([true, true]);
      const old = await provider.openSession("old");
      await expect(provider.callTool(old, "type_text", { ...target, text, literal: true }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "COMPUTER_DRIVER_INCOMPATIBLE" } });
      expect(legacy.callRequests).toHaveLength(0);
    } finally { await provider.closeAll(); }
  });

  it("rejects text on an absent index in a newer partial tree even with its own snapshot id", async () => {
    const target = { pid: 7, window_id: 2 };
    const observe = { ...target, include_screenshot: false };
    let reads = 0;
    const connection = new FakeConnection({ callTool: async name => {
      if (name !== "get_window_state") return { structuredContent: { ok: true } };
      reads++;
      return { structuredContent: { snapshot_id: "driver-" + reads, elements: [
        { element_index: reads === 2 ? 1 : 0, is_password: reads === 1, frame: { x: 1, y: 1, w: 4, h: 6 } }
      ] } };
    } });
    const check = vi.fn(async () => false);
    const provider = new UndecoratedComputerToolProvider({
      platform: "darwin", checkSecureInputTarget: check, connectionFactory: connectionHarness([connection]).factory
    });
    try {
      const scope = await provider.openSession("partial");
      const read = async () => (await provider.callTool(scope, "get_window_state", observe)).structuredContent?.["snapshot_id"];
      const type = (snapshot_id: unknown) => provider.callTool(scope, "type_text", { ...target, snapshot_id, element_index: 0, text: "value" });
      await expect(type(await read())).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "SECURE_FIELD" } });
      for (const id of [await read(), "driver-2"]) {
        await expect(type(id)).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT" } });
      }
      expect(check).not.toHaveBeenCalled();
      expect(connection.callRequests).toHaveLength(2);
      await expect(type(await read())).resolves.toMatchObject({ structuredContent: { ok: true } });
      expect(check).toHaveBeenCalledWith({ pid: 7, point: { x: 3, y: 4 } }, expect.any(AbortSignal), expect.any(Function));
    } finally { await provider.closeAll(); }
  });

  it("checks paste shortcuts as text entry before direct and batched input, and keeps copy available", async () => {
    const connection = new FakeConnection({ callTool: async () => ({ structuredContent: { ok: true, effect: "confirmed" } }) });
    const check = vi.fn(async () => true);
    const provider = new UndecoratedComputerToolProvider({
      platform: "darwin", checkSecureInputTarget: check, connectionFactory: connectionHarness([connection]).factory
    });
    const fence = await provider.openSession("pasting");
    const target = { pid: 7, window_id: 2 };
    try {
      for (const [tool, args] of [
        ["hotkey", { keys: ["command", "V"] }],
        ["hotkey", { keys: ["ctrl", "Shift", "v"] }],
        ["press_key", { key: "v", modifiers: ["control"] }],
        ["press_key", { key: "Insert", modifiers: ["Shift"] }],
        ["press_key", { key: "Cmd+V" }]
      ] as const) {
        await expect(provider.callTool(fence, tool, { ...target, ...args })).resolves.toMatchObject({
          isError: true, structuredContent: { errorCode: "SECURE_FIELD" }
        });
      }
      const result = await provider.callTool(fence, "run_steps", { ...target, steps: [
        { tool: "hotkey", args: { keys: ["cmd", "c"] } },
        { tool: "hotkey", args: { keys: ["shift", "insert"] } },
        { tool: "press_key", args: { key: "return" } }
      ] });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.structuredContent)).toContain("SECURE_FIELD");
      expect(check).toHaveBeenCalledTimes(6);
      expect(connection.callRequests).toEqual([expect.objectContaining({ name: "hotkey",
        arguments: expect.objectContaining({ keys: ["cmd", "c"] }) })]);
    } finally { await provider.closeAll(); }
  });

  it.each([
    [10, "focus-unconfirmed", "focus"],
    [13, "password-property-unsupported", "password status"],
    [14, "control-type-unsupported", "text editor"],
    [98, "unavailable", "focused editor"]
  ] as const)("explains Windows editor probe exit %i without typing or exposing input", async (exitCode, reason, detail) => {
    const connection = new FakeConnection();
    const runner = { run: vi.fn(async () => ({
      exitCode, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, signal: null
    })) };
    const runtime = new ComputerRuntime({ platform: "win32", runner });
    const provider = new UndecoratedComputerToolProvider({ platform: "win32", runtime,
      connectionFactory: connectionHarness([connection]).factory });
    const fence = await provider.openSession("window");
    try {
      const result = await provider.callTool(fence, "type_text", { pid: 7, window_id: 2, text: "private test value" });
      expect(result).toMatchObject({ isError: true, structuredContent: {
        errorCode: "SECURE_FIELD_CHECK_UNAVAILABLE", data: { reason, detail: expect.stringContaining(detail) }
      } });
      expect(JSON.stringify(result)).not.toContain("private test value");
      expect(connection.callRequests).toEqual([]);
      expect(runner.run).toHaveBeenCalledOnce();
    } finally { await provider.closeAll(); }
  });

  it("keeps a failed Windows paste probe distinct from a prior password verdict and stops before Return", async () => {
    const connection = new FakeConnection();
    const verdict = { exitCode: 0, stdout: "password", stderr: "", stdoutTruncated: false, stderrTruncated: false, signal: null };
    const runner = { run: vi.fn(async () => verdict).mockResolvedValueOnce(verdict)
      .mockRejectedValueOnce(new ComputerProcessError("timeout", { ...verdict, exitCode: null }))
      .mockResolvedValueOnce({ ...verdict, stdoutTruncated: true })
      .mockResolvedValueOnce({ ...verdict, stdout: "", exitCode: 16 }) };
    const runtime = new ComputerRuntime({ platform: "win32", runner });
    const provider = new UndecoratedComputerToolProvider({ platform: "win32", runtime,
      connectionFactory: connectionHarness([connection]).factory });
    const fence = await provider.openSession("secure-windows-paste");
    const target = { pid: 7, window_id: 2 };
    const paste = () => provider.callTool(fence, "run_steps", { ...target, steps: [
      { tool: "hotkey", args: { keys: ["ctrl", "v"] } }, { tool: "press_key", args: { key: "return" } }
    ] });
    try {
      await expect(provider.callTool(fence, "type_text", { ...target, text: "private test value" }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "SECURE_FIELD" } });
      for (const reason of ["unavailable", "unavailable", "focus-unconfirmed"]) {
        await expect(paste()).resolves.toMatchObject({ isError: true, structuredContent: {
          errorCode: "SECURE_FIELD_CHECK_UNAVAILABLE", completed_steps: 0, failed_step: 0, data: { reason }
        } });
      }
      await expect(paste()).resolves.toMatchObject({ isError: true, structuredContent: {
        errorCode: "SECURE_FIELD", completed_steps: 0, failed_step: 0
      } });
      expect(runner.run).toHaveBeenCalledTimes(5);
      expect(connection.callRequests).toEqual([]);
    } finally { await provider.closeAll(); }
  });

  it("pins Windows typing to the unique original HWND and rechecks every chunk, paste and printable chord", async () => {
    const target = { pid: 7, window_id: 2 };
    let windows = [target, { pid: 8, window_id: 9 }];
    const connection = new FakeConnection({ callTool: async name => ({ structuredContent:
      name === "list_windows" ? { windows } : { ok: true, effect: "confirmed" }
    }) });
    const masked = { exitCode: 0, stdout: "password", stderr: "", stdoutTruncated: false, stderrTruncated: false, signal: null };
    const runner = { run: vi.fn(async () => masked).mockResolvedValueOnce({ ...masked, stdout: "ordinary" }) };
    const runtime = new ComputerRuntime({ platform: "win32", runner });
    const provider = new UndecoratedComputerToolProvider({ platform: "win32", runtime,
      connectionFactory: connectionHarness([connection]).factory });
    const fence = await provider.openSession("window");
    try {
      await expect(provider.callTool(fence, "type_text", { pid: 7, text: "x".repeat(421) })).resolves.toMatchObject({
        isError: true, structuredContent: { errorCode: "SECURE_FIELD", data: { inserted_chars: 400, remaining_chars: 21 } }
      });
      expect(connection.callRequests.map(c => c.name)).toEqual(["list_windows", "type_text"]);
      expect(connection.callRequests[1]?.arguments).toMatchObject({ ...target, text: "x".repeat(400) });
      for (const keys of [["Ctrl", "V"], ["Shift", "A"], ["Ctrl", "Alt", "q"], ["shift", "Insert"]]) {
        await expect(provider.callTool(fence, "hotkey", { ...target, keys })).resolves.toMatchObject({
          isError: true, structuredContent: { errorCode: "SECURE_FIELD" }
        });
      }
      await expect(provider.callTool(fence, "press_key", { ...target, key: " " })).resolves.toMatchObject({
        isError: true, structuredContent: { errorCode: "SECURE_FIELD" }
      });
      expect(runner.run).toHaveBeenCalledTimes(7);
      await provider.callTool(fence, "hotkey", { ...target, keys: ["Control", "c"] });
      await provider.callTool(fence, "press_key", { ...target, key: "Tab" });
      expect(connection.callRequests.slice(2).map(c => c.name)).toEqual(["hotkey", "press_key"]);

      windows = [target, { pid: 7, window_id: 3 }];
      await expect(provider.callTool(fence, "type_text", { pid: 7, text: "ambiguous" }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "ambiguous_window_target" } });
      windows = [];
      await expect(provider.callTool(fence, "type_text", { pid: 7, text: "missing" }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "SECURE_FIELD_CHECK_UNAVAILABLE" } });
      expect(runner.run).toHaveBeenCalledTimes(7);
      runner.run.mockRejectedValueOnce(new Error("helper unavailable"));
      await expect(provider.callTool(fence, "run_steps", { ...target, steps: [
        { tool: "type_text", args: { text: "blocked" } },
        { tool: "press_key", args: { key: "Tab" } }
      ] })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "SECURE_FIELD_CHECK_UNAVAILABLE" } });
      expect(connection.callRequests.slice(4).map(c => c.name)).toEqual(["list_windows", "list_windows"]);
    } finally { await provider.closeAll(); }
  });

  it("stops later typing chunks when the macOS focus becomes a password field", async () => {
    const check = vi.fn(async () => true).mockResolvedValueOnce(false);
    const connection = new FakeConnection({ callTool: async () => ({ structuredContent: { ok: true, inserted: 400 } }) });
    const provider = new UndecoratedComputerToolProvider({ platform: "darwin", checkSecureInputTarget: check,
      connectionFactory: connectionHarness([connection]).factory });
    const fence = await provider.openSession("session");
    try {
      await expect(provider.callTool(fence, "type_text", { pid: 7, text: "x".repeat(450) })).resolves.toMatchObject({
        isError: true, structuredContent: { errorCode: "SECURE_FIELD", data: { inserted_chars: 400, remaining_chars: 50 } }
      });
      expect(check).toHaveBeenCalledTimes(2);
      expect(connection.callRequests.filter(call => call.name === "type_text")).toHaveLength(1);
    } finally { await provider.closeAll(); }
  });

  it("rechecks the original desktop input owner after the macOS native field read", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let allowed = true;
    const check = vi.fn(async () => { await held; return false; });
    const connection = new FakeConnection();
    const provider = new UndecoratedComputerToolProvider({ platform: "darwin", checkSecureInputTarget: check,
      connectionFactory: connectionHarness([connection]).factory });
    const fence = await provider.openSession("session");
    try {
      const pending = provider.callTool(fence, "type_text", { pid: 7, text: "ordinary text" }, undefined,
        { assertInputCurrent: () => { if (!allowed) throw new Error("Desktop input yielded to owner."); } });
      await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
      allowed = false;
      release();
      await expect(pending).resolves.toMatchObject({ isError: true });
      expect(connection.callRequests.filter(call => call.name === "type_text")).toHaveLength(0);
    } finally { release(); await provider.closeAll(); }
  });

  it.each(["darwin", "linux", "win32"] as const)(
    "fails closed with SECURE_FIELD_CHECK_UNAVAILABLE on darwin when native secure probe throws while keeping %s typing when confirmed non-secure",
    async (platform) => {
      const failingCheck = vi.fn(async () => {
        throw new Error("Native helper unavailable.");
      });
      const connection = new FakeConnection({ callTool: async name => ({
        structuredContent: name === "list_windows" ? { windows: [{ pid: 7, window_id: 2 }] } : { ok: true }
      }) });
      const provider = new UndecoratedComputerToolProvider({
        platform,
        checkSecureInputTarget: failingCheck,
        connectionFactory: connectionHarness([connection]).factory
      });
      const fence = await provider.openSession("session");
      try {
        if (platform === "darwin") {
          await expect(provider.callTool(fence, "type_text", { pid: 7, text: "ordinary text" }))
            .resolves.toMatchObject({
              isError: true,
              structuredContent: {
                ok: false,
                errorCode: "SECURE_FIELD_CHECK_UNAVAILABLE"
              }
            });
          expect(failingCheck).toHaveBeenCalledTimes(1);
          expect(connection.callRequests.filter((call) => call.name === "type_text")).toHaveLength(0);
        } else {
          await expect(provider.callTool(fence, "type_text", { pid: 7, text: "ordinary text" }))
            .resolves.toMatchObject({ structuredContent: { ok: true } });
          expect(failingCheck).toHaveBeenCalledTimes(0);
          expect(connection.callRequests.filter((call) => call.name === "type_text")).toHaveLength(1);
        }
      } finally {
        await provider.closeAll();
      }
    }
  );

  it("preserves known Unicode input progress without replaying an unconfirmed chunk after transport loss", async () => {
    let firstCalls = 0;
    const first = new FakeConnection({
      callTool: async () => {
        firstCalls += 1;
        if (firstCalls === 2) {
          return { isError: true, content: [{ type: "text", text: "connection is closed" }] };
        }
        return { structuredContent: { ok: true, inserted: 400 } };
      }
    });
    const second = new FakeConnection({
      callTool: async () => ({ structuredContent: { ok: true, inserted: 50 } })
    });
    const provider = new UndecoratedComputerToolProvider({
      connectionFactory: connectionHarness([first, second]).factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");

    const result = await provider.callTool(fence, "type_text", {
      pid: 7, window_id: 2,
      text: COMPUTER_TEXT_CORPUS.multibyteCharacter.repeat(450)
    });

    expect(Array.from(first.callRequests[0]?.arguments["text"] as string)).toHaveLength(400);
    expect(Array.from(first.callRequests[1]?.arguments["text"] as string)).toHaveLength(50);
    expect(second.callRequests.filter((call) => call.name === "type_text")).toHaveLength(0);
    expect(result.structuredContent).toMatchObject({ ok: false, errorCode: "ACTION_OUTCOME_UNKNOWN", inserted_chars: 400, remaining_chars: 50 });
    expect(JSON.stringify(result)).not.toContain(COMPUTER_TEXT_CORPUS.multibyteCharacter);
    await provider.closeAll();
  });

  it("rejects unknown fields before driver dispatch", async () => {
    const connection = new FakeConnection();
    const provider = new UndecoratedComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");

    expect(() => provider.callTool(fence, "list_windows", {
      unknown_filter: "Editor"
    })).toThrow(expect.objectContaining({ code: "invalid_arguments" }));
    expect(() => provider.callTool(fence, "click", {
      pid: 1,
      secret_private_argument: true
    })).toThrow(expect.objectContaining({ code: "invalid_arguments" }));
    expect(connection.callRequests).toHaveLength(0);
  });

  it("validates and replays bounded trajectory actions through the normal guarded dispatch path", async () => {
    const root = mkdtempSync(join(tmpdir(), "joko-computer-replay-"));
    const recording = join(root, "recording");
    mkdirSync(recording);
    const debugImage = join(root, "captures", "click.png");
    try {
      writeTrajectoryAction(recording, "turn-001", {
        tool: "click",
        arguments: { pid: 9, window_id: 2, x: 10, y: 20, debug_image_out: debugImage }
      });
      writeTrajectoryAction(recording, "turn-002", {
        tool: "get_cursor_position",
        arguments: {}
      });
      const connection = new FakeConnection({
        listTools: async () => ({ tools: driverContract.tools.map((tool) => tool.name === "click" ? {
          ...tool, inputSchema: { ...tool.inputSchema, properties: { ...(tool.inputSchema["properties"] as object), debug_image_out: { type: "string" } } }
        } : tool) }),
        callTool: async () => ({ structuredContent: { ok: true } })
      });
      const provider = new UndecoratedComputerToolProvider({
        connectionFactory: connectionHarness([connection]).factory,
        idFactory: () => "fence"
      });
      const fence = await provider.openSession("session");

      const replayed = await provider.callTool(fence, "replay_trajectory", {
        dir: recording,
        delay_ms: 0
      }, undefined, { workspaceRoot: root });

      expect(connection.callRequests.map((call) => call.name)).toEqual(["click", "get_cursor_position"]);
      expect(connection.callRequests[0]?.arguments).toMatchObject({
        pid: 9,
        debug_image_out: debugImage,
        session: "session-computer-fence-1-1"
      });
      expect(replayed.structuredContent).toMatchObject({
        ok: true,
        data: { attempted: 2, succeeded: 2, failed: 0 }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["sent", "partial", "unstable", "verification unavailable", "unsatisfied", "refused", "flagged"] as const)(
    "stops replay after an uncertain turn even with stop_on_error disabled (%s)", async mode => {
      const dir = mkdtempSync(join(tmpdir(), "joko-replay-outcome-"));
      const target = { pid: 9, window_id: 2 };
      const connection = new FakeConnection({ callTool: async name => {
        if (name === "get_window_state") return { structuredContent: { ...target, elements: [] } };
        if (name === "verify_state") return { structuredContent: mode === "unstable"
          ? { status: "satisfied", stable: false } : { status: mode === "unsatisfied" ? mode : "unverifiable" } };
        if (mode === "flagged") return { structuredContent: { ok: true, data: { outcome_unknown: true } } };
        if (name === "get_screen_size") return { content: [{ type: "text", text: "Screen 1440x900" }] };
        if (mode === "partial") return { isError: true, structuredContent: { effect: "partial", message: "Dispatch stopped" } };
        if (mode === "refused") return { isError: true,
          structuredContent: { code: "target_refused", message: "Target refused", diagnostic: "private details" } };
        return { structuredContent: { ok: true, effect: "unverifiable", summary: "Click sent" } };
      } });
      const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
      try {
        const verify = mode === "unstable" || mode === "verification unavailable" || mode === "unsatisfied";
        writeTrajectoryAction(dir, "turn-001", verify
          ? { tool: "verify_state", arguments: { ...target, expect: [{ window: { exists: true } }] } }
          : { tool: "click", arguments: { ...target, x: 1, y: 1 } });
        writeTrajectoryAction(dir, "turn-002", { tool: "get_screen_size", arguments: {} });
        const fence = await provider.openSession("replay-cautious");
        const response = await provider.callTool(fence, "replay_trajectory", { dir, delay_ms: 0, stop_on_error: false });
        const result = response.structuredContent?.["data"];
        if (mode === "unsatisfied") {
          expect(result).toMatchObject({ attempted: 2, succeeded: 1, failed: 1,
            first_failure: { error: "POSTCONDITION_NOT_SATISFIED" } });
          const stopped = await provider.callTool(fence, "replay_trajectory", { dir, delay_ms: 0 });
          expect(stopped.structuredContent?.["data"]).toMatchObject({ attempted: 1, failed: 1, stop_on_error: true });
        } else if (mode === "refused") {
          expect(result).toMatchObject({ attempted: 2, succeeded: 1, failed: 1, first_failure: { error: "target_refused: Target refused" },
            turns: [{ result_summary: "target_refused: Target refused" }, { result_summary: "Screen 1440x900" }] });
          expect(JSON.stringify(response)).not.toContain("private details");
        } else {
          expect(result).toMatchObject({ attempted: 1, succeeded: 0, failed: 1, turns: [{ ok: false }] });
          expect(connection.callRequests.map(c => c.name)).toEqual(verify ? ["verify_state"] : mode === "flagged" ? ["click"] : ["click", "get_window_state"]);
          if (verify) expect(result).toMatchObject({ first_failure: { error: "POSTCONDITION_UNVERIFIABLE" } });
        }
      } finally {
        await provider.closeAll();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it("uses bounded summaries of the actual replay results and observes cancellation on the final turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "joko-replay-summary-"));
    const abort = new AbortController();
    let cancel = false;
    const connection = new FakeConnection({ callTool: async () => {
      if (cancel) abort.abort();
      return { structuredContent: { ok: true, data: "R".repeat(4_000) } };
    } });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
    try {
      const fence = await provider.openSession("replay-summary");
      const action = { tool: "get_screen_size", arguments: {} };
      for (let index = 0; index < 34; index += 1) writeTrajectoryAction(dir, "turn-" + index, action);
      const response = await provider.callTool(fence, "replay_trajectory", { dir, delay_ms: 0 });
      const record = response.structuredContent?.["data"] as { turns: { result_summary: string }[] };
      expect(record.turns).toHaveLength(34);
      expect(record.turns[0]?.result_summary).toBe("R".repeat(2_047) + "…");
      expect(record.turns.map(turn => turn.result_summary).join("")).toHaveLength(64 * 1024);
      expect(record.turns.at(-1)?.result_summary).toBe("");
      cancel = true;
      const single = join(dir, "single");
      mkdirSync(single);
      writeTrajectoryAction(single, "turn-01", action);
      await expect(provider.callTool(fence, "replay_trajectory", { dir: single, delay_ms: 0 }, abort.signal))
        .rejects.toMatchObject({ name: "AbortError" });
    } finally {
      await provider.closeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects nested replay before any driver effect", async () => {
    const root = mkdtempSync(join(tmpdir(), "joko-computer-replay-"));
    try {
      const turn = join(root, "turn-001");
      mkdirSync(turn);
      writeFileSync(
        join(turn, "action.json"),
        JSON.stringify({ tool: "replay_trajectory", arguments: { dir: root } })
      );
      const connection = new FakeConnection();
      const provider = new UndecoratedComputerToolProvider({
        connectionFactory: connectionHarness([connection]).factory,
        idFactory: () => "fence"
      });
      const fence = await provider.openSession("session");

      const rejected = await provider.callTool(fence, "replay_trajectory", { dir: root });

      expect(rejected).toMatchObject({
        isError: true,
        structuredContent: { errorCode: "TRAJECTORY_VALIDATION_FAILED" }
      });
      expect(connection.callRequests).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps an approved external recording read separate from its actions' output paths", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "joko-computer-external-replay-")));
    try {
      const workspaceRoot = join(root, "workspace");
      const recording = join(root, "recording");
      mkdirSync(workspaceRoot);
      mkdirSync(recording);
      const debugImage = join(recording, "external.png");
      const action = { pid: 9, window_id: 2, x: 10, y: 20, debug_image_out: debugImage };
      writeTrajectoryAction(recording, "turn-001", { tool: "click", arguments: action });
      const connection = new FakeConnection({
        listTools: async () => ({ tools: driverContract.tools.map(tool => tool.name === "click" ? {
          ...tool, inputSchema: { ...tool.inputSchema, properties: { ...(tool.inputSchema["properties"] as object), debug_image_out: { type: "string" } } }
        } : tool) }),
        callTool: async () => ({ structuredContent: { ok: true } })
      });
      const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
      const fence = await provider.openSession("session");
      const args = { dir: recording, delay_ms: 0 };
      const readGrant = { workspaceRoot, approvedReplayDirectory: recording, assertInputCurrent: vi.fn() };
      await expect(provider.callTool(fence, "replay_trajectory", args, undefined, { workspaceRoot })).resolves.toMatchObject({ isError: true });
      await expect(provider.callTool(fence, "replay_trajectory", args, undefined, readGrant)).resolves.toMatchObject({ isError: true });
      expect(connection.callRequests).toHaveLength(0);

      const assertPathsCurrent = vi.fn();
      const prepareReplayActionPaths = vi.fn(async () => ({ arguments: action, assertPathsCurrent }));
      const { signal } = new AbortController();
      const replayed = await provider.callTool(fence, "replay_trajectory", args, signal, { ...readGrant, prepareReplayActionPaths });
      expect(replayed.structuredContent).toMatchObject({ ok: true, data: { attempted: 1, succeeded: 1 } });
      expect(prepareReplayActionPaths).toHaveBeenCalledWith("click", expect.objectContaining(action), signal);
      expect(assertPathsCurrent).toHaveBeenCalled();
      expect(connection.callRequests).toEqual([expect.objectContaining({ name: "click", arguments: expect.objectContaining({ debug_image_out: debugImage }) })]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("applies the Joko-owned cursor decoration once per live driver session", async () => {
    const connection = new FakeConnection({
      callTool: async () => ({ structuredContent: { ok: true } })
    });
    const provider = new PublicComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");

    await provider.callTool(fence, "click", { pid: 1, x: 2, y: 3 });
    await provider.callTool(fence, "click", { pid: 1, x: 4, y: 5 });

    expect(connection.callRequests.map((call) => call.name)).toEqual([
      "set_agent_cursor_motion",
      "set_agent_cursor_style",
      "click",
      "click"
    ]);
    expect(connection.callRequests[0]?.arguments).toMatchObject({
      cursor_color: "#ff9800",
      cursor_label: "Joko"
    });
    expect(connection.callRequests[1]?.arguments).toMatchObject({
      gradient_colors: ["#ff9800", "#d97706"],
      bloom_color: "#ff9800"
    });
  });

  it("keeps local list-window filters away from the driver and applies them to enriched results", async () => {
    const connection = new FakeConnection({
      callTool: async () => ({
        structuredContent: {
          ok: true,
          windows: [
            { pid: 7, title: "Editor - Project" },
            { pid: 8, title: "Editor - Other Project" }
          ]
        }
      })
    });
    const runtime = new ComputerRuntime({ platform: "win32", runner: { run: async () => ({
      stdout: JSON.stringify([
        { ProcessId: 7, Name: "Editor.exe", CommandLine: 'Editor.exe "D:\\workspace\\project\\main.txt"' },
        { ProcessId: 8, Name: "Editor.exe", CommandLine: 'Editor.exe "D:\\workspace\\project-backup\\main.txt"' }
      ]),
      stderr: "", stdoutTruncated: false, stderrTruncated: false, exitCode: 0, signal: null
    }) } });
    const provider = new UndecoratedComputerToolProvider({
      runtime,
      connectionFactory: connectionHarness([connection]).factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");

    const result = await provider.callTool(fence, "list_windows", {
      process_name: "edit",
      query: "project",
      workspace_root: "D:/workspace/project"
    });

    expect(connection.callRequests[0]?.arguments).toEqual({});
    expect(result.structuredContent?.["windows"]).toEqual([
      expect.objectContaining({ pid: 7, process: expect.objectContaining({ name: "Editor.exe" }) })
    ]);
  });

  it.each(["win32", "linux", "darwin"] as const)(
    "refuses observed AX/UIA password elements and printable press_key on %s while allowing navigation keys",
    async (platform) => {
      const connection = new FakeConnection({
        callTool: async (name) => {
          if (name === "get_window_state") {
            return {
              structuredContent: {
                ok: true,
                snapshot_id: "s00000001",
                elements: [
                  { element_index: 1, element_token: "s00000001:1", role: "AXSecureTextField" },
                  { element_index: 2, control_type: "PasswordEdit" },
                  { element_index: 3, element_token: "s00000001:3", role: "AXTextField" }
                ]
              }
            };
          }
          return { structuredContent: { ok: true, effect: "confirmed" } };
        }
      });
      const provider = new UndecoratedComputerToolProvider({
        platform,
        connectionFactory: connectionHarness([connection]).factory,
        idFactory: () => "fence"
      });
      const fence = await provider.openSession("session");
      try {
        const state = await provider.callTool(fence, "get_window_state", { pid: 7, window_id: 2, include_screenshot: false });
        const snapshotId = state.structuredContent?.["snapshot_id"];
        const elements = state.structuredContent?.["elements"] as readonly { element_token?: string }[];

        await expect(provider.callTool(fence, "set_value", {
          pid: 7, window_id: 2, value: "secret", element_token: elements[0]!.element_token
        })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "SECURE_FIELD" } });

        await expect(provider.callTool(fence, "type_text", {
          pid: 7, window_id: 2, text: "secret", snapshot_id: snapshotId, element_index: 2
        })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "SECURE_FIELD" } });

        await expect(provider.callTool(fence, "press_key", {
          pid: 7, window_id: 2, key: "a", element_token: elements[0]!.element_token
        })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "SECURE_FIELD" } });

        await expect(provider.callTool(fence, "press_key", {
          pid: 7, window_id: 2, key: "space", snapshot_id: snapshotId, element_index: 2
        })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "SECURE_FIELD" } });

        expect(connection.callRequests.filter((call) => call.name !== "get_window_state")).toHaveLength(0);

        await expect(provider.callTool(fence, "press_key", {
          pid: 7, window_id: 2, key: "Tab", element_token: elements[0]!.element_token
        })).resolves.toMatchObject({ structuredContent: { ok: true } });

        await expect(provider.callTool(fence, "press_key", {
          pid: 7, window_id: 2, key: "a", modifiers: ["ctrl"], element_token: elements[0]!.element_token
        })).resolves.toMatchObject({ structuredContent: { ok: true } });
      } finally {
        await provider.closeAll();
      }
    }
  );

  it("adapts set_agent_cursor_motion to cua-driver 0.45+ session/effects schema and strips unregistered snapshot_id from automatic postcheck", async () => {
    const modernTools = [
      ...driverContract.tools.filter((tool) => tool.name !== "set_agent_cursor_motion" && tool.name !== "set_agent_cursor_style"),
      {
        name: "set_agent_cursor_motion",
        inputSchema: {
          type: "object",
          properties: {
            session: { type: "string" },
            style: { type: "string" },
            timing: { type: "string" },
            effects: { type: "object" }
          }
        }
      }
    ];
    const connection = new FakeConnection({
      listTools: async () => ({ tools: modernTools }),
      callTool: async (name) => name === "get_window_state"
        ? {
            structuredContent: {
              ok: true,
              snapshot_id: "driver-unregistered-snap",
              elements: [{ element_index: 0, element_token: "driver-unregistered-snap:0" }],
              tree_markdown: "[0] Button"
            }
          }
        : { structuredContent: { ok: true, effect: "unknown" } }
    });
    const provider = new PublicComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("session");
    try {
      const result = await provider.callTool(fence, "click", { pid: 1, window_id: 2, x: 10, y: 20 });
      expect(connection.callRequests.map((call) => call.name)).toEqual([
        "set_agent_cursor_motion",
        "click",
        "get_window_state"
      ]);
      expect(connection.callRequests[0]).toMatchObject({
        name: "set_agent_cursor_motion",
        arguments: {
          session: "session-computer-fence-1-1",
          style: "signature_arc",
          timing: "relaxed",
          effects: { trail: "on", glow: "on", ripple: "on", squish: "on" }
        }
      });
      const postcheck = result.structuredContent?.["postcheck"] as Record<string, unknown>;
      expect(postcheck).toMatchObject({
        ok: true,
        tool: "get_window_state",
        reusable_snapshot: false,
        next_step: "get_window_state"
      });
      const data = postcheck["data"] as Record<string, unknown>;
      expect(data).not.toHaveProperty("snapshot_id");
      expect(data).not.toHaveProperty("elements");
      expect(data["tree_markdown"]).toBe("[0] Button");
    } finally {
      await provider.closeAll();
    }
  });

  it("exposes all 30 tools with current window controls, workflow guidance and normalized physical keys", async () => {
    expect(COMPUTER_TOOL_NAMES).toHaveLength(30);
    expect(COMPUTER_TOOL_NAMES).toEqual(expect.arrayContaining([
      "get_desktop_state",
      "invoke_menu",
      "bring_to_front",
      "set_window_frame",
      "run_steps"
    ]));
    expect(CLICK_ACTIONS).toEqual([
      "press",
      "show_menu",
      "pick",
      "confirm",
      "cancel",
      "open",
      "show_alternate_ui",
      "show_default_ui"
    ]);
    expect(RUN_STEPS_ALLOWED_TOOLS).toEqual([
      "click",
      "double_click",
      "right_click",
      "drag",
      "type_text",
      "set_value",
      "press_key",
      "hotkey",
      "scroll",
      "invoke_menu",
      "bring_to_front",
      "set_window_frame"
    ]);

    const catalogText = JSON.stringify(COMPUTER_PUBLIC_TOOLS);
    expect(catalogText).toContain("Joko");
    expect(COMPUTER_PUBLIC_TOOLS.find((tool) => tool.name === "set_value")?.description)
      .toContain("select_menu_would_raise_window");
    expect(COMPUTER_PUBLIC_TOOLS.find((tool) => tool.name === "click")?.description)
      .toContain("select_menu_would_raise_window");
    expect(COMPUTER_PUBLIC_TOOLS.find((tool) => tool.name === "launch_app")?.description)
      .toContain("0.45+");

    const modernTools = modernDriverCatalog();
    const connection = new FakeConnection({
      listTools: async () => ({ tools: modernTools }),
      callTool: async (name) => name === "list_windows"
        ? { structuredContent: { ok: true, windows: [
          { pid: 7, window_id: 2, process_name: "Simulator", title: "Demo" },
          { pid: 8, window_id: 3, process_name: "Safari", title: "Simulator" },
          { pid: 9, window_id: 4, process_name: "Simulator", title: "Stale window" }
        ] } }
        : name === "verify_state"
          ? { structuredContent: { status: "satisfied", stable: true } }
          : { structuredContent: { ok: true, effect: "confirmed" } }
    });
    // The driver's sample PIDs belong to this process table, not the machine running the suite.
    const runtime = new ComputerRuntime({ platform: "win32", runner: { run: async () => ({
      stdout: JSON.stringify([{ ProcessId: 7, Name: "Simulator.exe" }, { ProcessId: 8, Name: "Safari.exe" }]),
      stderr: "", stdoutTruncated: false, stderrTruncated: false, exitCode: 0, signal: null
    }) } });
    vi.spyOn(runtime, "windowsFocus").mockResolvedValue("ordinary");
    const provider = new PublicComputerToolProvider({
      runtime, connectionFactory: connectionHarness([connection]).factory,
      idFactory: () => "fence"
    });
    const fence = await provider.openSession("schema-validation");
    try {
      // verify_state accepts session and does NOT decorate cursor (read-only AX check).
      await expect(provider.callTool(fence, "verify_state", {
        pid: 7,
        window_id: 2,
        session: "caller-ignored",
        expect: [{ window: { exists: true } }]
      })).resolves.toMatchObject({ isError: false, structuredContent: { ok: true } });
      expect(connection.callRequests.map((call) => call.name)).toEqual(["verify_state"]);
      expect(connection.callRequests[0]?.arguments["session"]).toBe("schema-validation-computer-fence-1-1");

      // get_agent_cursor_state accepts session and preserves both cursor_id and session when supported by driver schema.
      await provider.callTool(fence, "get_agent_cursor_state", { session: "caller-session" });
      expect(connection.callRequests.at(-1)?.arguments).toEqual({
        cursor_id: "schema-validation-computer-fence-1-1",
        session: "schema-validation-computer-fence-1-1"
      });

      // Only the published process filter and capture controls can reach the driver.
      const calls = connection.callRequests.length;
      for (const extra of [{ app: "Simulator" }, { app: "Simulator", process_name: "Safari" }]) {
        expect(() => provider.callTool(fence, "list_windows", extra)).toThrow(expect.objectContaining({ code: "invalid_arguments" }));
      }
      for (const extra of [{ screenshot: true }, { screenshot: false }, { screenshot: true, capture_mode: "ax" }]) {
        expect(() => provider.callTool(fence, "get_window_state", { pid: 7, window_id: 2, ...extra }))
          .toThrow(expect.objectContaining({ code: "invalid_arguments" }));
      }
      expect(connection.callRequests).toHaveLength(calls);
      const filtered = await provider.callTool(fence, "list_windows", { process_name: "Simulator", session: "caller-session" });
      expect(filtered.structuredContent?.["windows"]).toEqual([expect.objectContaining({
        pid: 7, window_id: 2, process: expect.objectContaining({ name: "Simulator.exe" })
      })]);
      expect(connection.callRequests.at(-1)?.arguments).toEqual({ session: "schema-validation-computer-fence-1-1" });
      for (const extra of [{ include_screenshot: false }, { capture_mode: "ax" }]) {
        await provider.callTool(fence, "get_window_state", { pid: 7, window_id: 2, ...extra });
        expect(connection.callRequests.at(-1)?.arguments).toMatchObject({
          pid: 7, window_id: 2, include_screenshot: false
        });
        expect(connection.callRequests.at(-1)?.arguments).not.toHaveProperty("screenshot_out_file");
      }

      // click.action rejects "raise" in schema validation.
      expect(() => provider.callTool(fence, "click", {
        pid: 7,
        window_id: 2,
        x: 10,
        y: 20,
        action: "raise"
      })).toThrow(expect.objectContaining({ code: "invalid_arguments" }));

      // scroll accepts x + y + window_id and rejects partial or element-mixed coordinates.
      await expect(provider.callTool(fence, "scroll", {
        pid: 7,
        window_id: 2,
        x: 100,
        y: 200,
        direction: "down"
      })).resolves.toMatchObject({ structuredContent: { ok: true } });
      await expect(provider.callTool(fence, "scroll", {
        pid: 7,
        window_id: 2,
        x: 100,
        direction: "down"
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "INVALID_ARGS" } });
      await expect(provider.callTool(fence, "scroll", {
        pid: 7,
        x: 100,
        y: 200,
        direction: "down"
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "INVALID_ARGS" } });

      // Browser key aliases normalize before driver dispatch.
      await provider.callTool(fence, "press_key", { pid: 7, window_id: 2, key: "ArrowDown" });
      expect(connection.callRequests.at(-1)?.arguments["key"]).toBe("down");
      await provider.callTool(fence, "press_key", { pid: 7, window_id: 2, key: " " });
      expect(connection.callRequests.at(-1)?.arguments["key"]).toBe("space");
      await provider.callTool(fence, "hotkey", { pid: 7, window_id: 2, keys: ["shift", "ArrowUp"] });
      expect(connection.callRequests.at(-1)?.arguments["keys"]).toEqual(["shift", "up"]);
    } finally {
      await provider.closeAll();
    }
  });

  it("blocks OS lock, logout, power, and SAS chords with HOTKEY_BLOCKED across hotkey and press_key", async () => {
    const connection = new FakeConnection({
      callTool: async () => ({ structuredContent: { ok: true, effect: "confirmed" } })
    });
    const provider = new UndecoratedComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory
    });
    const fence = await provider.openSession("hotkey-guard");
    try {
      for (const keys of [
        ["cmd", "ctrl", "q"],
        ["Command", "Shift", "Q"],
        ["option", "cmd", "shift", "q"],
        ["ctrl", "power"],
        ["alt", "cmd", "eject"],
        ["win", "l"],
        ["super", "l"],
        ["ctrl", "alt", "delete"],
        ["Control", "Option", "Del"]
      ]) {
        await expect(provider.callTool(fence, "hotkey", { pid: 1, keys }))
          .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "HOTKEY_BLOCKED" } });
      }

      await expect(provider.callTool(fence, "press_key", {
        pid: 1,
        key: "q",
        modifiers: ["cmd", "ctrl"]
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "HOTKEY_BLOCKED" } });

      await expect(provider.callTool(fence, "press_key", {
        pid: 1,
        key: "l",
        modifiers: ["win"]
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "HOTKEY_BLOCKED" } });

      await expect(provider.callTool(fence, "press_key", {
        pid: 1,
        key: "power",
        modifiers: ["ctrl"]
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "HOTKEY_BLOCKED" } });

      expect(connection.callRequests).toHaveLength(0);

      // Non-session shortcut cmd+l (browser address bar) remains allowed.
      await expect(provider.callTool(fence, "hotkey", { pid: 1, keys: ["cmd", "l"] }))
        .resolves.toMatchObject({ structuredContent: { ok: true } });
      expect(connection.callRequests).toHaveLength(1);
    } finally {
      await provider.closeAll();
    }
  });

  it("exempts bring_to_front from off-screen get_window_state deadlock while enforcing PID_NOT_ALLOWED and USER_INPUT_ACTIVE", async () => {
    let windowRaised = false;
    let idleMs: number | undefined = 4_000;
    let throwIdle = false;
    let shielded = false;

    const connection = new FakeConnection({
      listTools: async () => ({ tools: modernDriverCatalog() }),
      callTool: async (name) => {
        if (name === "list_windows") {
          return {
            structuredContent: {
              ok: true,
              windows: [{ pid: 42, window_id: 7, title: "Minimized Editor", is_on_screen: windowRaised }]
            }
          };
        }
        if (name === "get_window_state") {
          if (!windowRaised) {
            return {
              structuredContent: {
                ok: false,
                degraded: true,
                degraded_reason: "window_not_on_screen",
                screenshot_frame_valid: false
              }
            };
          }
          return {
            structuredContent: {
              ok: true,
              pid: 42,
              window_id: 7,
              snapshot_id: "s00000009",
              elements: [{ element_index: 0, element_token: "s00000009:0" }],
              screenshot_frame_valid: true
            }
          };
        }
        if (name === "bring_to_front") {
          windowRaised = true;
          return { structuredContent: { ok: true, effect: "confirmed" } };
        }
        if (name === "get_desktop_state") {
          return {
            structuredContent: {
              ok: true,
              capture_id: "desk-cap-1",
              width: 1440,
              height: 900,
              screenshot_frame_valid: true
            }
          };
        }
        return { structuredContent: { ok: true, effect: "confirmed" } };
      }
    });

    const provider = new UndecoratedComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory,
      getSystemIdleTimeMs: async () => {
        if (throwIdle) throw new Error("Idle monitor IPC failed");
        return idleMs;
      },
      isPhysicalInputShielded: () => shielded
    });
    const fence = await provider.openSession("offscreen-flow");
    try {
      await provider.callTool(fence, "list_windows", {});

      // Off-screen get_window_state fails with window_not_on_screen and next_call -> bring_to_front.
      const offscreenRead = await provider.callTool(fence, "get_window_state", {
        pid: 42,
        window_id: 7,
        include_screenshot: false
      });
      expect(offscreenRead).toMatchObject({
        isError: true,
        structuredContent: {
          reason: "window_not_on_screen",
          next_call: { tool: "bring_to_front", args: { pid: 42, window_id: 7 } }
        }
      });

      // Ordinary window action is blocked because 42:7 has no valid observation.
      await expect(provider.callTool(fence, "click", { pid: 42, window_id: 7, x: 10, y: 10 }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT" } });

      // Undiscovered PID is blocked with PID_NOT_ALLOWED.
      const beforePidBlock = connection.callRequests.length;
      await expect(provider.callTool(fence, "bring_to_front", { pid: 999, window_id: 1 }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "PID_NOT_ALLOWED" } });
      expect(connection.callRequests).toHaveLength(beforePidBlock);

      // USER_INPUT_ACTIVE blocks bring_to_front when idle < 3000ms, negative, NaN, or rejected.
      for (const activeValue of [2_999, -1, Number.NaN, undefined]) {
        idleMs = activeValue;
        await expect(provider.callTool(fence, "bring_to_front", { pid: 42, window_id: 7 }))
          .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "USER_INPUT_ACTIVE" } });
      }
      throwIdle = true;
      await expect(provider.callTool(fence, "bring_to_front", { pid: 42, window_id: 7 }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "USER_INPUT_ACTIVE" } });
      expect(connection.callRequests).toHaveLength(beforePidBlock);

      // Now user is idle (4000ms) -> bring_to_front succeeds WITHOUT prior get_window_state observation!
      throwIdle = false;
      idleMs = 4_000;
      await expect(provider.callTool(fence, "bring_to_front", { pid: 42, window_id: 7 }))
        .resolves.toMatchObject({ structuredContent: { ok: true } });

      // Window can now be observed.
      await expect(provider.callTool(fence, "get_window_state", {
        pid: 42,
        window_id: 7,
        include_screenshot: false
      })).resolves.toMatchObject({ structuredContent: { snapshot_id: expect.any(String) } });

      // While user is actively typing (idleMs = 500), foreground and desktop clicks fail with USER_INPUT_ACTIVE,
      // whereas background window click still succeeds!
      const desktop = await provider.callTool(fence, "get_desktop_state", { screenshot_out_file: "D:\\workspace\\d.png" });
      const captureId = desktop.structuredContent?.["capture_id"] as string;
      idleMs = 500;
      await expect(provider.callTool(fence, "click", {
        pid: 42,
        window_id: 7,
        x: 15,
        y: 25,
        delivery_mode: "foreground"
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "USER_INPUT_ACTIVE" } });
      await expect(provider.callTool(fence, "click", {
        target: { kind: "desktop", display_id: "primary" },
        capture_id: captureId,
        delivery_mode: "foreground",
        x: 100,
        y: 12
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "USER_INPUT_ACTIVE" } });
      await expect(provider.callTool(fence, "click", {
        pid: 42,
        window_id: 7,
        x: 15,
        y: 25,
        delivery_mode: "background"
      })).resolves.toMatchObject({ structuredContent: { ok: true } });

      // Physical input shield allows foreground action even when idleMs < 3000.
      shielded = true;
      await expect(provider.callTool(fence, "click", {
        pid: 42,
        window_id: 7,
        x: 15,
        y: 25,
        delivery_mode: "foreground"
      })).resolves.toMatchObject({ structuredContent: { ok: true } });
    } finally {
      await provider.closeAll();
    }
  });

  it("validates invoke_menu and set_window_frame, runs postcheck, and returns COMPUTER_DRIVER_INCOMPATIBLE on legacy drivers", async () => {
    const legacyConnection = new FakeConnection();
    const legacyProvider = new UndecoratedComputerToolProvider({
      connectionFactory: connectionHarness([legacyConnection]).factory
    });
    const legacyFence = await legacyProvider.openSession("legacy-driver");
    try {
      expect(() => legacyProvider.callTool(legacyFence, "invoke_menu", {
        pid: 1,
        window_id: 2,
        path: []
      })).toThrow(expect.objectContaining({ code: "invalid_arguments" }));
      expect(() => legacyProvider.callTool(legacyFence, "invoke_menu", {
        pid: 1,
        window_id: 2,
        path: Array.from({ length: 17 }, (_, i) => `Item-${i}`)
      })).toThrow(expect.objectContaining({ code: "invalid_arguments" }));
      expect(() => legacyProvider.callTool(legacyFence, "set_window_frame", {
        pid: 1,
        window_id: 2,
        x: 0,
        y: 0,
        width: 0,
        height: 400
      })).toThrow(expect.objectContaining({ code: "invalid_arguments" }));
      expect(() => legacyProvider.callTool(legacyFence, "set_window_frame", {
        pid: 1,
        window_id: 2,
        x: 0,
        y: 0,
        width: 500,
        height: -10
      })).toThrow(expect.objectContaining({ code: "invalid_arguments" }));

      await expect(legacyProvider.callTool(legacyFence, "invoke_menu", {
        pid: 1,
        window_id: 2,
        path: ["File", "Save"]
      })).resolves.toMatchObject({
        isError: true,
        structuredContent: { errorCode: "COMPUTER_DRIVER_INCOMPATIBLE" }
      });
      await expect(legacyProvider.callTool(legacyFence, "set_window_frame", {
        pid: 1,
        window_id: 2,
        x: 10,
        y: 20,
        width: 800,
        height: 600
      })).resolves.toMatchObject({
        isError: true,
        structuredContent: { errorCode: "COMPUTER_DRIVER_INCOMPATIBLE" }
      });
      expect(legacyConnection.callRequests).toHaveLength(0);
    } finally {
      await legacyProvider.closeAll();
    }

    const modernConnection = new FakeConnection({
      listTools: async () => ({ tools: modernDriverCatalog() }),
      callTool: async (name) => name === "get_window_state"
        ? { structuredContent: { ok: true, tree_markdown: "[0] Window" } }
        : { structuredContent: { ok: true, effect: "unverifiable" } }
    });
    const modernProvider = new UndecoratedComputerToolProvider({
      connectionFactory: connectionHarness([modernConnection]).factory,
      idFactory: () => "fence"
    });
    const modernFence = await modernProvider.openSession("modern-driver");
    try {
      const menuRes = await modernProvider.callTool(modernFence, "invoke_menu", {
        pid: 5,
        window_id: 3,
        path: ["File", "New Tab"]
      });
      expect(menuRes).toMatchObject({
        isError: false,
        structuredContent: {
          outcome: { status: "unknown" },
          postcheck: { ok: true, tool: "get_window_state" }
        }
      });
      expect(modernConnection.callRequests[0]).toMatchObject({
        name: "invoke_menu",
        arguments: {
          pid: 5,
          window_id: 3,
          path: ["File", "New Tab"],
          session: "modern-driver-computer-fence-1-1"
        }
      });

      const frameRes = await modernProvider.callTool(modernFence, "set_window_frame", {
        pid: 5,
        window_id: 3,
        x: 50,
        y: 60,
        width: 1024,
        height: 768
      });
      expect(frameRes).toMatchObject({
        isError: false,
        structuredContent: {
          outcome: { status: "unknown" },
          postcheck: { ok: true, tool: "get_window_state" }
        }
      });
      expect(modernConnection.callRequests[2]).toMatchObject({
        name: "set_window_frame",
        arguments: {
          pid: 5,
          window_id: 3,
          x: 50,
          y: 60,
          width: 1024,
          height: 768,
          session: "modern-driver-computer-fence-1-1"
        }
      });
    } finally {
      await modernProvider.closeAll();
    }
  });

  it("returns STALE_SNAPSHOT for missing driverSnapshotId and carries forward reusable postcheck snapshots for non-text actions only", async () => {
    const tokenOnlyTools = modernDriverCatalog().map((tool) => {
      if (tool.name !== "click") return tool;
      const props = { ...(tool.inputSchema["properties"] as Record<string, unknown>) };
      delete props["element_index"];
      delete props["snapshot_id"];
      return { ...tool, inputSchema: { ...tool.inputSchema, properties: props } };
    });

    let noDriverSnap = true;
    let postcheckPhase: "no_change" | "value_only" = "no_change";
    const connection = new FakeConnection({
      listTools: async () => ({ tools: tokenOnlyTools }),
      callTool: async (name, args) => {
        if (name === "get_window_state") {
          if (noDriverSnap) {
            return { structuredContent: { ok: true, pid: 10, window_id: 2, elements: [{ element_index: 1 }] } };
          }
          if (args["since"] !== undefined) {
            return postcheckPhase === "no_change"
              ? {
                  structuredContent: {
                    ok: true,
                    pid: 10,
                    window_id: 2,
                    since: args["since"],
                    since_status: "no_change",
                    snapshot_id: "s00000002",
                    elements: [{ element_index: 1, element_token: "s00000002:1" }]
                  }
                }
              : {
                  structuredContent: {
                    ok: true,
                    pid: 10,
                    window_id: 2,
                    since: args["since"],
                    diff: { added: 0, removed: 0, summary: '~ [1] AXCheckBox value=1' },
                    snapshot_id: "s00000003"
                  }
                };
          }
          return {
            structuredContent: {
              ok: true,
              pid: 10,
              window_id: 2,
              snapshot_id: "s00000001",
              elements: [{ element_index: 1, element_token: "s00000001:1" }]
            }
          };
        }
        return { structuredContent: { ok: true, effect: "unverifiable", next_call: { tool: "get_window_state" } } };
      }
    });

    const provider = new UndecoratedComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory
    });
    const fence = await provider.openSession("carry-forward");
    try {
      // Missing snapshot_id on element_index -> STALE_SNAPSHOT.
      await expect(provider.callTool(fence, "click", { pid: 10, window_id: 2, element_index: 1 }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT" } });

      // Snapshot without driverSnapshotId on token-only driver -> STALE_SNAPSHOT (NEVER COMPUTER_DRIVER_INCOMPATIBLE).
      const noDrv = await provider.callTool(fence, "get_window_state", {
        pid: 10,
        window_id: 2,
        include_screenshot: false
      });
      await expect(provider.callTool(fence, "click", {
        pid: 10,
        window_id: 2,
        element_index: 1,
        snapshot_id: noDrv.structuredContent?.["snapshot_id"]
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT" } });

      // Fresh snapshot with driverSnapshotId -> click triggers reusable no_change #postcheck -> carryForward!
      noDriverSnap = false;
      const fresh = await provider.callTool(fence, "get_window_state", {
        pid: 10,
        window_id: 2,
        include_screenshot: false
      });
      const snapId = fresh.structuredContent?.["snapshot_id"] as string;

      const clicked = await provider.callTool(fence, "click", {
        pid: 10,
        window_id: 2,
        element_index: 1,
        snapshot_id: snapId
      });
      expect(clicked.structuredContent?.["postcheck"]).toMatchObject({
        ok: true,
        reusable_snapshot: true,
        snapshot_id: snapId
      });
      expect((clicked.structuredContent?.["postcheck"] as { data: object }).data).not.toHaveProperty("elements");
      expect(clicked.structuredContent).not.toHaveProperty("next_call");
      expect(clicked.structuredContent?.["hint"]).toMatch(/postcheck.*snapshot_id/);

      // Follow-up non-text click on the carried snapshot_id succeeds and uses remapped token s00000002:1!
      postcheckPhase = "value_only";
      const secondClick = await provider.callTool(fence, "click", {
        pid: 10,
        window_id: 2,
        element_index: 1,
        snapshot_id: snapId
      });
      expect(secondClick).toMatchObject({
        isError: false,
        structuredContent: {
          postcheck: { ok: true, reusable_snapshot: true, snapshot_id: snapId }
        }
      });
      const dispatchedClick = connection.callRequests.filter((call) => call.name === "click").at(-1);
      expect(dispatchedClick?.arguments["element_token"]).toBe("s00000002:1");

      // Targeted text entry on the carried snapshot_id is rejected with STALE_SNAPSHOT!
      await expect(provider.callTool(fence, "type_text", {
        pid: 10,
        window_id: 2,
        element_index: 1,
        snapshot_id: snapId,
        text: "rejected"
      })).resolves.toMatchObject({
        isError: true,
        structuredContent: {
          errorCode: "STALE_SNAPSHOT",
          data: { reason: "carried_postcheck_snapshot_for_text" }
        }
      });
    } finally {
      await provider.closeAll();
    }
  });

  it("grounds whole-display desktop click and drag with DesktopCaptureTracker Retina scaling and single-use capture_id", async () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==",
      "base64"
    );
    let clock = 1_000;
    let captureSeq = 0;
    const connection = new FakeConnection({
      listTools: async () => ({ tools: modernDriverCatalog() }),
      callTool: async (name, args) => {
        if (name === "get_desktop_state") {
          const outPath = args["screenshot_out_file"];
          if (typeof outPath === "string") writeFileSync(outPath, png);
          captureSeq += 1;
          return {
            structuredContent: {
              ok: true,
              capture_id: `drv-desk-${captureSeq}`,
              width: 1440,
              height: 900,
              image_width: 2880,
              image_height: 1800,
              screenshot_frame_valid: true,
              screenshot_file_path: outPath
            }
          };
        }
        return { structuredContent: { ok: true, effect: "confirmed" } };
      }
    });

    const provider = new UndecoratedComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory,
      getSystemIdleTimeMs: async () => 5_000,
      now: () => clock
    });
    const fence = await provider.openSession("desktop-target");
    try {
      // Window click passing capture_id fails with INVALID_ARGS.
      await expect(provider.callTool(fence, "click", {
        pid: 1,
        window_id: 2,
        x: 10,
        y: 10,
        capture_id: "drv-desk-1"
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "INVALID_ARGS" } });

      // Background delivery_mode on desktop target fails with INVALID_ARGS.
      await expect(provider.callTool(fence, "click", {
        target: { kind: "desktop", display_id: "primary" },
        capture_id: "drv-desk-1",
        delivery_mode: "background",
        x: 100,
        y: 20
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "INVALID_ARGS" } });

      // Missing or unknown capture_id fails with STALE_DESKTOP_CAPTURE.
      await expect(provider.callTool(fence, "click", {
        target: { kind: "desktop", display_id: "primary" },
        delivery_mode: "foreground",
        x: 100,
        y: 20
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_DESKTOP_CAPTURE" } });
      await expect(provider.callTool(fence, "click", {
        target: { kind: "desktop", display_id: "primary" },
        capture_id: "unknown-cap",
        delivery_mode: "foreground",
        x: 100,
        y: 20
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_DESKTOP_CAPTURE" } });

      // Capture desktop state.
      const captured = await provider.callTool(fence, "get_desktop_state", {});
      expect(captured.observationImage).toEqual(png);
      expect(captured.structuredContent).not.toHaveProperty("screenshot_file_path");
      const cap1 = captured.structuredContent?.["capture_id"] as string;
      expect(cap1).toBe("drv-desk-1");

      // Out-of-range coordinates fail with COORDINATE_OUT_OF_CAPTURE without consuming the capture.
      await expect(provider.callTool(fence, "click", {
        target: { kind: "desktop", display_id: "primary" },
        capture_id: cap1,
        delivery_mode: "foreground",
        x: 2880,
        y: 100
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "COORDINATE_OUT_OF_CAPTURE" } });

      // Retina coordinates (2880x1800 -> 1440x900) scale before driver dispatch.
      await expect(provider.callTool(fence, "click", {
        target: { kind: "desktop", display_id: "primary" },
        capture_id: cap1,
        delivery_mode: "foreground",
        x: 1440,
        y: 900
      })).resolves.toMatchObject({ structuredContent: { ok: true } });
      expect(connection.callRequests.at(-1)).toMatchObject({
        name: "click",
        arguments: {
          target: { kind: "desktop", display_id: "primary" },
          capture_id: "drv-desk-1",
          delivery_mode: "foreground",
          x: 720,
          y: 450
        }
      });

      // Second click reusing consumed capture_id fails with STALE_DESKTOP_CAPTURE.
      await expect(provider.callTool(fence, "click", {
        target: { kind: "desktop", display_id: "primary" },
        capture_id: cap1,
        delivery_mode: "foreground",
        x: 100,
        y: 100
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_DESKTOP_CAPTURE" } });

      // Expired capture (> 5 min) fails with STALE_DESKTOP_CAPTURE.
      const secondCapture = await provider.callTool(fence, "get_desktop_state", {});
      const cap2 = secondCapture.structuredContent?.["capture_id"] as string;
      clock += 5 * 60 * 1_000 + 1;
      await expect(provider.callTool(fence, "drag", {
        target: { kind: "desktop", display_id: "primary" },
        capture_id: cap2,
        delivery_mode: "foreground",
        from_x: 20,
        from_y: 10,
        to_x: 200,
        to_y: 10
      })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_DESKTOP_CAPTURE" } });
    } finally {
      await provider.closeAll();
    }
  });

  it("limits zoom sources to 64 current windows and forgets frames on replacement and reconnect", () => {
    const zooms = new ComputerWindowZooms();
    const size = { screenshot_width: 100, screenshot_height: 100 };
    const native = { width: 200, height: 200 };
    const jpeg = { width: 100, height: 100, mimeType: "image/jpeg" as const };
    zooms.remember(2, 1, size);
    const first = zooms.begin(1, 2)!;
    const region = { x1: 0, y1: 0, x2: 100, y2: 100 };
    const crop = { ...native, left: 0, top: 0 };
    expect(zoomCrop(first, native, region)).toEqual(crop);
    expect(zoomCrop(first, native, { ...region, x1: 110, x2: 120 })).toBe("INVALID_ARGS");
    expect(zooms.finish(first, native, crop, jpeg)).toBe(true);
    const args = { pid: 2, window_id: 1, x: 60, y: 40, from_zoom: true };
    for (let id = 2; id <= 64; id++) zooms.remember(2, id, size);
    expect(zooms.resolve(args, false)).toEqual({ pid: 2, window_id: 1, x: 60, y: 40 });
    zooms.remember(2, 65, size);
    expect(zooms.resolve(args, false)).toBe("zoom_context_missing");
    expect(zooms.begin(1, 2)).toBeUndefined();
    zooms.remember(3, 1, size);
    expect(zooms.finish(first, native, crop, jpeg)).toBe(false);
    expect(zooms.begin(1, 2)).toBeUndefined();
    const fresh = zooms.begin(1, 3)!;
    expect(zooms.finish(fresh, native, crop, jpeg)).toBe(true);
    zooms.reset();
    expect(zooms.begin(1, 3)).toBeUndefined();
    expect(zooms.resolve({ ...args, pid: 3 }, false)).toBe("zoom_context_missing");
    zooms.remember(3, 1, { ...size, screenshot_frame_valid: false });
    expect(zooms.begin(1, 3)).toBeUndefined();
  });

  it("uses only declared driver primitives while preserving public input guards and safe replay", async () => {
    const omitted = ["hotkey", "right_click", "double_click", "move_cursor", "get_screen_size", "get_cursor_position", "get_accessibility_tree"];
    const tools = modernDriverCatalog().filter(tool => !omitted.includes(tool.name)).map(tool => {
      const props = { ...tool.inputSchema["properties"] as Record<string, unknown> };
      if (tool.name === "click") props["button"] = { enum: ["none", "left", "right"] };
      if (tool.name === "get_desktop_state") props["metadata_only"] = { enum: ["display", "pointer"] };
      return { ...tool, inputSchema: { ...tool.inputSchema, properties: props } };
    });
    const target = { pid: 7, window_id: 4 };
    const point = { ...target, x: 9, y: 12 };
    let systemPrompt = false;
    const connection = new FakeConnection({
      listTools: async () => ({ tools }),
      callTool: async (name, args) => {
        if (name === "list_apps") return { structuredContent: { apps: [
          { running: true, pid: 7, name: "Notes", command: "private" }, { running: false, pid: 11 }
        ] } };
        if (name === "list_windows") return { structuredContent: { windows: [
          { ...target, app_name: "Notes", title: "Work", secret: "private" },
          { pid: 12, window_id: 3, is_on_screen: false }
        ] } };
        if (name === "get_desktop_state") return { structuredContent: { ok: true, received: args["metadata_only"] } };
        if (systemPrompt) throw new Error("That window is a system security or consent prompt. Stop.");
        return { structuredContent: { ok: true, effect: "confirmed" } };
      }
    });
    const provider = new UndecoratedComputerToolProvider({
      platform: "linux", allowedPids: [], connectionFactory: connectionHarness([connection]).factory
    });
    const fence = await provider.openSession("primitives");
    const dir = mkdtempSync(join(tmpdir(), "joko-replay-buttons-"));
    try {
      const result = await provider.callTool(fence, "get_accessibility_tree", {});
      expect(result.structuredContent).toEqual({
        apps: [{ name: "Notes", pid: 7, bundle_id: null }], windows: [{ ...target, app_name: "Notes", title: "Work" }]
      });
      await expect(provider.callTool(fence, "right_click", { ...point, pid: 12 }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "PID_NOT_ALLOWED" } });
      await expect(provider.callTool(fence, "hotkey", { ...target, keys: ["cmd+ctrl", "q"] }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "HOTKEY_BLOCKED" } });
      for (const keys of [["ctrl", "shift"], ["ctrl", "a", "b"]]) {
        await expect(provider.callTool(fence, "hotkey", { ...target, keys }))
          .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "INVALID_ARGS" } });
      }
      expect(connection.callRequests.map(c => c.name)).toEqual(["list_windows", "list_apps"]);
      await provider.callTool(fence, "hotkey", { ...target, keys: ["ctrl+shift", "a"] });
      await provider.callTool(fence, "double_click", point);
      await provider.callTool(fence, "right_click", point);
      await provider.callTool(fence, "move_cursor", { x: 10, y: 11, session: "untrusted" });
      expect(connection.callRequests.slice(2)).toMatchObject([
        { name: "press_key", arguments: { ...target, modifiers: ["ctrl", "shift"], key: "a" } },
        { name: "click", arguments: { ...point, count: 2 } },
        { name: "click", arguments: { ...point, button: "right" } },
        { name: "click", arguments: { x: 10, y: 11, button: "none" } }
      ]);
      expect(connection.callRequests.at(-1)?.arguments["session"]).not.toBe("untrusted");
      for (const [tool, received] of [["get_screen_size", "display"], ["get_cursor_position", "pointer"]] as const) {
        await expect(provider.callTool(fence, tool, {})).resolves.toMatchObject({ structuredContent: { received } });
        expect(connection.callRequests.at(-1)).toMatchObject({ name: "get_desktop_state", arguments: { metadata_only: received } });
        expect(connection.callRequests.at(-1)?.arguments).not.toHaveProperty("screenshot_out_file");
      }
      writeTrajectoryAction(dir, "turn-01", { tool: "click", arguments: { ...point, button: "left" } });
      writeTrajectoryAction(dir, "turn-02", { tool: "click", arguments: { ...point, button: "right" } });
      writeTrajectoryAction(dir, "turn-03", { tool: "click", arguments: { x: 1, y: 3, button: "none" } });
      await expect(provider.callTool(fence, "replay_trajectory", { dir, delay_ms: 0 }))
        .resolves.toMatchObject({ structuredContent: { data: { succeeded: 3 } } });
      expect(connection.callRequests.slice(-3).map(c => c.arguments["button"])).toEqual([undefined, "right", "none"]);
      const before = connection.callRequests.length;
      writeTrajectoryAction(dir, "turn-04", { tool: "click", arguments: { ...point, button: "none" } });
      await expect(provider.callTool(fence, "replay_trajectory", { dir, delay_ms: 0 }))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "TRAJECTORY_VALIDATION_FAILED" } });
      expect(connection.callRequests).toHaveLength(before);
      systemPrompt = true;
      await expect(provider.callTool(fence, "right_click", point))
        .resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "SYSTEM_DIALOG_REQUIRES_PERSON" } });
      expect(connection.callRequests).toHaveLength(before + 1);
    } finally { await provider.closeAll(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("locates a single app and resolves named steps against new, uncompacted window reads", async () => {
    let reads = 0;
    const tools = modernDriverCatalog().map(tool => tool.name === "click" ? {
      ...tool, inputSchema: { ...tool.inputSchema, properties: {
        ...tool.inputSchema["properties"] as Record<string, unknown>, post_action_wait: { type: "string", enum: ["none"] }
      } }
    } : tool);
    const connection = new FakeConnection({
      listTools: async () => ({ tools }),
      callTool: async name => {
        if (name === "list_windows") return { structuredContent: { ok: true, windows: [
          { pid: 7, window_id: 3, process_name: "Notes", title: "Scratch" },
          { pid: 8, window_id: 4, process: { name: "Notes" }, title: "Draft 2" },
          { pid: 9, window_id: 5, app_name: "Notes Pro", title: "Draft 2" }
        ] } };
        if (name === "get_window_state") {
          reads += 1;
          const snapshot_id = "s0000000" + reads;
          return { structuredContent: {
            ok: true, snapshot_id, tree_markdown: "# controls", elements: reads === 1 ? [] : reads === 2 ? [
              { role: "AXButton", label: "Edit", element_token: snapshot_id + ":0", element_index: 0 },
              { role: "AXButton", title: "Edit", element_token: snapshot_id + ":1", element_index: 1 }
            ] : [{ role: "AXTextField", name: "Subject", element_index: 3 }]
          } };
        }
        return { structuredContent: { ok: true, effect: "confirmed" } };
      }
    });
    const runtime = new ComputerRuntime({ platform: "linux" });
    vi.spyOn(runtime, "enrichWindows").mockImplementation(async value => value);
    const provider = new UndecoratedComputerToolProvider({
      runtime, allowedPids: [], connectionFactory: connectionHarness([connection]).factory
    });
    const fence = await provider.openSession("batch-locators");
    try {
      const steps = [
        { tool: "click", role: "AXButton", name: "Edit", nth: 1 },
        { set_value: { name: "Subject", value: "Hello" } },
        ...Array.from({ length: 14 }, () => ({ tool: "press_key", args: { key: "Tab" } }))
      ];
      await expect(provider.callTool(fence, "run_steps", { app: " notes ", window: "rAfT", steps }))
        .resolves.toMatchObject({ structuredContent: { ok: true, completed_steps: 16, pid: 8, window_id: 4 } });
      expect(connection.callRequests.slice(0, 6).map(call => call.name)).toEqual([
        "list_windows", "get_window_state", "get_window_state", "click", "get_window_state", "set_value"
      ]);
      expect(connection.callRequests[3]?.arguments).toMatchObject({
        pid: 8, window_id: 4, element_token: "s00000002:1", post_action_wait: "none"
      });
      expect(connection.callRequests[5]?.arguments).toMatchObject({ pid: 8, window_id: 4, value: "Hello" });
      const args = connection.callRequests[5]?.arguments;
      expect(args?.["element_index"] === 3 || args?.["element_token"] === "s00000003:3").toBe(true);
      for (const call of connection.callRequests.slice(1)) {
        expect(call.arguments).not.toHaveProperty("role");
        expect(call.arguments).not.toHaveProperty("nth");
      }
    } finally { await provider.closeAll(); }
  });

  it("refuses ambiguous windows, unsafe locator combinations and stale named actions before sending input", async () => {
    const target = { pid: 7, window_id: 8 };
    const connection = new FakeConnection({ callTool: async name => name === "list_windows"
      ? { structuredContent: { ok: true, windows: [
        { ...target, app_name: "Editor", title: "One" }, { pid: 7, window_id: 9, app_name: "Editor", title: "Two" }
      ] } }
      : { structuredContent: { ok: true, elements: [
        { element_index: 1, role: "Edit", label: "Field", value: "private" },
        { element_index: 2, role: "Edit", name: "Field", is_password: true }
      ] } } });
    const runtime = new ComputerRuntime({ platform: "linux" });
    vi.spyOn(runtime, "enrichWindows").mockImplementation(async value => value);
    const provider = new UndecoratedComputerToolProvider({
      runtime, connectionFactory: connectionHarness([connection]).factory
    });
    const fence = await provider.openSession("ambiguous");
    const run = (steps: object[], scope: object = target) => provider.callTool(fence, "run_steps", { ...scope, steps });
    try {
      for (const step of [
        { tool: "click", args: {}, name: "Field" }, { tool: "click", click: {} }, { click: {}, scroll: {} },
        { replay_trajectory: { dir: "." } }, { run_steps: {} }
      ]) expect(() => run([step])).toThrow(expect.objectContaining({ code: "invalid_arguments" }));
      const enter = { press_key: { key: "return" } };
      for (const scope of [{}, { ...target, app: "Editor" }, { ...target, window: "One" }, { app: "   " }]) {
        await expect(run([enter], scope)).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "INVALID_ARGS" } });
      }
      for (const step of [
        { click: { nth: 1 } }, { click: { role: "Edit", x: 1, y: 1 } }, { click: { name: "Field", snapshot_id: "stale" } },
        { tool: "scroll", direction: "up", name: "Field", element_index: 1 }, { hotkey: { role: "Edit", keys: ["ctrl", "v"] } },
        { tool: "set_value", value: "private", name: "Field", nth: -1 }, { double_click: {} }, { right_click: { x: 1 } }
      ]) await expect(run([enter, step])).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "INVALID_ARGS" } });
      expect(connection.callRequests).toHaveLength(0);
      for (const app of ["Editor", "edit"]) {
        const result = await run([enter], { app });
        expect(result).toMatchObject({ isError: true, structuredContent: { errorCode: "INVALID_ARGS", data: {
          candidates: app === "Editor" ? [expect.objectContaining({ title: "One" }), expect.objectContaining({ title: "Two" })] : []
        } } });
      }
      for (const locator of [{ name: "Field" }, { role: "Edit", nth: 2 }]) {
        const result = await run([{ click: locator }, enter]);
        expect(result).toMatchObject({ isError: true, structuredContent: {
          errorCode: "INVALID_ARGS", failed_step: 0, data: { candidates: [{ element_index: 1 }, { element_index: 2 }] }
        } });
        expect(JSON.stringify(result)).not.toContain("private");
      }
      await expect(run([{ set_value: { role: "Edit", nth: 1, value: "private" } }, enter])).resolves.toMatchObject({
        isError: true, structuredContent: { errorCode: "SECURE_FIELD", completed_steps: 0 }
      });
      expect(connection.callRequests.every(call => ["list_windows", "get_window_state"].includes(call.name))).toBe(true);
    } finally { await provider.closeAll(); }
  });

  it("stops a pending element lookup on timeout, a mismatched window or cancellation", async () => {
    const abort = new AbortController();
    let mode = "timeout";
    const now = vi.spyOn(Date, "now");
    const connection = new FakeConnection({ callTool: async name => {
      if (name === "list_windows") return { structuredContent: { ok: true, windows: [] } };
      if (mode === "timeout") now.mockReturnValue(Date.now() + 3001);
      if (mode === "cancel") abort.abort();
      return { structuredContent: {
        ok: true, window_id: mode === "wrong" ? 9 : 8,
        elements: mode === "timeout" ? [] : [{ element_index: 1, title: "Send", value: "private" }]
      } };
    } });
    const provider = new UndecoratedComputerToolProvider({
      platform: "linux", connectionFactory: connectionHarness([connection]).factory
    });
    const fence = await provider.openSession("lookup-guard");
    const run = () => provider.callTool(fence, "run_steps", {
      pid: 7, window_id: 8, steps: [{ click: { name: "Send" } }, { press_key: { key: "return" } }]
    }, abort.signal);
    try {
      await expect(run()).resolves.toMatchObject({
        isError: true, structuredContent: { errorCode: "ELEMENT_NOT_FOUND", completed_steps: 0 }
      });
      mode = "wrong";
      const wrong = await run();
      expect(wrong).toMatchObject({ isError: true, structuredContent: { errorCode: "OBSERVATION_UNAVAILABLE", failed_step: 0 } });
      expect(JSON.stringify(wrong)).not.toContain("private");
      mode = "cancel";
      await expect(run()).rejects.toMatchObject({ name: "AbortError" });
      expect(connection.callRequests.every(call => ["list_windows", "get_window_state"].includes(call.name))).toBe(true);
    } finally { now.mockRestore(); await provider.closeAll(); }
  });

  it.each(["linux", "win32", "darwin"] as const)("validates run_steps upfront, guards post-window-step targeted text, tracks unverified_steps, stops on hard failures, and blocks run_steps in replay_trajectory on %s", async platform => {
    let clickEffect: "confirmed" | "unverifiable" | "refused" = "unverifiable";
    let throwAxOnStep = false;
    let partialRemaining = false;

    const connection = new FakeConnection({
      listTools: async () => ({ tools: modernDriverCatalog() }),
      callTool: async (name) => {
        if (name === "get_window_state") {
          return {
            structuredContent: {
              ok: true,
              pid: 20,
              window_id: 4,
              snapshot_id: "s00000010",
              elements: [
                { element_index: 1, element_token: "s00000010:1", role: "AXTextField", focused: partialRemaining },
                { element_index: 2, element_token: "s00000010:2", role: "AXTextField" },
                { element_index: 3, element_token: "s00000010:3", role: "AXSecureTextField" },
                { element_index: 4, element_token: "s00000010:4", role: "AXButton" }
              ]
            }
          };
        }
        if (throwAxOnStep && name === "click") {
          throw new Error("AXError -25205: messaging timeout");
        }
        if (name === "type_text" && partialRemaining) {
          return { structuredContent: { ok: true, inserted: 2 } };
        }
        if (name === "click") {
          return {
            structuredContent: {
              ok: clickEffect !== "refused",
              effect: clickEffect,
              hint: "Per-step driver hint should be stripped on unverified steps"
            }
          };
        }
        return { structuredContent: { ok: true, effect: "confirmed" } };
      }
    });

    const provider = new UndecoratedComputerToolProvider({
      platform, connectionFactory: connectionHarness([connection]).factory
    });
    const fence = await provider.openSession("run-steps-suite");
    try {
      // Schema rejections: 0 steps, 17 steps, nested run_steps / replay_trajectory.
      expect(() => provider.callTool(fence, "run_steps", { pid: 20, window_id: 4, steps: [] }))
        .toThrow(expect.objectContaining({ code: "invalid_arguments" }));
      expect(() => provider.callTool(fence, "run_steps", {
        pid: 20,
        window_id: 4,
        steps: Array.from({ length: 17 }, () => ({ tool: "press_key", args: { key: "Tab" } }))
      })).toThrow(expect.objectContaining({ code: "invalid_arguments" }));
      expect(() => provider.callTool(fence, "run_steps", {
        pid: 20,
        window_id: 4,
        steps: [{ tool: "run_steps", args: {} }]
      })).toThrow(expect.objectContaining({ code: "invalid_arguments" }));
      expect(() => provider.callTool(fence, "run_steps", {
        pid: 20,
        window_id: 4,
        steps: [{ tool: "replay_trajectory", args: { dir: "." } }]
      })).toThrow(expect.objectContaining({ code: "invalid_arguments" }));

      // Upfront validation before step 0 executes (0 driver calls!).
      for (const badStep of [
        { tool: "click", args: { target: { kind: "desktop", display_id: "primary" }, x: 1, y: 1 } },
        { tool: "click", args: { x: 1, y: 1, observe: {} } },
        { tool: "click", args: { x: 1, y: 1, postcondition: [{ window: { exists: true } }] } },
        { tool: "click", args: { pid: 99, x: 1, y: 1 } },
        { tool: "click", args: { window_id: 99, x: 1, y: 1 } }
      ]) {
        await expect(provider.callTool(fence, "run_steps", {
          pid: 20,
          window_id: 4,
          steps: [{ tool: "press_key", args: { key: "Tab" } }, badStep]
        })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "INVALID_ARGS" } });
      }

      // Blocked hotkey at step 5 is rejected upfront before step 0 executes!
      await expect(provider.callTool(fence, "run_steps", {
        pid: 20,
        window_id: 4,
        steps: [
          { tool: "press_key", args: { key: "Tab" } },
          { tool: "press_key", args: { key: "Tab" } },
          { tool: "press_key", args: { key: "Tab" } },
          { tool: "press_key", args: { key: "Tab" } },
          { tool: "press_key", args: { key: "Tab" } },
          { tool: "hotkey", args: { keys: ["cmd", "ctrl", "q"] } }
        ]
      })).resolves.toMatchObject({
        isError: true,
        structuredContent: { errorCode: "HOTKEY_BLOCKED", data: { step: 5 } }
      });
      expect(connection.callRequests).toHaveLength(0);

      // Observe window to get fresh tokens.
      const state = await provider.callTool(fence, "get_window_state", {
        pid: 20,
        window_id: 4,
        include_screenshot: false
      });
      const snapId = state.structuredContent?.["snapshot_id"] as string;
      const elements = state.structuredContent?.["elements"] as readonly { element_token: string }[];

      // Consecutive text steps [set_value(nonSecure1), set_value(nonSecure2)] succeed!
      const twoTextSteps = await provider.callTool(fence, "run_steps", {
        pid: 20,
        window_id: 4,
        steps: [
          { tool: "set_value", args: { element_token: elements[0]!.element_token, value: "Alice" } },
          { tool: "set_value", args: { element_token: elements[1]!.element_token, value: "alice@example.com" } }
        ]
      });
      expect(twoTextSteps).toMatchObject({
        isError: false,
        structuredContent: {
          ok: true,
          completed_steps: 2,
          outcome: { status: "confirmed", next_step: "done" }
        }
      });

      // Navigation keys (Tab, ArrowDown) on password field succeed, while printable " " is blocked with SECURE_FIELD.
      const navOnPassword = await provider.callTool(fence, "run_steps", {
        pid: 20,
        window_id: 4,
        steps: [
          { tool: "press_key", args: { element_token: elements[2]!.element_token, key: "ArrowDown" } },
          { tool: "press_key", args: { element_token: elements[2]!.element_token, key: "Tab" } }
        ]
      });
      expect(navOnPassword).toMatchObject({ isError: false, structuredContent: { completed_steps: 2 } });

      const spaceOnPassword = await provider.callTool(fence, "run_steps", {
        pid: 20,
        window_id: 4,
        steps: [
          { tool: "press_key", args: { element_token: elements[2]!.element_token, key: " " } }
        ]
      });
      expect(spaceOnPassword).toMatchObject({
        isError: true,
        structuredContent: { errorCode: "SECURE_FIELD", failed_step: 0 }
      });

      // [click(btn), type_text({ element_index: 2, text: "secret" })] stops at step 1 with STALE_SNAPSHOT!
      clickEffect = "confirmed";
      const clickThenTargetedText = await provider.callTool(fence, "run_steps", {
        pid: 20,
        window_id: 4,
        steps: [
          { tool: "click", args: { element_token: elements[3]!.element_token } },
          { tool: "type_text", args: { element_index: 2, snapshot_id: snapId, text: "secret" } }
        ]
      });
      expect(clickThenTargetedText).toMatchObject({
        isError: true,
        structuredContent: {
          errorCode: "STALE_SNAPSHOT",
          completed_steps: 1,
          failed_step: 1
        }
      });

      // [press_key({ key: "Tab" }), type_text({ element_index: 2, text: "secret" })] also stops at step 1 with STALE_SNAPSHOT!
      const tabThenTargetedText = await provider.callTool(fence, "run_steps", {
        pid: 20,
        window_id: 4,
        steps: [
          { tool: "press_key", args: { key: "Tab" } },
          { tool: "type_text", args: { element_index: 2, snapshot_id: snapId, text: "secret" } }
        ]
      });
      expect(tabThenTargetedText).toMatchObject({
        isError: true,
        structuredContent: {
          errorCode: "STALE_SNAPSHOT",
          completed_steps: 1,
          failed_step: 1
        }
      });

      // Unverified step records index in unverified_steps, continues batch, and runs single final observe.
      clickEffect = "unverifiable";
      const callsBeforeUnverified = connection.callRequests.length;
      const unverifiedBatch = await provider.callTool(fence, "run_steps", {
        pid: 20,
        window_id: 4,
        steps: [
          { tool: "click", args: { x: 10, y: 10 } },
          { tool: "press_key", args: { key: "Return" } }
        ],
        observe: {}
      });
      expect(unverifiedBatch).toMatchObject({
        isError: false,
        structuredContent: {
          ok: true,
          completed_steps: 2,
          unverified_steps: [0],
          outcome: { status: "unknown", next_step: "verify_state" },
          observation: { ok: true, snapshot_id: expect.any(String) }
        }
      });
      const step0Data = ((unverifiedBatch.structuredContent?.["steps"] as Record<string, unknown>[])[0]!)[
        "data"
      ] as Record<string, unknown>;
      expect(step0Data).not.toHaveProperty("hint");
      expect(connection.callRequests.slice(callsBeforeUnverified).map((c) => c.name)).toEqual([
        "click",
        "press_key",
        "get_window_state"
      ]);

      // Hard failures stop immediately without executing later steps:
      // 1) effect: "refused"
      clickEffect = "refused";
      const callsBeforeRefused = connection.callRequests.length;
      const refusedBatch = await provider.callTool(fence, "run_steps", {
        pid: 20,
        window_id: 4,
        steps: [
          { tool: "click", args: { x: 10, y: 10 } },
          { tool: "press_key", args: { key: "Return" } }
        ]
      });
      expect(refusedBatch).toMatchObject({
        isError: true,
        structuredContent: { completed_steps: 0, failed_step: 0 }
      });
      expect(connection.callRequests.slice(callsBeforeRefused).map((c) => c.name)).toEqual(["click"]);

      // 2) partial type_text (remaining_chars: 3)
      clickEffect = "confirmed";
      if (platform === "linux") {
        const beforeUnknown = connection.callRequests.length;
        await expect(provider.callTool(fence, "run_steps", {
          pid: 20, window_id: 4, steps: [{ tool: "type_text", args: { text: "abcde" } }]
        })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "SECURE_FIELD", failed_step: 0 } });
        expect(connection.callRequests.slice(beforeUnknown).some(call => call.name === "type_text")).toBe(false);
      }
      // Observe a focused ordinary field before measuring partial delivery.
      partialRemaining = true;
      await provider.callTool(fence, "get_window_state", { pid: 20, window_id: 4, include_screenshot: false });
      const callsBeforePartial = connection.callRequests.length;
      const partialBatch = await provider.callTool(fence, "run_steps", {
        pid: 20,
        window_id: 4,
        steps: [
          { tool: "type_text", args: { text: "abcde" } },
          { tool: "press_key", args: { key: "Return" } }
        ]
      });
      expect(partialBatch).toMatchObject({
        isError: true,
        structuredContent: {
          errorCode: "type_text_incomplete",
          completed_steps: 0,
          failed_step: 0
        }
      });
      expect(connection.callRequests.slice(callsBeforePartial).filter((c) => c.name === "press_key")).toHaveLength(0);
      expect(connection.callRequests.slice(callsBeforePartial).filter((c) => c.name === "type_text")).toHaveLength(1);
      partialRemaining = false;

      // 3) thrown AXError -25205 -> ACTION_OUTCOME_UNKNOWN
      throwAxOnStep = true;
      const callsBeforeAx = connection.callRequests.length;
      const axBatch = await provider.callTool(fence, "run_steps", {
        pid: 20,
        window_id: 4,
        steps: [
          { tool: "click", args: { x: 10, y: 10 } },
          { tool: "press_key", args: { key: "Return" } }
        ]
      });
      expect(axBatch).toMatchObject({
        isError: true,
        structuredContent: {
          errorCode: "ACTION_OUTCOME_UNKNOWN",
          completed_steps: 0,
          failed_step: 0
        }
      });
      expect(connection.callRequests.slice(callsBeforeAx).filter((c) => c.name === "press_key")).toHaveLength(0);

      // replay_trajectory rejects a trajectory containing a run_steps turn with INVALID_ARGS (run_steps_not_replayable).
      const replayRoot = mkdtempSync(join(tmpdir(), "joko-computer-replay-runsteps-"));
      try {
        writeTrajectoryAction(replayRoot, "turn-001", {
          tool: "run_steps",
          arguments: { pid: 20, window_id: 4, steps: [{ tool: "press_key", args: { key: "Tab" } }] }
        });
        const callsBeforeReplay = connection.callRequests.length;
        const rejectedReplay = await provider.callTool(fence, "replay_trajectory", { dir: replayRoot });
        expect(rejectedReplay).toMatchObject({
          isError: true,
          structuredContent: {
            errorCode: "INVALID_ARGS",
            data: { reason: "run_steps_not_replayable" }
          }
        });
        expect(connection.callRequests).toHaveLength(callsBeforeReplay);
      } finally {
        rmSync(replayRoot, { recursive: true, force: true });
      }
    } finally {
      await provider.closeAll();
    }
  });

  it("cleans in-flight managed screenshots on closeSession and sweeps 24h+ stale observation dirs without touching fresh dirs, symlinks, or explicit paths", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "joko-screenshot-sweep-test-"));
    const explicitDir = mkdtempSync(join(tmpdir(), "joko-explicit-screenshot-"));
    const explicitFile = join(explicitDir, "caller.png");
    writeFileSync(explicitFile, "caller-owned");

    const now = Date.now();
    const staleDir = mkdtempSync(join(tempRoot, TEMP_SCREENSHOT_DIR_PREFIX));
    writeFileSync(join(staleDir, "window.png"), "stale-bytes");
    const staleDate = new Date(now - STALE_WINDOW_SCREENSHOT_MAX_AGE_MS - 60_000);
    utimesSync(staleDir, staleDate, staleDate);

    const freshDir = mkdtempSync(join(tempRoot, TEMP_SCREENSHOT_DIR_PREFIX));
    writeFileSync(join(freshDir, "window.png"), "fresh-bytes");

    const symlinkTarget = mkdtempSync(join(tmpdir(), "joko-symlink-target-"));
    writeFileSync(join(symlinkTarget, "window.png"), "target-bytes");
    utimesSync(symlinkTarget, staleDate, staleDate);
    const symlinkPath = join(tempRoot, `${TEMP_SCREENSHOT_DIR_PREFIX}symlink`);
    symlinkSync(symlinkTarget, symlinkPath, process.platform === "win32" ? "junction" : "dir");

    let inFlightScreenshotPath: string | undefined;
    let releaseCall!: () => void;
    const heldCall = new Promise<void>((resolve) => {
      releaseCall = resolve;
    });

    const connection = new FakeConnection({
      callTool: async (name, args) => {
        if (name === "get_window_state" && typeof args["screenshot_out_file"] === "string") {
          inFlightScreenshotPath = args["screenshot_out_file"];
          if (inFlightScreenshotPath !== explicitFile) {
            writeFileSync(inFlightScreenshotPath, "in-flight");
            await heldCall;
          }
        }
        return { structuredContent: { ok: true, pid: 1, window_id: 2, screenshot_frame_valid: true } };
      }
    });

    const provider = new UndecoratedComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory,
      tempDirectory: tempRoot,
      now: () => now
    });

    try {
      const fence = await provider.openSession("inflight-screenshot");

      // Explicit screenshot_out_file is passed untouched.
      await provider.callTool(fence, "get_window_state", {
        pid: 1,
        window_id: 2,
        include_screenshot: true,
        screenshot_out_file: explicitFile
      });
      expect(existsSync(explicitFile)).toBe(true);

      // Start managed screenshot call -> triggers one-time stale sweep AND tracks in-flight temp dir.
      const pending = provider.callTool(fence, "get_window_state", {
        pid: 1,
        window_id: 2,
        include_screenshot: true
      });
      await waitUntil(() => inFlightScreenshotPath !== undefined && inFlightScreenshotPath !== explicitFile);
      const activeDir = dirname(inFlightScreenshotPath!);

      // Stale dir was swept; fresh dir, symlink target, and explicit file remain untouched!
      expect(existsSync(staleDir)).toBe(false);
      expect(existsSync(freshDir)).toBe(true);
      expect(existsSync(join(symlinkTarget, "window.png"))).toBe(true);
      expect(existsSync(explicitFile)).toBe(true);

      // Closing session while screenshot call is in flight cleans up activeDir!
      const closing = provider.closeSession(fence);
      releaseCall();
      await pending.catch(() => undefined);
      await closing;
      expect(existsSync(activeDir)).toBe(false);
    } finally {
      releaseCall();
      await provider.closeAll();
      rmSync(tempRoot, { recursive: true, force: true });
      rmSync(explicitDir, { recursive: true, force: true });
      rmSync(symlinkTarget, { recursive: true, force: true });
    }
  });

  describe("application name recovery", () => {
    const missing = { isError: true, structuredContent: { code: "APP_NOT_INSTALLED", message: "no match" } };
    const installed = { name: " Simulator ", bundle_id: "com.example.simulator", pid: 89 };
    const setUp = async (callTool: NonNullable<FakeConnectionOptions["callTool"]>, isScreenLocked = () => false) => {
      const tools = modernDriverCatalog().map(tool => tool.name === "launch_app" ? {
        ...tool, inputSchema: { ...tool.inputSchema, properties: {
          ...tool.inputSchema["properties"] as Record<string, unknown>, electron_debugging_port: { type: "integer" }
        } }
      } : tool);
      const connection = new FakeConnection({ listTools: async () => ({ tools }), callTool });
      const runtime = new ComputerRuntime({ platform: "darwin", runner: { run: async () => ({
        stdout: [
          "8 1 /Applications/Simulator.app/Contents/MacOS/Simulator --token secret",
          "10 1 /Applications/Browser.app/Contents/MacOS/Browser"
        ].join("\n"),
        stderr: "", stdoutTruncated: false, stderrTruncated: false, exitCode: 0, signal: null
      }) } });
      const provider = new UndecoratedComputerToolProvider({
        runtime, allowedPids: [], isScreenLocked, connectionFactory: connectionHarness([connection]).factory
      });
      const fence = await provider.openSession("app-name");
      return { provider, fence, calls: connection.callRequests };
    };

    it.each(["success", "refused", "unknown"])("retries one exact bundle with all launch options, then stops on %s", async outcome => {
      const { provider, fence, calls } = await setUp(async (name, args) => {
        if (name === "list_apps") return { structuredContent: { apps: [
          { name: "Simulator Preview", bundle_id: "preview" }, { ...installed, command: "secret" }
        ] } };
        if (!args["bundle_id"]) throw Object.assign(new Error("not registered"), { code: "APP_NOT_INSTALLED" });
        if (outcome === "unknown") throw Object.assign(new Error("timed out"), { outcomeUnknown: true });
        return outcome === "refused" ? missing : { structuredContent: { pid: 9, launched: true } };
      });
      try {
        const input = {
          name: "simulator", urls: ["https://example.test"], creates_new_application_instance: true,
          additional_arguments: ["--safe"], webkit_inspector_port: 8888
        };
        const result = await provider.callTool(fence, "launch_app", input);
        expect(calls.map(call => call.name)).toEqual([
          "launch_app", "list_apps", "launch_app", ...(outcome === "unknown" ? ["end_session"] : [])
        ]);
        expect(calls[2]?.arguments).toMatchObject({ ...input, bundle_id: installed.bundle_id });
        expect(result.structuredContent).toMatchObject({
          ...(outcome === "success" ? { pid: 9, launched: true } :
            { errorCode: outcome === "unknown" ? "ACTION_OUTCOME_UNKNOWN" : "APP_NOT_INSTALLED" }),
          recovery: {
            resolved_bundle_id: installed.bundle_id, discovery: { tool: "list_apps", ok: true },
            ...(outcome === "success" ? {} : { retry_exhausted: true })
          }
        });
        expect(result.isError === true).toBe(outcome !== "success");
        expect(JSON.stringify(result)).not.toContain("secret");
      } finally { await provider.closeAll(); }
    });

    it.each([1, 2])("locates only a single running process across windows, with %i matching PIDs", async count => {
      const { provider, fence, calls } = await setUp(async name => {
        if (name === "launch_app") throw new Error("No installed macOS app found with name Simulator");
        if (name === "list_apps") return { structuredContent: { apps: [installed, installed] } };
        if (name === "list_windows") return { structuredContent: { windows: [
          { pid: 8, window_id: 1, title: "Phone", process: { name: "obsolete", command: "secret" },
            identity: { kind: "ios-simulator", hints: ["secret"], workspace_root: "secret" } },
          { pid: count === 1 ? 8 : 9, window_id: 2, app_name: " SIMULATOR " },
          { pid: 10, window_id: 3, title: "Simulator", app_name: "Simulator", process: { name: "Simulator" } },
          { pid: 11, window_id: 4, title: "Simulator", process: { name: "Simulator" } }, { pid: 0, app_name: "Simulator" }
        ] } };
        return { structuredContent: { ok: true } };
      });
      try {
        const result = await provider.callTool(fence, "launch_app", { name: "Simulator", urls: [], additional_arguments: [] });
        expect(calls.map(call => call.name)).toEqual(["launch_app", "list_apps", "list_windows"]);
        expect(calls[2]?.arguments["session"]).toBeTruthy();
        expect(JSON.stringify(result)).not.toContain("secret");
        expect(JSON.stringify(result)).not.toContain("Browser");
        if (count === 1) {
          expect(result.structuredContent).toMatchObject({ ok: true, pid: 8, located: true, launched: false,
            recovery: { original_error: { code: "APP_NOT_INSTALLED" } },
            windows: [{ pid: 8, window_id: 1, identity: { kind: "ios-simulator", hints: [expect.stringContaining("xcrun simctl")] } },
              { pid: 8, window_id: 2 }], source: "running_windows" });
        } else {
          expect(result).toMatchObject({ isError: true, structuredContent: { errorCode: "APP_NOT_INSTALLED",
            recovery: { next_step: "choose_application", target_selected: false } } });
        }
        for (const pid of [89, 10, 11, 8]) {
          const action = await provider.callTool(fence, "bring_to_front", { pid, window_id: 1 });
          expect(action.structuredContent?.["errorCode"]).toBe(pid === 8 && count === 1 ? undefined : "PID_NOT_ALLOWED");
        }
        expect(calls.length).toBe(count === 1 ? 4 : 3);
      } finally { await provider.closeAll(); }
    });

    it("never substitutes a running window for an explicit launch or a named bundle", async () => {
      const { provider, fence, calls } = await setUp(async name => name === "launch_app" ? missing : {
        structuredContent: { apps: [installed, { name: "Simulator" }] }
      });
      try {
        for (const option of [{ creates_new_application_instance: true }, { urls: ["url"] },
          { additional_arguments: ["--new"] }, { webkit_inspector_port: 9022 }, { electron_debugging_port: 9023 },
          { bundle_id: "explicit" }]) {
          const start = calls.length;
          const result = await provider.callTool(fence, "launch_app", { name: "Simulator", ...option });
          expect(result).toMatchObject({ isError: true, structuredContent: { errorCode: "APP_NOT_INSTALLED" } });
          expect(calls.slice(start).map(call => call.name)).toEqual("bundle_id" in option ? ["launch_app"] : ["launch_app", "list_apps"]);
        }
      } finally { await provider.closeAll(); }
    });

    it.each([true, false])("stops recovery when the screen locks during app discovery (bundle found: %s)", async found => {
      let locked = false;
      const { provider, fence, calls } = await setUp(async name => {
        if (name !== "list_apps") return missing;
        locked = true;
        return { structuredContent: { apps: found ? [installed] : [] } };
      }, () => locked);
      try {
        expect(await provider.callTool(fence, "launch_app", { name: "Simulator" })).toMatchObject({ isError: true });
        expect(calls.map(call => call.name)).toEqual(["launch_app", "list_apps"]);
      } finally { await provider.closeAll(); }
    });

    it("does not grant control when another matching PID falls beyond the public summary", async () => {
      const { provider, fence, calls } = await setUp(async name => {
        if (name === "list_apps") return { structuredContent: { apps: [{ name: "Simulator" }] } };
        if (name === "list_windows") return { structuredContent: { windows:
          Array.from({ length: 65 }, (_, i) => ({ pid: i === 64 ? 8 : 9, app_name: "Simulator", window_id: i + 1 })) } };
        return missing;
      });
      try {
        expect(await provider.callTool(fence, "launch_app", { name: "Simulator" })).toMatchObject({
          isError: true, structuredContent: { recovery: { target_selected: false } }
        });
        expect(await provider.callTool(fence, "bring_to_front", { pid: 9, window_id: 1 })).toMatchObject({
          isError: true, structuredContent: { errorCode: "PID_NOT_ALLOWED" }
        });
        expect(calls.map(call => call.name)).toEqual(["launch_app", "list_apps", "list_windows"]);
      } finally { await provider.closeAll(); }
    });

    it("aborts a pending discovery without retrying when the catalog ignores cancellation", async () => {
      const abort = new AbortController();
      let notifyStarted!: () => void;
      const started = new Promise<void>(resolve => { notifyStarted = resolve; });
      const { provider, fence, calls } = await setUp(async name => {
        if (name !== "list_apps") return missing;
        notifyStarted();
        return new Promise<never>(() => {});
      });
      try {
        const result = provider.callTool(fence, "launch_app", { name: "Simulator" }, abort.signal);
        await started;
        abort.abort();
        await expect(result).rejects.toMatchObject({ name: "AbortError" });
        expect(calls.map(call => call.name)).toEqual(["launch_app", "list_apps"]);
        expect(calls[1]?.signal?.aborted).toBe(true);
      } finally { await provider.closeAll(); }
    });

    it("honors unknown delivery even when a thrown error includes an application refusal", async () => {
      const { provider, fence, calls } = await setUp(async () => {
        throw Object.assign(new Error("No installed macOS app found for name Simulator"),
          { code: "APP_NOT_INSTALLED", outcomeUnknown: true });
      });
      try {
        expect(await provider.callTool(fence, "launch_app", { name: "Simulator" })).toMatchObject({
          isError: true, structuredContent: { errorCode: "ACTION_OUTCOME_UNKNOWN" }
        });
        expect(calls.map(call => call.name)).toEqual(["launch_app", "end_session"]);
      } finally { await provider.closeAll(); }
    });

    it("does not discover on denied access, uncertain delivery or a revoked owner", async () => {
      let state = "denied";
      const { provider, fence, calls } = await setUp(async name => {
        if (name === "list_apps") {
          state = "revoked";
          return { structuredContent: { apps: [installed] } };
        }
        if (state === "denied") return { isError: true, structuredContent: { ...missing.structuredContent, message: "kAXErrorAPIDisabled" } };
        if (state === "unknown") return { isError: true, structuredContent: { ...missing.structuredContent, outcome_unknown: true } };
        return missing;
      });
      try {
        for (state of ["denied", "unknown"]) {
          expect(await provider.callTool(fence, "launch_app", { name: "Simulator" })).toMatchObject({ isError: true });
        }
        state = "authorized";
        await expect(provider.callTool(fence, "launch_app", { name: "Simulator" }, undefined, {
          assertInputCurrent: () => { if (state === "revoked") throw new Error("owner revoked"); }
        })).rejects.toThrow("owner revoked");
        expect(calls.map(call => call.name)).toEqual(["launch_app", "launch_app", "launch_app", "list_apps"]);
      } finally { await provider.closeAll(); }
    });
  });

  it("retires stale native tokens, distinguishes a blocked menu and missing apps without replaying input", async () => {
    const target = { pid: 8, window_id: 3 };
    let stale = false;
    const connection = new FakeConnection({
      listTools: async () => ({ tools: modernDriverCatalog() }),
      callTool: async name => {
        if (name === "get_window_state") return { structuredContent: { ...target, snapshot_id: "native-id",
          elements: [{ element_index: 0, element_token: "native-id:0" }] } };
        if (name === "click" && stale) throw new Error("element_token is stale");
        if (name === "click") return { isError: true, content: [{ type: "text", text: "element_token is stale; refresh" }] };
        if (name === "invoke_menu") return { isError: true, structuredContent: { code: "tool_invocation_failed",
          message: "Window 3 did not become stably key and frontmost\nNext: That menu path does not exist." } };
        return { isError: true, content: [{ type: "text", text: 'App "Missing" was not found in shell:AppsFolder' }] };
      }
    });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
    const fence = await provider.openSession("native-refusals");
    try {
      for (stale of [false, true]) {
        const obs = await provider.callTool(fence, "get_window_state", { ...target, include_screenshot: false });
        const token = (obs.structuredContent?.["elements"] as { element_token: string }[])[0]!.element_token;
        const click = () => provider.callTool(fence, "click", { ...target, element_token: token });
        expect(await click()).toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT",
          data: { hint: expect.stringContaining("get_window_state") } } });
        expect(await click()).toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT" } });
      }
      const menu = await provider.callTool(fence, "invoke_menu", { ...target, path: ["File", "Export"] });
      expect(menu).toMatchObject({ isError: true, structuredContent: { errorCode: "tool_invocation_failed",
        data: { message: expect.stringContaining("frontmost"), hint: expect.stringContaining("dialog") } } });
      expect(JSON.stringify(menu)).not.toContain("does not exist");
      expect(await provider.callTool(fence, "launch_app", { name: "Missing" }))
        .toMatchObject({ isError: true, structuredContent: { errorCode: "APP_NOT_INSTALLED" } });
      expect(connection.callRequests.map(call => call.name)).toEqual([
        "get_window_state", "click", "get_window_state", "click", "invoke_menu", "launch_app"
      ]);
    } finally { await provider.closeAll(); }
  });

  it.each(["background_unavailable", "type_text_incomplete"] as const)(
    "replaces unsafe text recovery advice and retains progress for %s", async code => {
      for (const thrown of [false, true]) {
        const progress = { completed_chars: 2, attempted_chars: 1, remaining_chars: 2 };
        const hint = "Retry the suffix via shell, type_text(x,y) or foreground delivery.";
        const connection = new FakeConnection({ callTool: async name => {
          if (name === "verify_state") return { structuredContent: { status: "satisfied", stable: true } };
          if (thrown) throw Object.assign(new Error(hint), { code, inputProgress: progress, outcomeUnknown: true });
          const failure = { ok: false, code, message: hint, hint, summary: hint, escalation: hint,
            next_call: { tool: "type_text" }, input_progress: { ...progress, text: "private input" }, outcome_unknown: true };
          return { isError: true, structuredContent: { ...failure, lastResult: failure } };
        } });
        const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
        try {
          const fence = await provider.openSession("text-refusal");
          const result = await provider.callTool(fence, "type_text", { pid: 7, window_id: 3, text: "ab😀cd",
            postcondition: [{ window: { exists: true } }] });
          expect(result).toMatchObject({ isError: true, structuredContent: {
            ok: false, errorCode: code, outcome: { status: "unknown" }, data: { outcome_unknown: true, input_progress: progress,
              message: expect.stringContaining(code === "background_unavailable" ? "set_value" : "Do not resend") }
          } });
          expect(JSON.stringify(result)).toContain("get_window_state");
          expect(JSON.stringify(result)).not.toMatch(/Retry the suffix|private input|next_call|ab😀cd/);
          expect(connection.callRequests.map(call => call.name)).toEqual(["type_text", "verify_state"]);
        } finally { await provider.closeAll(); }
      }
    }
  );

  it.each(["uncertain", "interrupted", "before send", "partial", "remaining"] as const)(
    "stops text chunks and later steps when delivery is %s", async mode => {
      let sent = 0;
      const connection = new FakeConnection({ callTool: async name => {
        if (name !== "type_text") return { structuredContent: { ok: true, elements: [] } };
        if (++sent === 1) return { structuredContent: { effect: "confirmed", inserted: 400 } };
        if (mode === "before send") throw new Error("Not connected");
        if (mode === "interrupted") throw new Error("Connection closed");
        if (mode === "partial") return { structuredContent: { ok: true, inserted: 2 } };
        if (mode === "remaining") return { structuredContent: { ok: true, remaining_chars: 396 } };
        return { structuredContent: { ok: true, effect: "unverifiable" } };
      } });
      const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
      try {
        const fence = await provider.openSession("chunk-stop");
        const result = await provider.callTool(fence, "run_steps", { pid: 7, window_id: 3, steps: [
          { tool: "type_text", args: { text: "😀".repeat(900) } },
          { tool: "press_key", args: { key: "return" } }
        ] });
        expect(connection.callRequests.map(call => call.name)).toEqual(["type_text", "type_text", "get_window_state"]);
        expect(result).toMatchObject({ isError: true, structuredContent: { failed_step: 0, completed_steps: 0, outcome: { status: "unknown" } } });
        expect(JSON.stringify(result)).toContain("Do not resend");
        const stepData = (result.structuredContent?.["steps"] as { data: unknown }[])[0]?.data;
        expect(stepData).toMatchObject({ data: { input_progress: {
          completed_chars: mode === "partial" ? 402 : 400,
          attempted_chars: mode === "partial" ? 398 : mode === "before send" ? 0 : 400,
          remaining_chars: mode === "before send" ? 500 : 100
        } } });
        expect(JSON.stringify(result)).not.toContain("😀");
      } finally { await provider.closeAll(); }
    }
  );

  it("reports a refused background input without relaying instructions to send it again", async () => {
    const connection = new FakeConnection({ callTool: async () => ({ isError: true, structuredContent: {
      code: "background_unavailable", effect: "refused", message: "retry in foreground", next_call: { tool: "type_text" }
    } }) });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
    try {
      const fence = await provider.openSession("background-refusal");
      const result = await provider.callTool(fence, "type_text", { pid: 8, window_id: 3, text: "private input" });
      expect(result).toMatchObject({ isError: true, structuredContent: { errorCode: "background_unavailable",
        outcome: { status: "failed" }, data: { message: expect.stringContaining("get_window_state") } } });
      expect(JSON.stringify(result)).not.toMatch(/retry in foreground|next_call|private input/);
      expect(connection.callRequests.map(call => call.name)).toEqual(["type_text"]);
    } finally { await provider.closeAll(); }
  });

  it.each([
    { effect: "partial", code: "type_text_incomplete", delivered_chars: 2 },
    { effect: "unverifiable", message: "element_token is stale" },
    { message: "AXUIElementPerformAction(AXPress) returned -25205" }
  ])("keeps ambiguous native errors unknown even after a matching postcheck ($message $code)", async failure => {
    const connection = new FakeConnection({ callTool: async name => name === "verify_state"
      ? { structuredContent: { status: "satisfied", stable: true } }
      : { isError: true, structuredContent: { ...failure } } });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
    const fence = await provider.openSession("native-unknown");
    try {
      const result = await provider.callTool(fence, "type_text", { pid: 8, window_id: 3, text: "a".repeat(900),
        postcondition: [{ window: { exists: true } }] });
      expect(result).toMatchObject({ isError: true, structuredContent: {
        errorCode: "ACTION_OUTCOME_UNKNOWN", outcome: { status: "unknown" }, postcheck: { tool: "verify_state" }
      } });
      expect(connection.callRequests.map(call => call.name)).toEqual(["type_text", "verify_state"]);
    } finally { await provider.closeAll(); }
  });

  it("rediscovers the original process for a failed visual read and a rejected window action", async () => {
    const connection = new FakeConnection({ callTool: async name => {
      if (name === "list_windows") return { structuredContent: { windows: [{ pid: 8, window_id: 45, title: "Current" }] } };
      if (name === "get_window_state") return { isError: true,
        content: [{ type: "text", text: "No window with window_id 3 exists." }] };
      throw new Error("window_id 3 belongs to pid 9, not pid 8.");
    } });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([connection]).factory });
    const fence = await provider.openSession("visual-missing");
    try {
      for (const [tool, args] of [["click", { x: 1, y: 1 }],
        ["get_window_state", { include_accessibility_tree: false }]] as const) {
        expect(await provider.callTool(fence, tool, { pid: 8, window_id: 3, ...args })).toMatchObject({
          isError: true, structuredContent: { errorCode: "OBSERVATION_UNAVAILABLE", data: {
            reason: "window_gone", recovery: { target_selected: false, candidates: [{ pid: 8, window_id: 45 }] }
          } }
        });
        expect(await provider.callTool(fence, "click", { pid: 8, window_id: 3, x: 1, y: 1 }))
          .toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT" } });
      }
      expect(connection.callRequests.map(call => call.name)).toEqual(["click", "list_windows", "get_window_state", "list_windows"]);
    } finally { await provider.closeAll(); }
  });

  it.each(["click", "type_text", "run_steps"] as const)("reports a disconnected %s before the first send and never retries it", async tool => {
    const first = new FakeConnection({ callTool: async () => { throw new Error("Not connected"); } });
    const harness = connectionHarness([first]);
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: harness.factory });
    const fence = await provider.openSession("before-send");
    try {
      const args = tool === "type_text" ? { text: "private input" } : tool === "click" ? { x: 1, y: 1, observe: {} }
        : { steps: [{ tool: "click", args: { x: 1, y: 1 } }, { tool: "click", args: { x: 2, y: 2 } }] };
      const result = await provider.callTool(fence, tool, { pid: 7, window_id: 3, ...args });
      expect(result).toMatchObject({ isError: true, structuredContent: { errorCode: "STALE_SNAPSHOT" } });
      expect(JSON.stringify(result)).toContain("not sent");
      expect(JSON.stringify(result)).not.toContain("private input");
      expect(first.callRequests.filter(c => c.name !== "end_session").map(c => c.name))
        .toEqual([tool === "type_text" ? "type_text" : "click"]);
      expect(harness.inputs).toHaveLength(1);
      expect(provider.activeSessionCount).toBe(0);
    } finally { await provider.closeAll(); }
  });

  it.each(["second chunk", "driver response", "reported progress"])("keeps a disconnected %s unconfirmed and uses the next transport only to read", async mode => {
    let count = 0;
    const first = new FakeConnection({ callTool: async () => {
      if (mode === "driver response") return { isError: true, content: [{ type: "text", text: "Not connected" }] };
      if (mode === "reported progress") throw Object.assign(new Error("Not connected"), { inputProgress: { completed_chars: 2 } });
      if (++count === 1) return { structuredContent: { ok: true, inserted: 400 } };
      throw new Error("Not connected");
    } });
    const second = new FakeConnection({ callTool: async () => ({ structuredContent: { ok: true, elements: [] } }) });
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: connectionHarness([first, second]).factory });
    const fence = await provider.openSession("uncertain-send");
    try {
      const result = await provider.callTool(fence, "type_text", { pid: 7, window_id: 3, text: "a".repeat(900) });
      expect(result).toMatchObject({ isError: true, structuredContent: {
        errorCode: "ACTION_OUTCOME_UNKNOWN", outcome: { status: "unknown" },
        ...(mode === "second chunk" ? { inserted_chars: 400, remaining_chars: 500 } : {})
      } });
      expect(first.callRequests.filter(call => call.name === "type_text")).toHaveLength(mode === "second chunk" ? 2 : 1);
      expect(second.callRequests.map(call => call.name)).toEqual(["get_window_state"]);
    } finally { await provider.closeAll(); }
  });

  it("does not mistake a disconnected label in a successful window read for a transport error", async () => {
    const data = { ok: true, pid: 7, window_id: 3, tree_markdown: "Network: Not connected", elements: [] };
    const first = new FakeConnection({ callTool: async () => ({ structuredContent: data,
      content: [{ type: "text", text: JSON.stringify(data) }] }) });
    const harness = connectionHarness([first]);
    const provider = new UndecoratedComputerToolProvider({ connectionFactory: harness.factory });
    const fence = await provider.openSession("observed-content");
    try {
      expect(await provider.callTool(fence, "get_window_state", { pid: 7, window_id: 3, include_screenshot: false }))
        .toMatchObject({ structuredContent: { ok: true, tree_markdown: data.tree_markdown } });
      expect(harness.inputs).toHaveLength(1);
    } finally { await provider.closeAll(); }
  });

  it("classifies AXError -25200/-25205/-25206 as ACTION_OUTCOME_UNKNOWN and attaches actionable refusal hints", async () => {
    let mode:
      | "ax_25200_thrown"
      | "ax_25206_returned"
      | "select_menu"
      | "safari_js"
      | "unknown_key" = "ax_25200_thrown";

    const connection = new FakeConnection({
      listTools: async () => ({ tools: modernDriverCatalog() }),
      callTool: async (name) => {
        if (name === "get_window_state") {
          return {
            structuredContent: {
              ok: true,
              pid: 8,
              window_id: 3,
              snapshot_id: "s00000055",
              elements: [{ element_index: 0, element_token: "s00000055:0" }]
            }
          };
        }
        if (mode === "ax_25200_thrown") throw new Error("AXError -25200 during action dispatch");
        if (mode === "ax_25206_returned") {
          return { isError: true, structuredContent: { ok: false, message: "AXError -25206: cannot complete" } };
        }
        if (mode === "select_menu") {
          return {
            structuredContent: {
              ok: false,
              effect: "refused",
              code: "select_menu_would_raise_window",
              message: "Background popup click refused"
            }
          };
        }
        if (mode === "safari_js") {
          return {
            isError: true,
            structuredContent: {
              ok: false,
              message: "Allow JavaScript from Apple Events is disabled in Safari"
            }
          };
        }
        return {
          isError: true,
          structuredContent: {
            ok: false,
            message: "Unknown key name: ShiftStar"
          }
        };
      }
    });

    const provider = new UndecoratedComputerToolProvider({
      connectionFactory: connectionHarness([connection]).factory
    });
    const fence = await provider.openSession("ax-and-hints");
    try {
      const obs = await provider.callTool(fence, "get_window_state", {
        pid: 8,
        window_id: 3,
        include_screenshot: false
      });
      const token = (obs.structuredContent?.["elements"] as readonly { element_token: string }[])[0]!.element_token;

      mode = "ax_25200_thrown";
      await expect(provider.callTool(fence, "click", { pid: 8, window_id: 3, x: 10, y: 10 }))
        .resolves.toMatchObject({
          isError: true,
          structuredContent: {
            errorCode: "ACTION_OUTCOME_UNKNOWN",
            outcome: { status: "unknown" }
          }
        });

      mode = "ax_25206_returned";
      await expect(provider.callTool(fence, "click", { pid: 8, window_id: 3, x: 10, y: 10 }))
        .resolves.toMatchObject({
          isError: true,
          structuredContent: {
            errorCode: "ACTION_OUTCOME_UNKNOWN",
            outcome: { status: "unknown" }
          }
        });

      mode = "select_menu";
      const selectRefused = await provider.callTool(fence, "click", { pid: 8, window_id: 3, x: 10, y: 10 });
      expect(selectRefused).toMatchObject({
        isError: true,
        structuredContent: {
          hint: expect.stringContaining("set_value")
        }
      });

      const fresh = await provider.callTool(fence, "get_window_state", {
        pid: 8,
        window_id: 3,
        include_screenshot: false
      });
      const freshToken = (fresh.structuredContent?.["elements"] as readonly { element_token: string }[])[0]!
        .element_token ?? token;

      mode = "safari_js";
      const safariRefused = await provider.callTool(fence, "set_value", {
        pid: 8,
        window_id: 3,
        element_token: freshToken,
        value: "Monthly"
      });
      expect(safariRefused).toMatchObject({
        isError: true,
        structuredContent: {
          hint: expect.stringContaining("Allow JavaScript from Apple Events")
        }
      });

      mode = "unknown_key";
      const keyRefused = await provider.callTool(fence, "press_key", {
        pid: 8,
        window_id: 3,
        key: "ShiftStar"
      });
      expect(keyRefused).toMatchObject({
        isError: true,
        structuredContent: {
          hint: expect.stringContaining("forwarddelete")
        }
      });
    } finally {
      await provider.closeAll();
    }
  });
});

function modernDriverCatalog(): readonly ComputerMcpToolPage["tools"][number][] {
  return [
    ...driverContract.tools.map((tool) => {
      const props = { ...(tool.inputSchema["properties"] as Record<string, unknown>) };
      if (tool.name === "list_windows") {
        props["session"] = { type: "string" };
      }
      if (tool.name === "get_window_state") {
        props["capture_mode"] = { type: "string", enum: ["som", "vision", "ax"] };
        props["tree_format"] = { type: "string", enum: ["markdown", "json", "both"] };
        props["since"] = { type: "string" };
      }
      if (tool.name === "click") {
        props["action"] = { type: "string", enum: [...CLICK_ACTIONS] };
        props["capture_id"] = { type: "string" };
      }
      if (tool.name === "drag") {
        props["capture_id"] = { type: "string" };
      }
      if (tool.name === "get_agent_cursor_state") {
        props["cursor_id"] = { type: "string" };
        props["session"] = { type: "string" };
      }
      return {
        ...tool,
        inputSchema: {
          ...tool.inputSchema,
          properties: props
        }
      };
    }),
    {
      name: "get_desktop_state",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          max_image_dimension: { type: "integer" },
          screenshot_out_file: { type: "string" },
          session: { type: "string" }
        }
      }
    },
    {
      name: "invoke_menu",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["pid", "window_id", "path"],
        properties: {
          pid: { type: "integer" },
          window_id: { type: "integer" },
          path: { type: "array", items: { type: "string" } },
          session: { type: "string" }
        }
      }
    },
    {
      name: "bring_to_front",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["pid"],
        properties: {
          pid: { type: "integer" },
          window_id: { type: "integer" },
          session: { type: "string" }
        }
      }
    },
    {
      name: "set_window_frame",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["pid", "window_id", "x", "y", "width", "height"],
        properties: {
          pid: { type: "integer" },
          window_id: { type: "integer" },
          x: { type: "number" },
          y: { type: "number" },
          width: { type: "number" },
          height: { type: "number" },
          session: { type: "string" }
        }
      }
    }
  ];
}

function writeTrajectoryAction(
  root: string,
  turn: string,
  action: Readonly<Record<string, unknown>>
): void {
  const directory = join(root, turn);
  mkdirSync(directory);
  writeFileSync(join(directory, "action.json"), JSON.stringify(action));
}

interface FakeConnectionOptions {
  readonly connect?: (signal?: AbortSignal) => Promise<void>;
  readonly listTools?: (cursor: string | undefined, signal?: AbortSignal) => Promise<ComputerMcpToolPage>;
  readonly callTool?: (
    name: string,
    arguments_: Readonly<Record<string, unknown>>,
    signal?: AbortSignal
  ) => Promise<ComputerToolCallResult>;
  readonly close?: () => Promise<void>;
}

class FakeConnection implements ComputerMcpConnection {
  readonly disconnect = new AbortController();
  readonly disconnected = this.disconnect.signal;
  readonly #options: FakeConnectionOptions;
  connectCount = 0;
  closeCount = 0;
  readonly listRequests: { cursor: string | undefined; signal: AbortSignal | undefined }[] = [];
  readonly callRequests: {
    name: string;
    arguments: Readonly<Record<string, unknown>>;
    signal: AbortSignal | undefined;
  }[] = [];

  constructor(options: FakeConnectionOptions = {}) {
    this.#options = options;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    this.connectCount += 1;
    await this.#options.connect?.(signal);
  }

  async listTools(cursor: string | undefined, signal?: AbortSignal): Promise<ComputerMcpToolPage> {
    this.listRequests.push({ cursor, signal });
    return await this.#options.listTools?.(cursor, signal) ?? driverContract;
  }

  async callTool(
    name: string,
    arguments_: Readonly<Record<string, unknown>>,
    signal?: AbortSignal
  ): Promise<ComputerToolCallResult> {
    this.callRequests.push({ name, arguments: arguments_, signal });
    return await this.#options.callTool?.(name, arguments_, signal) ?? {};
  }

  async close(): Promise<void> {
    this.closeCount += 1;
    await this.#options.close?.();
  }
}

function connectionHarness(connections: readonly FakeConnection[]): {
  readonly inputs: ComputerMcpConnectionFactoryInput[];
  readonly factory: (input: ComputerMcpConnectionFactoryInput) => ComputerMcpConnection;
} {
  const queue = [...connections];
  const inputs: ComputerMcpConnectionFactoryInput[] = [];
  return {
    inputs,
    factory: (input) => {
      inputs.push(input);
      const connection = queue.shift();
      if (connection === undefined) throw new Error("Unexpected connection creation.");
      return connection;
    }
  };
}

function sequenceIds(...values: readonly string[]): () => string {
  const queue = [...values];
  return () => {
    const value = queue.shift();
    if (value === undefined) throw new Error("Unexpected fence creation.");
    return value;
  };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("Timed out while waiting for test state.");
}
