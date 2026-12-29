import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";

import {
  COMPUTER_PUBLIC_TOOLS,
  COMPUTER_TOOL_NAMES,
  computerPublicTool,
  ComputerToolProviderError,
  type ComputerSessionFence,
  type ComputerToolCallContext,
  type ComputerToolCallResult,
  type ComputerToolDescriptor,
  ComputerToolProvider,
  ComputerRuntime
} from "@joko/tool-computer";
import { WORKER_WORKSPACE_BINDING_KEY, type OperationalStore } from "@joko/store";
import { describe, expect, it, vi } from "vitest";

import type { CredentialManager } from "./credential-manager.js";
import { ComputerToolBridgeProvider } from "./computer-tool-bridge.js";
import { renderWindowZoom } from "./computer-window-zoom.js";
import { McpRouter, type McpResultArtifactStore } from "./mcp-router.js";
import type { DocumentPathAuthorizer } from "@joko/tool-document";

const WORKSPACE_ROOT = resolve("D:\\workspace");
const TOOL_SCHEMA = { type: "object", properties: {}, additionalProperties: false } as const;

describe("ComputerToolBridgeProvider", () => {
  it("lists the current provider catalog and observation workflow behind the two public wrappers", async () => {
    const provider = new FakeComputerProvider(COMPUTER_PUBLIC_TOOLS);
    const bridge = createBridge(provider);
    await bridge.prepare();

    expect(bridge.tools.map((tool) => tool.name)).toEqual(["list_tools", "call_tool"]);
    expect(bridge.tools.map((tool) => tool.requiresPermission)).toEqual([true, true]);
    expect(bridge.tools.every((tool) => !("annotations" in tool))).toBe(true);
    const payload = textPayload(await bridge.callTool(
      "list_tools",
      {},
      undefined,
      bridgeContext("session-public-catalog")
    ));
    const tools = payload["tools"] as readonly Record<string, unknown>[];
    expect(tools.map((tool) => tool["name"])).toEqual(COMPUTER_TOOL_NAMES);
    expect(tools.filter((tool) => tool["readOnly"] === true).map((tool) => tool["name"])).toEqual([
      "status",
      "check_permissions",
      "get_accessibility_tree",
      "list_apps",
      "list_windows",
      "get_window_state",
      "get_desktop_state",
      "verify_state",
      "zoom",
      "get_screen_size",
      "get_cursor_position",
      "get_agent_cursor_state"
    ]);
    const filtered = textPayload(await bridge.callTool(
      "list_tools",
      { names: ["bring_to_front", "run_steps"] },
      undefined,
      bridgeContext("session-public-catalog")
    ));
    expect((filtered["tools"] as readonly Record<string, unknown>[]).map((tool) => tool["name"])).toEqual([
      "bring_to_front",
      "run_steps"
    ]);
    expect(tools.find((tool) => tool["name"] === "get_window_state")).toMatchObject({
      inputSchema: expect.objectContaining({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        required: ["pid", "window_id"],
        properties: expect.objectContaining({ include_screenshot: { type: "boolean" } }),
        additionalProperties: false
      })
    });
    expect(payload["workflow"]).toContain('{"include_screenshot":true}');
    expect(payload["workflow"]).toContain("Verification invalidates previous element references");
  });

  it("discovers the runtime catalog once and exposes the two-tool discovery workflow", async () => {
    let enabled = true;
    const provider = new FakeComputerProvider([
      {
        name: "screen_inspect",
        description: "Inspect the screen",
        inputSchema: TOOL_SCHEMA,
        annotations: { readOnlyHint: true }
      },
      {
        name: "guarded_inspect",
        inputSchema: TOOL_SCHEMA,
        outputSchema: { type: "object" },
        annotations: { readOnlyHint: true, destructiveHint: true }
      },
      { name: "pointer_click", title: "Click", inputSchema: TOOL_SCHEMA }
    ]);
    const bridge = createBridge(provider, () => enabled);

    expect(bridge.available).toBe(false);
    expect(bridge.includeInSnapshot).toBe(false);

    await Promise.all([bridge.prepare(), bridge.prepare()]);

    expect(provider.openRequests.map((request) => request.sessionId)).toEqual(["catalog"]);
    expect(provider.listRequests).toHaveLength(1);
    expect(provider.closeSessionRequests.map((request) => request.sessionId)).toEqual(["catalog"]);
    expect(bridge.available).toBe(true);
    expect(bridge.includeInSnapshot).toBe(true);
    expect(bridge.tools).toEqual([
      expect.objectContaining({
        name: "list_tools",
        requiresPermission: true
      }),
      expect.objectContaining({
        name: "call_tool",
        requiresPermission: true,
        inputSchema: expect.objectContaining({
          properties: expect.objectContaining({
            name: expect.objectContaining({ enum: ["screen_inspect", "guarded_inspect", "pointer_click"] })
          })
        })
      })
    ]);
    const result = await bridge.callTool("list_tools", {}, undefined, bridgeContext("session-catalog"));
    const listed = textPayload(result);
    expect(Object.keys(result).sort()).toEqual(["content", "isError"]);
    expect(result.structuredContent).toBeUndefined();
    expect(listed).toMatchObject({
      ok: true,
      tools: [
        expect.objectContaining({ name: "screen_inspect", readOnly: true }),
        expect.objectContaining({ name: "guarded_inspect", readOnly: true }),
        expect.objectContaining({ name: "pointer_click", description: "Click", readOnly: false })
      ]
    });
    expect(String(listed["workflow"])).toContain("Start with status and check_permissions");

    enabled = false;
    expect(bridge.available).toBe(true);
    expect(bridge.includeInSnapshot).toBe(false);
  });

  it("omits the provider from new snapshots after disable while an active grant remains callable", async () => {
    let enabled = true;
    const provider = new FakeComputerProvider([
      { name: "screen_inspect", inputSchema: TOOL_SCHEMA, annotations: { readOnlyHint: true } }
    ]);
    provider.result = { content: [{ type: "text", text: "active" }], isError: false };
    const bridge = createBridge(provider, () => enabled);
    await bridge.prepare();
    const { router } = await routerFixture();
    router.registerBridgeToolProvider(bridge);
    const active = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      expectedPiGeneration: 7
    });

    enabled = false;
    const next = router.createPiBridgeSnapshot({
      endpoint: "http://127.0.0.1:4318/internal/mcp",
      expectedPiGeneration: 8
    });

    expect(active.mcpBridge.tools).toContainEqual(expect.objectContaining({
      serverId: bridge.id,
      name: "call_tool"
    }));
    expect(next.mcpBridge.tools).toEqual([]);
    const activeResult = await router.executeBridgeCall({
      authorization: `Bearer ${active.mcpBridge.token}`,
      requestId: "computer-bridge-active",
      generation: 7,
      sessionId: "session-7",
      targetId: "target-1",
      serverId: bridge.id,
      toolName: "call_tool",
      arguments: { name: "screen_inspect", args: {} }
    });
    expect(activeResult).toMatchObject({
      isError: false,
      content: [expect.objectContaining({ type: "text" })]
    });
    expect(textPayload(activeResult)).toMatchObject({ ok: true, tool: "screen_inspect", data: "active" });
    expect(provider.callRequests.at(-1)?.fence.sessionId).toBe("session-7");

    active.revoke();
    next.revoke();
    await router.dispose();
    await bridge.close();
  });

  it("constrains every recognized file argument to the workspace and redacts roots from results", async () => {
    const provider = new FakeComputerProvider([
      { name: "screen_capture", inputSchema: TOOL_SCHEMA }
    ]);
    const normalizedRoot = WORKSPACE_ROOT.replaceAll("\\", "/");
    provider.result = {
      content: [{
        type: "text",
        text: `saved ${WORKSPACE_ROOT}\\captures\\screen.png`,
        metadata: { [`${normalizedRoot}/private`]: `${normalizedRoot}/captures/screen.png` }
      }],
      structuredContent: {
        root: WORKSPACE_ROOT,
        files: [`${normalizedRoot}/captures/screen.png`],
        windowsCaseVariant: `${normalizedRoot.toLowerCase()}/other.txt`,
        privateServicePath: "C:/Users/Joseph/AppData/Local/driver/capture.png"
      },
      isError: false
    };
    const bridge = createBridge(provider);
    await bridge.prepare();

    const result = await bridge.callTool("call_tool", {
      name: "screen_capture",
      args: {
        file_path: "reports/daily.txt",
        nested: { outputPath: "captures/screen.png" },
        matrix: [[{ directory: "assets" }]]
      }
    }, undefined, bridgeContext("session-paths"));

    expect(provider.callRequests.at(-1)?.arguments).toEqual({
      file_path: resolve(WORKSPACE_ROOT, "reports/daily.txt"),
      nested: { outputPath: resolve(WORKSPACE_ROOT, "captures/screen.png") },
      matrix: [[{ directory: resolve(WORKSPACE_ROOT, "assets") }]]
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(WORKSPACE_ROOT);
    expect(serialized).not.toContain(normalizedRoot);
    if (process.platform === "win32") {
      expect(serialized).not.toContain(normalizedRoot.toLowerCase());
      expect(serialized).toContain("./other.txt");
    }
    expect(serialized).toContain("./captures/screen.png");
    expect(serialized).not.toContain("AppData");
    expect(serialized).toContain("[local-path]");
    expect(result.structuredContent).toBeUndefined();

    const callCount = provider.callRequests.length;
    expect(textPayload(await bridge.callTool("call_tool", {
      name: "screen_capture",
      args: { filePath: "../outside.txt" }
    }, undefined, bridgeContext("session-paths")))["errorCode"]).toBe("PATH_NOT_ALLOWED");
    expect(textPayload(await bridge.callTool("call_tool", {
      name: "screen_capture",
      args: { output_path: resolve(WORKSPACE_ROOT, "absolute.txt") }
    }, undefined, bridgeContext("session-paths")))["ok"]).toBe(true);
    expect(provider.callRequests.at(-1)?.arguments["output_path"])
      .toBe(resolve(WORKSPACE_ROOT, "absolute.txt"));
    const outsideAbsolute = textPayload(await bridge.callTool("call_tool", {
      name: "screen_capture",
      args: { output_path: resolve(WORKSPACE_ROOT, "..", "outside.txt") }
    }, undefined, bridgeContext("session-paths")));
    expect(outsideAbsolute).toMatchObject({
      errorCode: "PATH_NOT_ALLOWED",
      data: { arg: "output_path" }
    });
    expect(textPayload(await bridge.callTool("call_tool", {
      name: "screen_capture",
      args: { nested: [[[{ recording_path: "../../outside.mp4" }]]] }
    }, undefined, bridgeContext("session-paths")))["errorCode"]).toBe("PATH_NOT_ALLOWED");
    expect(provider.callRequests).toHaveLength(callCount + 1);
  });

  it("confines driver file arguments to the persisted Worker workspace", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "joko-computer-worker-root-")));
    const workerRoot = join(root, "worker");
    mkdirSync(workerRoot);
    const provider = new FakeComputerProvider([{ name: "screen_capture", inputSchema: TOOL_SCHEMA }]);
    const bridge = new ComputerToolBridgeProvider({
      provider: provider as unknown as ComputerToolProvider,
      store: new FakeStore(root, workerRoot) as unknown as OperationalStore,
      artifacts: { ingestBytes: async () => { throw new Error("Unexpected screenshot."); } },
      enabledForNewSessions: () => true
    });
    try {
      await bridge.prepare();
      const context = bridgeContext("session-1");
      await bridge.callTool("call_tool", { name: "screen_capture", args: { output_path: "capture.png" } }, undefined, context);
      expect(provider.callRequests.at(-1)?.arguments["output_path"]).toBe(join(workerRoot, "capture.png"));
      const count = provider.callRequests.length;
      expect(textPayload(await bridge.callTool("call_tool", {
        name: "screen_capture", args: { output_path: join(root, "capture.png") }
      }, undefined, context))["errorCode"]).toBe("PATH_NOT_ALLOWED");
      expect(provider.callRequests).toHaveLength(count);
    } finally { await bridge.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it("rejects an existing workspace symlink that resolves a driver read outside the task root", async () => {
    const root = mkdtempSync(join(tmpdir(), "joko-computer-path-root-"));
    const outside = mkdtempSync(join(tmpdir(), "joko-computer-path-outside-"));
    const link = join(root, "recording-link");
    symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    try {
      const provider = new FakeComputerProvider([{ name: "replay_trajectory", inputSchema: TOOL_SCHEMA }]);
      const bridge = createBridge(provider, () => true, root);
      await bridge.prepare();

      const result = await bridge.callTool(
        "call_tool",
        { name: "replay_trajectory", args: { dir: "recording-link" } },
        undefined,
        bridgeContext("session-paths")
      );
      expect(textPayload(result)["errorCode"]).toBe("PATH_NOT_ALLOWED");
      expect(provider.callRequests).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("routes only explicit screenshot and recording paths through the current task's approval", async () => {
    const root = mkdtempSync(join(tmpdir(), "joko-computer-external-"));
    try {
      const workspace = join(root, "workspace");
      const recording = join(root, "recording");
      mkdirSync(workspace);
      mkdirSync(recording);
      const screenshot = join(root, "captures", "window.png");
      const provider = new FakeComputerProvider(COMPUTER_PUBLIC_TOOLS);
      const bridge = createBridge(provider, () => true, workspace);
      await bridge.prepare();
      const authorize = vi.fn<DocumentPathAuthorizer>().mockResolvedValue(() => undefined);
      const context = { ...bridgeContext("session-external-paths"), authorizeTaskPath: authorize };
      const call = (name: string, args: Record<string, unknown>, scope = context) => bridge.callTool("call_tool", { name, args }, undefined, scope);

      expect(await call("get_window_state", { pid: 7, window_id: 2, screenshot_out_file: screenshot })).toMatchObject({ isError: false });
      expect(authorize).toHaveBeenLastCalledWith({ path: screenshot, operation: "write", overwrite: false });
      expect(provider.callRequests.at(-1)?.arguments["screenshot_out_file"]).toBe(screenshot);
      const receipt = { attempted: 1, succeeded: 0, failed: 1, turns: [{ ok: false, result_summary: "ACTION_OUTCOME_UNKNOWN" }] };
      provider.result = { structuredContent: { ok: true, tool: "replay_trajectory", data: receipt } };
      const replay = await call("replay_trajectory", { dir: recording });
      expect(replay).toMatchObject({ isError: false });
      expect(textPayload(replay)).toEqual({ ok: true, tool: "replay_trajectory", data: receipt });
      provider.result = { content: [], isError: false };
      expect(authorize).toHaveBeenLastCalledWith({ path: recording, operation: "read" });
      expect(await call("start_recording", { output_dir: recording })).toMatchObject({ isError: false });
      expect(authorize).toHaveBeenLastCalledWith({ path: recording, operation: "write", overwrite: true });
      expect(textPayload(await call("list_windows", { workspace_root: recording }))["errorCode"]).toBe("PATH_NOT_ALLOWED");
      expect(authorize).toHaveBeenCalledTimes(3);

      const approve = vi.fn();
      authorize.mockResolvedValueOnce(() => { throw new Error("The original permission was revoked."); });
      expect(textPayload(await call("get_desktop_state", { screenshot_out_file: screenshot }))["errorCode"]).toBe("PATH_NOT_ALLOWED");
      authorize.mockImplementationOnce(async () => {
        renameSync(recording, join(root, "replaced"));
        mkdirSync(recording);
        return approve;
      });
      expect(textPayload(await call("replay_trajectory", { dir: recording }))["errorCode"]).toBe("PATH_NOT_ALLOWED");
      expect(provider.callRequests.map(request => request.name)).toEqual(["get_window_state", "replay_trajectory", "start_recording"]);
      const args = { x: 7, y: 8, debug_image_out: screenshot };
      for (const step of [{ tool: "click", args }, { tool: "click", ...args }, { click: args }]) {
        authorize.mockClear();
        expect(await call("run_steps", { app: "Editor", steps: [step] })).toMatchObject({ isError: false });
        expect(authorize).toHaveBeenCalledExactlyOnceWith({ path: screenshot, operation: "write", overwrite: false });
        expect(provider.callRequests.at(-1)?.arguments["steps"]).toEqual([{ tool: "click", args }]);
      }
      authorize.mockResolvedValueOnce(() => { throw new Error("Permission revoked."); });
      expect(textPayload(await call("run_steps", { app: "Editor", steps: [{ click: args }] }))["errorCode"]).toBe("PATH_NOT_ALLOWED");
      expect(provider.callRequests.filter(request => request.name === "run_steps")).toHaveLength(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("replaces a stale per-session fence once, reuses the replacement, and closes all sessions", async () => {
    const provider = new FakeComputerProvider([
      { name: "pointer_click", inputSchema: TOOL_SCHEMA }
    ]);
    provider.staleOnceFor.add("session-active");
    provider.result = { content: [{ type: "text", text: "done" }] };
    const bridge = createBridge(provider);
    await bridge.prepare();

    await expect(bridge.callTool(
      "call_tool",
      { name: "pointer_click", args: { x: 10, y: 20 } },
      undefined,
      bridgeContext("session-active")
    )).resolves.toMatchObject({ content: [expect.objectContaining({ type: "text" })], isError: false });
    await bridge.callTool("call_tool", {
      name: "pointer_click",
      args: {}
    }, undefined, bridgeContext("session-active"));

    const activeOpens = provider.openRequests.filter((request) => request.sessionId === "session-active");
    const activeCalls = provider.callRequests.filter((request) => request.fence.sessionId === "session-active");
    expect(activeOpens.map((request) => request.generation)).toEqual([1, 2]);
    expect(activeCalls.map((request) => request.fence.generation)).toEqual([1, 2, 2]);

    await bridge.close();
    expect(provider.closeAllCount).toBe(1);
    await bridge.callTool("call_tool", {
      name: "pointer_click",
      args: {}
    }, undefined, bridgeContext("session-active"));
    expect(provider.openRequests.filter((request) => request.sessionId === "session-active")).toHaveLength(3);
  });

  it("ends and forgets one driver fence when its owning Session runtime closes", async () => {
    const provider = new FakeComputerProvider([
      { name: "pointer_click", inputSchema: TOOL_SCHEMA }
    ]);
    const bridge = createBridge(provider);
    await bridge.prepare();
    await bridge.callTool("call_tool", {
      name: "pointer_click",
      args: {}
    }, undefined, bridgeContext("session-active"));

    await bridge.closeSession("session-active");
    await bridge.closeSession("session-active");

    expect(provider.closeSessionRequests.filter((fence) => fence.sessionId === "session-active"))
      .toEqual([expect.objectContaining({ generation: 1 })]);
    await bridge.callTool("call_tool", {
      name: "pointer_click",
      args: {}
    }, undefined, bridgeContext("session-active"));
    expect(provider.openRequests.filter((fence) => fence.sessionId === "session-active"))
      .toEqual([
        expect.objectContaining({ generation: 1 }),
        expect.objectContaining({ generation: 2 })
      ]);
  });

  it("uses Win32 only for a timed out list_windows handshake, then starts a fresh driver", async () => {
    const runtime = new ComputerRuntime({ platform: "win32", executablePath: "driver.exe" });
    const fallback = vi.spyOn(runtime, "callWindowsFallback").mockResolvedValue({
      source: "win32_fallback", windows: [{ pid: 72, window_id: 11 }]
    });
    const enrich = vi.spyOn(runtime, "enrichWindows").mockImplementation(async data => data);
    const close = vi.fn(async () => {});
    const dispatch = vi.fn(async () => ({ structuredContent: { windows: [{ pid: 73, window_id: 21 }] } }));
    let mode: "slow" | "ready" | "denied" = "slow";
    const provider = new ComputerToolProvider({ runtime, startupTimeoutMs: 20, decorateCursor: false,
      connectionFactory: ({ sessionId }) => ({
        connect: async () => {
          if (sessionId === "catalog" || mode === "ready") return;
          if (mode === "denied") throw new Error("permission denied after timeout");
          await new Promise(resolve => setTimeout(resolve, 125));
        },
        listTools: async () => ({ tools: [{ name: "list_windows", inputSchema: { type: "object", properties: { on_screen_only: { type: "boolean" } } } }] }),
        callTool: dispatch, close
      }) });
    const bridge = createBridge(provider);
    const call = (name = "list_windows") => bridge.callTool("call_tool", {
      name, args: name === "list_windows" ? { query: "Editor", on_screen_only: true } : {}
    }, undefined, bridgeContext("session-active")).then(textPayload);
    try {
      await bridge.prepare();
      dispatch.mockClear();
      expect(await call()).toMatchObject({ ok: true, tool: "list_windows",
        data: { source: "win32_fallback", windows: [{ pid: 72, window_id: 11 }] } });
      expect(close).toHaveBeenCalledTimes(2);
      expect(dispatch).not.toHaveBeenCalled();
      expect(provider.activeSessionCount).toBe(0);
      expect(fallback).toHaveBeenCalledWith("list_windows", { on_screen_only: true }, expect.anything());
      expect(enrich).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ query: "Editor" }), expect.anything());
      expect(await call("list_apps")).toMatchObject({ ok: false, errorCode: "COMPUTER_DRIVER_ERROR" });
      mode = "denied";
      expect(await call()).toMatchObject({ ok: false, errorCode: "COMPUTER_DRIVER_ERROR" });
      expect(fallback).toHaveBeenCalledOnce();
      mode = "ready";
      expect(await call()).toMatchObject({ ok: true, data: { windows: [{ pid: 73, window_id: 21 }] } });
      expect(provider.activeSessionCount).toBe(1);
      expect(dispatch).toHaveBeenCalledOnce();
    } finally { await bridge.close(); }
  });

  it("discards a Windows bootstrap fallback after its original task closes", async () => {
    const runtime = new ComputerRuntime({ platform: "win32", executablePath: "driver.exe" });
    let deliver!: () => void;
    const fallback = vi.spyOn(runtime, "callWindowsFallback").mockImplementation(() => new Promise(resolve => {
      deliver = () => resolve({ source: "win32_fallback", windows: [{ pid: 72, window_id: 11 }] });
    }));
    vi.spyOn(runtime, "enrichWindows").mockImplementation(async data => data);
    const provider = new ComputerToolProvider({ runtime, startupTimeoutMs: 20, connectionFactory: ({ sessionId }) => ({
      connect: async () => { if (sessionId !== "catalog") await new Promise(resolve => setTimeout(resolve, 125)); },
      listTools: async () => ({ tools: [] }), callTool: async () => ({ isError: true }), close: async () => {}
    }) });
    const bridge = createBridge(provider);
    try {
      await bridge.prepare();
      const pending = bridge.callTool("call_tool", { name: "list_windows", args: {} }, undefined, bridgeContext("session-active"));
      await vi.waitFor(() => expect(fallback).toHaveBeenCalledOnce());
      await bridge.closeSession("session-active");
      deliver();
      expect(textPayload(await pending)).toMatchObject({ errorCode: "REQUEST_CANCELLED" });
      expect(provider.activeSessionCount).toBe(0);
    } finally { await bridge.close(); }
  });

  it("discards a late driver handshake when the owning Session closes", async () => {
    const provider = new FakeComputerProvider([
      { name: "read_window", annotations: { readOnlyHint: true }, inputSchema: TOOL_SCHEMA }
    ]);
    const bridge = createBridge(provider);
    await bridge.prepare();
    let started!: () => void;
    let release!: () => void;
    const connecting = new Promise<void>(resolve => { started = resolve; });
    const handshake = new Promise<void>(resolve => { release = resolve; });
    const open = provider.openSession.bind(provider);
    provider.openSession = async sessionId => {
      const fence = await open(sessionId);
      if (fence.generation === 1) { started(); await handshake; }
      return fence;
    };
    const observe = () => bridge.callTool("call_tool", { name: "read_window", args: {} }, undefined, bridgeContext("session-active"));
    const pending = observe();
    await connecting;
    const closing = bridge.closeSession("session-active");
    release();
    await closing;
    expect(textPayload(await pending)).toMatchObject({ errorCode: "REQUEST_CANCELLED" });
    expect(provider.callRequests).toHaveLength(0);
    expect(provider.closeSessionRequests).toContainEqual(expect.objectContaining({ sessionId: "session-active", generation: 1 }));

    await observe();
    expect(provider.callRequests.map(call => call.fence.generation)).toEqual([2]);
    await bridge.close();
  });

  it("returns strict text-only envelopes for unknown names, invalid args, driver failures, and cancellation", async () => {
    const click = computerPublicTool("click");
    if (click === undefined) throw new Error("Missing click fixture.");
    const provider = new FakeComputerProvider([click]);
    const bridge = createBridge(provider);
    await bridge.prepare();

    const unknown = await bridge.callTool("call_tool", {
      name: "not_in_catalog",
      args: {}
    }, undefined, bridgeContext("session-errors"));
    expect(textPayload(unknown)).toEqual({
      ok: false,
      errorCode: "UNKNOWN_TOOL",
      data: { requested: "not_in_catalog" }
    });
    expect(Object.keys(unknown).sort()).toEqual(["content", "isError"]);
    expect(unknown.structuredContent).toBeUndefined();

    const invalidWrapper = await bridge.callTool("call_tool", {
      name: "click",
      args: { pid: 7, x: 1, y: 2 },
      unexpected: true
    }, undefined, bridgeContext("session-errors"));
    expect(textPayload(invalidWrapper)).toMatchObject({
      ok: false,
      errorCode: "INVALID_ARGS",
      data: { tool: "call_tool" }
    });

    const invalid = await bridge.callTool("call_tool", {
      name: "click",
      args: { pid: 0, x: 1, y: 2 }
    }, undefined, bridgeContext("session-errors"));
    expect(textPayload(invalid)).toMatchObject({
      ok: false,
      errorCode: "INVALID_ARGS",
      data: { tool: "click", validation_errors: [expect.objectContaining({ path: ["pid"] })] }
    });
    expect(provider.callRequests).toHaveLength(0);

    provider.result = { content: [{ type: "text", text: "driver rejected request" }], isError: true };
    const failed = await bridge.callTool("call_tool", {
      name: "click",
      args: JSON.stringify({ pid: 7, x: 1, y: 2 })
    }, undefined, bridgeContext("session-errors"));
    expect(textPayload(failed)).toEqual({
      ok: false,
      errorCode: "COMPUTER_DRIVER_ERROR",
      data: { message: "driver rejected request" }
    });
    expect(failed.structuredContent).toBeUndefined();

    const abort = new AbortController();
    abort.abort();
    const cancelled = await bridge.callTool("call_tool", {
      name: "click",
      args: { pid: 7, x: 1, y: 2 }
    }, abort.signal, bridgeContext("session-errors"));
    expect(textPayload(cancelled)).toMatchObject({ ok: false, errorCode: "REQUEST_CANCELLED" });
    expect(provider.callRequests).toHaveLength(1);
  });

  it("keeps actionable refusal codes and hints without publishing raw driver diagnostics", async () => {
    const click = computerPublicTool("click")!;
    const provider = new FakeComputerProvider([click]);
    const bridge = createBridge(provider);
    await bridge.prepare();
    const call = () => bridge.callTool("call_tool", { name: "click", args: { pid: 7, window_id: 8, x: 1, y: 2 } },
      undefined, bridgeContext("session-refusal"));
    provider.result = { isError: true, structuredContent: {
      code: "select_menu_would_raise_window", message: "Click refused", hint: "Try set_value",
      stderr: "private diagnostic", next_call: { tool: "launch_app", args: { name: "Something" } }
    } };
    expect(textPayload(await call())).toEqual({ ok: false, errorCode: "select_menu_would_raise_window",
      data: { message: "Click refused", hint: "Try set_value" } });
    provider.result = { isError: true, structuredContent: { reason: "window_not_on_screen",
      message: "Minimized", hint: "Raise the window", next_call: {
        tool: "bring_to_front", args: { pid: 77, window_id: 88, extra: "private diagnostic" } }
    } };
    expect(textPayload(await call())).toEqual({ ok: false, errorCode: "window_not_on_screen",
      data: { message: "Minimized", hint: "Raise the window",
        next_call: { tool: "bring_to_front", args: { pid: 7, window_id: 8 } } } });
  });

  it("exposes the actual action outcome and verification evidence alongside the original action data", async () => {
    const provider = new FakeComputerProvider(COMPUTER_PUBLIC_TOOLS);
    const bridge = createBridge(provider);
    try {
      await bridge.prepare();
      const call = () => bridge.callTool("call_tool", { name: "click", args: { pid: 7, window_id: 8, x: 1, y: 2 } },
        undefined, bridgeContext("session-checked"));
      const outcome = { status: "confirmed", next_step: "done" };
      const postcheck = { ok: true, tool: "verify_state", data: { status: "satisfied", stable: true } };
      provider.result = { structuredContent: { ok: true, outcome, postcheck, summary: "Sent" } };
      expect(textPayload(await call())).toMatchObject({ ok: true, tool: "click", outcome, postcheck,
        data: { summary: "Sent", outcome, postcheck } });
      provider.result = { isError: true, structuredContent: { ok: false, errorCode: "POSTCONDITION_UNVERIFIABLE",
        hint: "Read again", outcome: { status: "unknown", next_step: "fresh_state" }, postcheck: { ok: false, tool: "verify_state" }
      } };
      expect(textPayload(await call())).toMatchObject({ ok: false, tool: "click", errorCode: "POSTCONDITION_UNVERIFIABLE",
        outcome: { status: "unknown" }, data: { hint: "Read again" }, postcheck: { ok: false } });
    } finally { await bridge.close(); }
  });

  it("projects the current window snapshot id at the call envelope boundary", async () => {
    const state = computerPublicTool("get_window_state");
    if (state === undefined) throw new Error("Missing window state fixture.");
    const provider = new FakeComputerProvider([state]);
    provider.result = {
      structuredContent: { ok: true, snapshot_id: "snapshot-current", elements: [] },
      content: [{ type: "text", text: "ignored" }],
      isError: false
    };
    const bridge = createBridge(provider);
    await bridge.prepare();

    const result = await bridge.callTool("call_tool", {
      name: "get_window_state",
      args: { pid: 7, window_id: 2 }
    }, undefined, bridgeContext("session-snapshot"));

    expect(textPayload(result)).toEqual({
      ok: true,
      tool: "get_window_state",
      snapshot_id: "snapshot-current",
      data: { ok: true, snapshot_id: "snapshot-current", elements: [] }
    });
    expect(result.structuredContent).toBeUndefined();
  });

  it("freezes the discovered catalog for the provider generation", async () => {
    const mutableCatalog: ComputerToolDescriptor[] = [{
      name: "screen_inspect",
      description: "Original description",
      inputSchema: TOOL_SCHEMA,
      annotations: { readOnlyHint: true }
    }];
    const provider = new FakeComputerProvider(mutableCatalog);
    const bridge = createBridge(provider);
    await bridge.prepare();
    mutableCatalog[0] = {
      name: "screen_inspect",
      description: "Mutated description",
      inputSchema: TOOL_SCHEMA
    };
    mutableCatalog.push({ name: "late_tool", inputSchema: TOOL_SCHEMA });
    await bridge.prepare();

    const listed = textPayload(await bridge.callTool(
      "list_tools",
      {},
      undefined,
      bridgeContext("session-frozen")
    ));
    expect(listed["tools"]).toEqual([
      expect.objectContaining({ name: "screen_inspect", description: "Original description", readOnly: true })
    ]);
    expect(textPayload(await bridge.callTool("call_tool", {
      name: "late_tool",
      args: {}
    }, undefined, bridgeContext("session-frozen")))["errorCode"]).toBe("UNKNOWN_TOOL");
    expect(provider.listRequests).toHaveLength(1);
  });

  it("delivers a bounded visual preview and the original capture through the authenticated tool result", async () => {
    const provider = new FakeComputerProvider(COMPUTER_PUBLIC_TOOLS);
    const png = await sharp(randomBytes(512 * 512 * 3), { raw: { width: 512, height: 512, channels: 3 } }).png().toBuffer();
    const digest = createHash("sha256").update(png).digest("hex");
    provider.observationImage = png;
    provider.result = { structuredContent: { ok: true, outcome: { status: "unknown" },
      observation: { ok: true, snapshot_id: "ws-3-exact", data: { elements: [
        { element_index: 0, element_token: "ws-3-exact:0", access_token: "fixture-credential" },
        { element_index: 1, element_token: "unstamped-driver-token" },
        { element_index: 2, element_token: "ws-3-exact:2" }
      ] } } } };
    const originals: Uint8Array[] = [];
    const bridge = createBridge(provider, () => true, WORKSPACE_ROOT, {
      ingestBytes: async (bytes, options) => {
        originals.push(bytes);
        expect(options).toMatchObject({ mimeType: "image/png", fileName: "window-screenshot.png", expiresAt: expect.any(Number) });
        return { id: "original-screenshot", sha256: digest, byteLength: bytes.byteLength, mimeType: "image/png" };
      }
    });
    await bridge.prepare();
    const { router } = await routerFixture(value => value.replaceAll("ws-3-exact:2", "[REDACTED]"));
    router.registerBridgeToolProvider(bridge);
    const active = router.createPiBridgeSnapshot({ endpoint: "http://127.0.0.1:4318/internal/mcp", expectedPiGeneration: 7 });
    try {
      const result = await router.executeBridgeCall({
        authorization: `Bearer ${active.mcpBridge.token}`,
        requestId: "computer-observe-screenshot", generation: 7, sessionId: "session-7", targetId: "target-1",
        serverId: bridge.id, toolName: "call_tool",
        arguments: { name: "click", args: { pid: 7, window_id: 2, x: 1, y: 2, observe: { include_screenshot: true } } }
      });
      expect(originals).toEqual([png]);
      expect(textPayload(result)).toMatchObject({ ok: true, data: { outcome: { status: "unknown" } },
        observation: { ok: true, snapshot_id: "ws-3-exact", data: { elements: [
          { element_index: 0, element_token: "ws-3-exact:0", access_token: "[REDACTED]" },
          { element_index: 1, element_token: "[REDACTED]" },
          { element_index: 2, element_token: "[REDACTED]" }
        ] },
          screenshot: { artifact_id: "original-screenshot", mime_type: "image/png", width: 512, height: 512,
            preview: { width: expect.any(Number), height: expect.any(Number) } } } });
      expect(result).toMatchObject({ isError: false, content: [expect.objectContaining({ type: "image", mimeType: "image/jpeg" }), expect.anything()],
        details: { jokoMcpBridge: { format: 1, artifactOutputs: [{ blob: { id: "original-screenshot", sha256: digest, byteLength: png.byteLength } }] } } });
      const image = result.content[0] as { data: string };
      const inline = Buffer.from(image.data, "base64");
      expect(inline.byteLength).toBeLessThanOrEqual(80 * 1024);
      expect(await sharp(inline).metadata()).toMatchObject({ format: "jpeg" });
      expect(provider.callRequests.map(call => call.name)).toEqual(["click"]);
    } finally {
      active.revoke();
      await router.dispose();
      await bridge.close();
    }
  });

  it("renders a fresh window crop and maps clicks and drags only to that session and source", async () => {
    const observed = await sharp({ create: { width: 200, height: 100, channels: 3, background: "red" } }).png().toBuffer();
    const full = await sharp({ create: { width: 400, height: 200, channels: 3, background: "red" } })
      .composite([{ input: { create: { width: 80, height: 80, channels: 3, background: "blue" } }, left: 160, top: 60 }])
      .png().toBuffer();
    const resized = await sharp(full).resize(400, 250, { fit: "fill" }).png().toBuffer();
    const paths: string[] = [];
    const sent: { name: string; args: Readonly<Record<string, unknown>> }[] = [];
    const target = { pid: 7, window_id: 2 };
    const box = { ...target, x1: 80, x2: 120, y1: 30, y2: 70 };
    const click = { pid: 7, x: 56, y: 56, from_zoom: true };
    let pixels = full;
    let wrong = false;
    const provider = new ComputerToolProvider({
      platform: "linux", decorateCursor: false, connectionFactory: () => ({
        async connect() {}, async close() {},
        async listTools() {
          return { tools: [
            { name: "get_window_state", inputSchema: { properties: {
              pid: {}, window_id: {}, include_screenshot: {}, include_accessibility_tree: {},
              screenshot_out_file: {}, display_only: {}, max_image_dimension: {}
            } } },
            { name: "click", inputSchema: { properties: { pid: {}, window_id: {}, x: {}, y: {} }, additionalProperties: false } },
            { name: "drag", inputSchema: { properties: { pid: {}, window_id: {}, from_x: {}, from_y: {}, to_x: {}, to_y: {} },
              additionalProperties: false } }
          ] };
        },
        async callTool(name, args) {
          if (name === "end_session") return { structuredContent: { ok: true } };
          if (name === "get_window_state") {
            const file = args["screenshot_out_file"];
            if (typeof file === "string") {
              paths.push(file);
              if (args["display_only"]) expect(args).toMatchObject({
                ...target, max_image_dimension: 0, include_accessibility_tree: false, include_screenshot: true
              });
              writeFileSync(file, args["display_only"] ? pixels : observed);
            }
            return { structuredContent: {
              ...target, ok: true, ...(wrong ? { window_id: 99 } : {}),
              screenshot_width: 200, screenshot_height: 100, screenshot_file_path: file
            } };
          }
          sent.push({ name, args });
          return { structuredContent: { ok: true, effect: "confirmed" } };
        }
      })
    });
    const staged: Buffer[] = [];
    const bridge = createBridge(provider, () => true, WORKSPACE_ROOT, { ingestBytes: async (bytes, options) => {
      staged.push(Buffer.from(bytes));
      return { id: "image-" + staged.length, sha256: createHash("sha256").update(bytes).digest("hex"),
        byteLength: bytes.byteLength, mimeType: options?.mimeType ?? "application/octet-stream" };
    } });
    const call = (name: string, args: object, session = "one") =>
      bridge.callTool("call_tool", { name, args }, undefined, bridgeContext("session-" + session));
    const capture = () => call("get_window_state", { ...target, include_accessibility_tree: false });
    try {
      await bridge.prepare();
      expect(textPayload(await call("zoom", box))).toMatchObject({ errorCode: "screenshot_context_missing" });
      await expect(capture()).resolves.toMatchObject({ isError: false });
      expect(textPayload(await call("zoom", box, "two"))).toMatchObject({ errorCode: "screenshot_context_missing" });
      expect(textPayload(await call("zoom", { ...box, pid: 99 }))).toMatchObject({ errorCode: "screenshot_context_missing" });
      expect(textPayload(await call("zoom", { ...box, x2: 79 }))).toMatchObject({ errorCode: "INVALID_ARGS" });
      const zoom = await call("zoom", box);
      expect(textPayload(zoom)).toMatchObject({ ok: true, data: {
        width: 112, height: 112, screenshot: { artifact_id: "image-2", mime_type: "image/jpeg" }
      } });
      expect(zoom).toMatchObject({
        content: [{ type: "image", data: staged[1]!.toString("base64"), mimeType: "image/jpeg" }, expect.anything()],
        hostArtifacts: [{ label: "Window zoom", blob: { id: "image-2" } }]
      });
      expect(staged).toHaveLength(2);
      const { data, info } = await sharp(staged[1]).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      expect(data[0]).toBeGreaterThan(220);
      expect(data[(56 * info.width + 56) * info.channels + 2]).toBeGreaterThan(220);
      for (const invalid of [{ ...click, window_id: 3 }, { ...click, pid: 8 }, { ...click, x: 112 }]) {
        expect((await call("click", invalid)).isError).toBe(true);
      }
      expect(sent).toHaveLength(0);
      await expect(call("click", click)).resolves.toMatchObject({ isError: false });
      expect(sent).toEqual([{ name: "click", args: { ...target, x: 100, y: 50 } }]);
      await capture();
      expect(textPayload(await call("click", click))).toMatchObject({ errorCode: "zoom_context_missing" });
      await call("zoom", box);
      await expect(call("drag", { ...target, from_zoom: true, from_x: 0, from_y: 0, to_x: 100, to_y: 90 }))
        .resolves.toMatchObject({ isError: false });
      expect(sent[1]).toEqual({ name: "drag", args: { ...target, from_x: 72, from_y: 22, to_x: 122, to_y: 67 } });
      await capture();
      pixels = resized;
      expect(textPayload(await call("zoom", box))).toMatchObject({ errorCode: "screenshot_context_missing" });
      await capture();
      wrong = true;
      expect(textPayload(await call("zoom", box))).toMatchObject({ errorCode: "OBSERVATION_UNAVAILABLE" });
      expect(sent).toHaveLength(2);
      expect(paths.length).toBeGreaterThanOrEqual(7);
      expect(paths.every(path => !existsSync(path))).toBe(true);
    } finally { await bridge.close(); }
  });

  it("limits transformed zoom bytes, keeps native coordinates and stops on revoked ownership", async () => {
    const png = await sharp(randomBytes(1280 * 800 * 3), { raw: { width: 1280, height: 800, channels: 3 } }).png().toBuffer();
    const crop = { left: 0, top: 0, width: 1280, height: 800 };
    const guard = vi.fn();
    const jpeg = await renderWindowZoom(png, crop, 80 * 1024, guard);
    expect(jpeg.byteLength).toBeLessThanOrEqual(80 * 1024);
    expect((await sharp(jpeg).metadata()).width).toBeLessThan(1000);
    expect(guard.mock.calls.length).toBeGreaterThan(2);
    const original = await sharp(png).resize(111, 77).png().toBuffer();
    expect(await sharp(await renderWindowZoom(original, undefined, 80 * 1024, guard)).metadata())
      .toMatchObject({ width: 111, height: 77, format: "jpeg" });
    await expect(renderWindowZoom(original, undefined, 1, guard)).rejects.toThrow("inline image limit");
    guard.mockImplementationOnce(() => { throw new Error("revoked"); });
    await expect(renderWindowZoom(png, crop, 80 * 1024, guard)).rejects.toThrow("revoked");
  });

  it("publishes an owned screenshot-only window image without inventing a reusable snapshot", async () => {
    const provider = new FakeComputerProvider(COMPUTER_PUBLIC_TOOLS);
    const png = await sharp({ create: { width: 3, height: 2, channels: 3, background: "blue" } }).png().toBuffer();
    provider.observationImage = png;
    provider.result = { structuredContent: { pid: 7, window_id: 2, capture_id: "frame" } };
    const blob = { id: "visual", sha256: createHash("sha256").update(png).digest("hex"), byteLength: png.length, mimeType: "image/png" };
    const bridge = createBridge(provider, () => true, WORKSPACE_ROOT, { ingestBytes: async () => blob });
    try {
      await bridge.prepare();
      const visual = { pid: 7, window_id: 2, include_accessibility_tree: false };
      const result = await bridge.callTool("call_tool", { name: "get_window_state", args: visual }, undefined, bridgeContext("session-7"));
      expect(provider.callRequests.at(-1)?.arguments).toMatchObject({ ...visual, include_screenshot: true });
      expect(textPayload(result)).toEqual({ ok: true, tool: "get_window_state", data: {
        ...provider.result.structuredContent, screenshot: { artifact_id: blob.id, mime_type: "image/png", width: 3, height: 2 }
      } });
      expect(result).toMatchObject({ isError: false, content: [{ type: "image", mimeType: "image/png", data: png.toString("base64") }, expect.anything()],
        hostArtifacts: [{ blob }] });
      const invalid = await bridge.callTool("call_tool", {
        name: "get_window_state", args: { ...visual, include_screenshot: false }
      }, undefined, bridgeContext("session-7"));
      expect(textPayload(invalid)).toMatchObject({ ok: false, errorCode: "INVALID_ARGS" });
      expect(provider.callRequests).toHaveLength(1);
    } finally { await bridge.close(); }
  });

  it("delivers a direct window capture with its reusable snapshot and owned image artifact", async () => {
    const provider = new FakeComputerProvider(COMPUTER_PUBLIC_TOOLS);
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "black" } }).png().toBuffer();
    provider.observationImage = png;
    provider.result = { structuredContent: { ok: true, snapshot_id: "ws-1-direct" } };
    const blob = { id: "direct-window", sha256: createHash("sha256").update(png).digest("hex"), byteLength: png.length, mimeType: "image/png" };
    const ingestBytes = vi.fn(async () => blob);
    const bridge = createBridge(provider, () => true, WORKSPACE_ROOT, { ingestBytes });
    try {
      await bridge.prepare();
      const result = await bridge.callTool("call_tool", { name: "get_window_state", args: { pid: 7, window_id: 2 } }, undefined, bridgeContext("session-7"));
      expect(ingestBytes).toHaveBeenCalledExactlyOnceWith(png, expect.objectContaining({ mimeType: "image/png" }));
      expect(textPayload(result)).toMatchObject({ ok: true, snapshot_id: "ws-1-direct", data: {
        screenshot: { artifact_id: blob.id, mime_type: "image/png", width: 2, height: 2 }
      } });
      expect(result).toMatchObject({ isError: false, content: [{ type: "image", mimeType: "image/png", data: png.toString("base64") }, expect.anything()],
        hostArtifacts: [{ blob }] });
    } finally {
      await bridge.close();
    }
  });
});

