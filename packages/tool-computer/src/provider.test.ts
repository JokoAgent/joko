import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import { COMPUTER_TEXT_CORPUS } from "./i18n/input.test-fixture.js";

import {
  ComputerToolProvider as PublicComputerToolProvider,
  ComputerToolProviderError,
  isStaleComputerTransportError,
  type ComputerMcpConnection,
  type ComputerMcpConnectionFactoryInput,
  type ComputerMcpToolPage,
  type ComputerToolCallResult
} from "./provider.js";
import { COMPUTER_TOOL_NAMES } from "./catalog.js";
const driverContract = JSON.parse(readFileSync(new URL("./fixtures/driver-contract-0.23.2-win32.json", import.meta.url), "utf8")) as ComputerMcpToolPage;
import { ComputerRuntime } from "./runtime.js";

class ComputerToolProvider extends PublicComputerToolProvider {
  constructor(options: ConstructorParameters<typeof PublicComputerToolProvider>[0] = {}) {
    super({ ...options, catalogMode: "dynamic" });
  }
}

class UndecoratedComputerToolProvider extends PublicComputerToolProvider {
  constructor(options: ConstructorParameters<typeof PublicComputerToolProvider>[0] = {}) {
    super({ ...options, decorateCursor: false });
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
    expect(tools).toHaveLength(25);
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
      const result = await provider.callTool(fence, "type_text", { pid: 7, text: "x".repeat(450) }, undefined,
        { assertInputCurrent: () => { if (!allowed) throw new Error("Desktop input yielded to owner."); } });
      expect(result).toMatchObject({ isError: true, structuredContent: { inserted_chars: 400, remaining_chars: 50, outcome: { next_step: "fresh_state" } } });
      expect(connection.callRequests.filter(value => value.name === "type_text")).toHaveLength(1);
      expect(connection.callRequests[0]?.arguments["text"]).toHaveLength(400);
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

  it.each(["darwin", "linux", "win32"] as const)("keeps ordinary %s typing when no secure field can be confirmed", async (platform) => {
    const check = vi.fn(async () => { throw new Error("Native helper unavailable."); });
    const connection = new FakeConnection({ callTool: async () => ({ structuredContent: { ok: true } }) });
    const provider = new UndecoratedComputerToolProvider({ platform, checkSecureInputTarget: check,
      connectionFactory: connectionHarness([connection]).factory });
    const fence = await provider.openSession("session");
    try {
      await expect(provider.callTool(fence, "type_text", { pid: 7, text: "ordinary text" }))
        .resolves.toMatchObject({ structuredContent: { ok: true } });
      expect(check).toHaveBeenCalledTimes(platform === "darwin" ? 1 : 0);
      expect(connection.callRequests.filter(call => call.name === "type_text")).toHaveLength(1);
    } finally { await provider.closeAll(); }
  });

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
      pid: 7,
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
});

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
