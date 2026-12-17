import { describe, expect, it, vi } from "vitest";

import { ComputerToolProvider, type ComputerMcpConnection } from "./provider.js";
import {
  APP_CONTROL_DENIED_HINT,
  classifyUnavailableObservation,
  isAppControlDenied,
  isWindowIdentityFailure
} from "./recovery.js";

function createTestConnection(
  handler: (name: string, args: Readonly<Record<string, unknown>>) => Promise<Record<string, unknown>>
): ComputerMcpConnection {
  return {
    connect: vi.fn(async () => undefined),
    listTools: vi.fn(async () => ({
      tools: [
        { name: "list_windows", inputSchema: { type: "object", properties: { session: { type: "string" } } } },
        {
          name: "get_window_state",
          inputSchema: {
            type: "object",
            properties: {
              session: { type: "string" },
              pid: { type: "number" },
              window_id: { type: "number" },
              include_screenshot: { type: "boolean" }
            }
          }
        },
        {
          name: "click",
          inputSchema: {
            type: "object",
            properties: {
              session: { type: "string" },
              pid: { type: "number" },
              window_id: { type: "number" },
              x: { type: "number" },
              y: { type: "number" }
            }
          }
        }
      ]
    })),
    callTool: vi.fn(async (name, args) => handler(name, args)),
    close: vi.fn(async () => undefined)
  };
}