class FakeComputerProvider {
  readonly openRequests: ComputerSessionFence[] = [];
  readonly listRequests: ComputerSessionFence[] = [];
  readonly callRequests: {
    readonly fence: ComputerSessionFence;
    readonly name: string;
    readonly arguments: Readonly<Record<string, unknown>>;
  }[] = [];
  readonly closeSessionRequests: ComputerSessionFence[] = [];
  readonly staleOnceFor = new Set<string>();
  readonly #generations = new Map<string, number>();
  result: ComputerToolCallResult = { content: [], isError: false };
  observationImage?: Uint8Array;
  closeAllCount = 0;

  constructor(readonly catalog: readonly ComputerToolDescriptor[]) {}

  async openSession(sessionId: string): Promise<ComputerSessionFence> {
    const generation = (this.#generations.get(sessionId) ?? 0) + 1;
    this.#generations.set(sessionId, generation);
    const fence = { sessionId, generation, token: `${sessionId}-${generation}` };
    this.openRequests.push(fence);
    return fence;
  }

  async listTools(fence: ComputerSessionFence): Promise<readonly ComputerToolDescriptor[]> {
    this.listRequests.push(fence);
    return this.catalog;
  }

  async callTool(
    fence: ComputerSessionFence,
    name: string,
    arguments_: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    context?: ComputerToolCallContext
  ): Promise<ComputerToolCallResult> {
    this.callRequests.push({ fence, name, arguments: arguments_ });
    if (this.staleOnceFor.delete(fence.sessionId)) {
      throw new ComputerToolProviderError("stale_session");
    }
    if (this.observationImage !== undefined) {
      await context?.prepareObservationImage?.(this.observationImage, () => {
        signal?.throwIfAborted();
        context.assertInputCurrent?.();
      });
    }
    return this.result;
  }

  async closeSession(fence: ComputerSessionFence): Promise<void> {
    this.closeSessionRequests.push(fence);
  }

  async closeProductSession(sessionId: string): Promise<void> {
    const fence = this.openRequests.findLast((entry) => entry.sessionId === sessionId);
    if (fence !== undefined) await this.closeSession(fence);
  }

  async closeAll(): Promise<void> {
    this.closeAllCount += 1;
  }
}

function createBridge(
  provider: FakeComputerProvider | ComputerToolProvider,
  enabledForNewSessions: () => boolean = () => true,
  workspaceRoot = WORKSPACE_ROOT,
  artifacts: Pick<McpResultArtifactStore, "ingestBytes"> = { ingestBytes: async () => { throw new Error("Unexpected screenshot."); } }
): ComputerToolBridgeProvider {
  return new ComputerToolBridgeProvider({
    provider: provider as unknown as ComputerToolProvider,
    store: new FakeStore(workspaceRoot) as unknown as OperationalStore,
    artifacts,
    enabledForNewSessions
  });
}

async function routerFixture(redactText = (value: string) => value): Promise<{ readonly router: McpRouter }> {
  const store = new FakeStore(WORKSPACE_ROOT);
  const credentials = { redactText } as unknown as CredentialManager;
  const router = new McpRouter({
    store: store as unknown as OperationalStore,
    credentials
  });
  await router.initialize();
  return { router };
}

class FakeStore {
  constructor(readonly workspaceRoot: string, readonly workerRoot?: string) {}