describe("Computer window rediscovery, app_control_not_allowed, and screen_locked diagnostics (D4-4B-C1)", () => {
  it("classifies window identity failures and kAXErrorAPIDisabled consistently", () => {
    expect(isWindowIdentityFailure({ code: "window_id_not_found" })).toBe(true);
    expect(isWindowIdentityFailure({ degraded_reason: "ax_window_unresolved:stale_ref" })).toBe(true);
    expect(isWindowIdentityFailure(new Error("ax_window_unresolved while reading window"))).toBe(true);
    expect(isWindowIdentityFailure({ code: "timeout" })).toBe(false);

    expect(isAppControlDenied(new Error("AXUIElement failed: kAXErrorAPIDisabled"))).toBe(true);
    expect(isAppControlDenied({ degraded_reason: "AXError -25211 denied" })).toBe(true);
    expect(APP_CONTROL_DENIED_HINT.toLowerCase()).not.toContain("cindy");
    expect(APP_CONTROL_DENIED_HINT).toContain("Joko");

    expect(classifyUnavailableObservation({
      screenLocked: true,
      appControlDenied: true
    }).reason).toBe("screen_locked");
  });

  it("rediscovers windows via list_windows on window_id_not_found and reports window_gone with candidates without auto-selecting", async () => {
    const connection = createTestConnection(async (name) => {
      if (name === "get_window_state") {
        return {
          structuredContent: {
            ok: false,
            code: "window_id_not_found",
            degraded: true,
            degraded_reason: "window_id_not_found"
          }
        };
      }
      if (name === "list_windows") {
        return {
          structuredContent: {
            ok: true,
            windows: [
              { pid: 42, window_id: 99, title: "Editor - Reloaded", app_name: "Code", bundle_id: "com.example.code", is_on_screen: true },
              { pid: 88, window_id: 120, title: "Other App", app_name: "Notes", is_on_screen: true }
            ]
          }
        };
      }
      return { structuredContent: { ok: true } };
    });

    const provider = new ComputerToolProvider({
      decorateCursor: false,
      connectionFactory: () => connection
    });
    const fence = await provider.openSession("sess-rediscover");
    const result = await provider.callTool(fence, "get_window_state", {
      pid: 42,
      window_id: 7,
      include_screenshot: false
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      ok: false,
      errorCode: "OBSERVATION_UNAVAILABLE",
      data: {
        reason: "window_gone",
        recovery: {
          requested_target: { pid: 42, window_id: 7 },
          target_selected: false,
          next_step: "get_window_state",
          candidates: [expect.objectContaining({ pid: 42, window_id: 99, title: "Editor - Reloaded" })]
        }
      }
    });
    await provider.closeAll();
  });

  it.each([
    'No window with window_id 721290 exists. Call `list_windows({"pid": 1916})` for candidates.',
    'window_id 721290 belongs to pid 80, not pid 1916. Call `list_windows({"pid": 1916})` to get this pid\'s own windows.'
  ])("rediscovers the original process exactly once after a Windows text failure: %s", async message => {
    const calls: string[] = [];
    const connection = createTestConnection(async name => {
      calls.push(name);
      if (name === "list_windows") return { structuredContent: { windows: [
        { pid: 80, window_id: 721290, is_on_screen: false },
        { pid: 1916, window_id: 990, title: "Current window" }
      ] } };
      return { isError: true, content: [{ type: "text", text: message }] };
    });
    const provider = new ComputerToolProvider({ platform: "win32", decorateCursor: false, connectionFactory: () => connection });
    try {
      const fence = await provider.openSession("original-windows-process");
      const result = await provider.callTool(fence, "get_window_state", { pid: 1916, window_id: 721290, include_screenshot: false });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ errorCode: "OBSERVATION_UNAVAILABLE", data: {
        reason: "window_gone", data: { message }, recovery: { target_selected: false,
          candidates: [{ pid: 1916, window_id: 990, title: "Current window" }] }
      } });
      expect(calls).toEqual(["get_window_state", "list_windows"]);
    } finally { await provider.closeAll(); }
  });

  it("classifies rediscovered off-screen window as window_not_on_screen with bring_to_front next_call", async () => {
    const connection = createTestConnection(async (name) => {
      if (name === "get_window_state") {
        return {
          structuredContent: {
            ok: false,
            degraded: true,
            degraded_reason: "ax_window_unresolved:minimized"
          }
        };
      }
      if (name === "list_windows") {
        return {
          structuredContent: {
            ok: true,
            windows: [{ pid: 42, window_id: 7, title: "Editor", app_name: "Code", is_on_screen: false }]
          }
        };
      }
      return { structuredContent: { ok: true } };
    });

    const provider = new ComputerToolProvider({
      decorateCursor: false,
      connectionFactory: () => connection
    });
    const fence = await provider.openSession("sess-offscreen");
    const result = await provider.callTool(fence, "get_window_state", {
      pid: 42,
      window_id: 7,
      include_screenshot: false
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      ok: false,
      errorCode: "OBSERVATION_UNAVAILABLE",
      data: {
        reason: "window_not_on_screen",
        next_call: { tool: "bring_to_front", args: { pid: 42, window_id: 7 } }
      }
    });
    await provider.closeAll();
  });

  it("reports app_control_not_allowed on kAXErrorAPIDisabled without looping list_windows", async () => {
    const connection = createTestConnection(async (name) => {
      if (name === "click") {
        return {
          structuredContent: {
            ok: false,
            error: "AXUIElementCopyAttributeValue failed with kAXErrorAPIDisabled"
          }
        };
      }
      return { structuredContent: { ok: true } };
    });

    const provider = new ComputerToolProvider({
      decorateCursor: false,
      connectionFactory: () => connection
    });
    const fence = await provider.openSession("sess-ax-disabled");
    const result = await provider.callTool(fence, "click", { pid: 42, window_id: 7, x: 10, y: 10 });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      ok: false,
      errorCode: "OBSERVATION_UNAVAILABLE",
      data: {
        reason: "app_control_not_allowed",
        next_step: "check_permissions"
      }
    });
    expect(connection.callTool).toHaveBeenCalledTimes(1);
    await provider.closeAll();
  });

  it("reports screen_locked before rediscovery when the desktop screen is locked", async () => {
    const connection = createTestConnection(async () => ({
      structuredContent: { ok: false, degraded: true, degraded_reason: "window_id_not_found" }
    }));

    const provider = new ComputerToolProvider({
      decorateCursor: false,
      isScreenLocked: () => true,
      connectionFactory: () => connection
    });
    const fence = await provider.openSession("sess-locked");
    const result = await provider.callTool(fence, "get_window_state", {
      pid: 42,
      window_id: 7,
      include_screenshot: false
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      ok: false,
      errorCode: "OBSERVATION_UNAVAILABLE",
      data: {
        reason: "screen_locked"
      }
    });
    expect(connection.callTool).toHaveBeenCalledTimes(1);
    await provider.closeAll();
  });
});