  findSetting(_scope: string, _owner: string, name: string) {
    if (name !== WORKER_WORKSPACE_BINDING_KEY || this.workerRoot === undefined) return undefined;
    return { value: { format: 1, targetId: "target-1", workspaceId: "worker", path: this.workerRoot,
      projectRoot: this.workspaceRoot, targetRoot: this.workspaceRoot } };
  }

  getTarget(targetId: string): unknown {
    if (targetId !== "target-1") throw new Error("Unknown target.");
    return { descriptor: { id: targetId, workspaceRoot: this.workspaceRoot, trusted: true } };
  }

  getSession(sessionId: string): unknown {
    const match = /^session-(\d+)$/u.exec(sessionId);
    if (!sessionId.startsWith("session-")) throw new Error("Unknown session.");
    return {
      descriptor: {
        id: sessionId,
        targetId: "target-1",
        binding: { generation: Number(match?.[1] ?? 1) }
      }
    };
  }

  findPendingSessionLifecycleCleanup(): undefined {
    return undefined;
  }
}

function bridgeContext(sessionId: string) {
  return { sessionId, targetId: "target-1", generation: 1 } as const;
}

function textPayload(result: { readonly content: readonly unknown[] }): Record<string, unknown> {
  const block = result.content.find((item) => (
    typeof item === "object"
    && item !== null
    && !Array.isArray(item)
    && (item as { readonly type?: unknown }).type === "text"
    && typeof (item as { readonly text?: unknown }).text === "string"
  )) as { readonly text: string } | undefined;
  if (block === undefined) throw new Error("Expected a text-only computer tool result.");
  const parsed: unknown = JSON.parse(block.text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object computer tool result.");
  }
  return parsed as Record<string, unknown>;
}
