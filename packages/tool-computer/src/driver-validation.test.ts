import { describe, expect, it, vi } from "vitest";

import type { ComputerCommandRunner } from "./process-runner.js";
import { ComputerToolProvider, type ComputerMcpConnection } from "./provider.js";
import { ComputerRuntime } from "./runtime.js";

describe("Computer D4-4B-C4: outputSchema validation, fullscreen input fence, macOS drag default, and source.attribution", () => {
  it("validates driver structuredContent against advertised outputSchema for read-only and mutating tools", async () => {
    const connection: ComputerMcpConnection = {
      connect: vi.fn(async () => undefined),
      listTools: vi.fn(async () => ({
        tools: [
          {
            name: "list_apps",
            inputSchema: { type: "object", properties: { session: { type: "string" } } },
            outputSchema: {
              type: "object",
              properties: { apps: { type: "array" } },
              required: ["apps"]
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
            },
            outputSchema: {
              type: "object",
              properties: { ok: { type: "boolean" } },
              required: ["ok"]
            }
          }
        ]
      })),
      callTool: vi.fn(async (name) => {
        if (name === "list_apps") {
          return { structuredContent: { apps: "not-an-array" } };
        }
        return { content: [{ type: "text", text: "missing structured content" }] };
      }),
      close: vi.fn(async () => undefined)
    };

    const provider = new ComputerToolProvider({
      decorateCursor: false,
      connectionFactory: () => connection
    });
    const fence = await provider.openSession("sess-output-schema");

    const readRes = await provider.callTool(fence, "list_apps", {});
    expect(readRes.isError).toBe(true);
    expect(readRes.structuredContent).toMatchObject({
      ok: false,
      errorCode: "DRIVER_OUTPUT_SCHEMA_MISMATCH"
    });
    expect((readRes.structuredContent?.["data"] as Record<string, unknown>)?.["outcome"]).toBeUndefined();

    const writeRes = await provider.callTool(fence, "click", { pid: 10, window_id: 2, x: 5, y: 5 });
    expect(writeRes.isError).toBe(true);
    expect(writeRes.structuredContent).toMatchObject({
      ok: false,
      errorCode: "DRIVER_OUTPUT_SCHEMA_MISMATCH",
      data: { outcome: { status: "unknown", next_step: "fresh_state" } }
    });
    await provider.closeAll();
  });

  it("blocks desktop pointer input when physical input occurred after get_desktop_state capture started", async () => {
    let nowMs = 100_000;
    let systemIdleMs: number | undefined = 10_000;
    const callTool = vi.fn(async (name: string) => {
      if (name === "get_desktop_state") {
        nowMs += 500;
        return {
          structuredContent: {
            ok: true,
            capture_id: "drv-cap-1",
            width: 1920,
            height: 1080,
            image_width: 1920,
            image_height: 1080,
            screenshot_frame_valid: true
          }
        };
      }
      return { structuredContent: { ok: true, effect: "confirmed" } };
    });

    const connection: ComputerMcpConnection = {
      connect: vi.fn(async () => undefined),
      listTools: vi.fn(async () => ({
        tools: [
          {
            name: "get_desktop_state",
            inputSchema: { type: "object", properties: { session: { type: "string" }, screenshot_out_file: { type: "string" } } }
          },
          {
            name: "click",
            inputSchema: {
              type: "object",
              properties: {
                session: { type: "string" },
                target: { type: "object" },
                capture_id: { type: "string" },
                x: { type: "number" },
                y: { type: "number" }
              }
            }
          }
        ]
      })),
      callTool,
      close: vi.fn(async () => undefined)
    };

    const provider = new ComputerToolProvider({
      decorateCursor: false,
      now: () => nowMs,
      getSystemIdleTimeMs: async () => systemIdleMs,
      connectionFactory: () => connection
    });
    const fence = await provider.openSession("sess-desktop-fence");
    const cap = await provider.callTool(fence, "get_desktop_state", { screenshot_out_file: "/tmp/unused.png" });
    expect(cap.isError).not.toBe(true);
    const captureId = (cap.structuredContent as { capture_id: string }).capture_id;

    // The host can disappear after capture. Missing telemetry cannot prove that the user stayed idle.
    systemIdleMs = undefined;
    await expect(provider.callTool(fence, "click", {
      target: { kind: "desktop", display_id: "primary" },
      delivery_mode: "foreground", capture_id: captureId, x: 100, y: 100
    })).resolves.toMatchObject({ isError: true, structuredContent: { errorCode: "USER_INPUT_ACTIVE", data: { idle_ms: null } } });
    expect(callTool.mock.calls.filter(([toolName]) => toolName === "click")).toHaveLength(0);

    // Advance 10s; user moved the mouse 4s ago (idle > 3s, BUT AFTER captureStartedAt = 100_000!).
    nowMs = 110_000;
    systemIdleMs = 4_000; // last input at 106_000 > captureStartedAt 100_000
    const blocked = await provider.callTool(fence, "click", {
      target: { kind: "desktop", display_id: "primary" },
      delivery_mode: "foreground",
      capture_id: captureId,
      x: 100,
      y: 100
    });
    expect(blocked.isError).toBe(true);
    expect(blocked.structuredContent).toMatchObject({
      ok: false,
      errorCode: "STALE_DESKTOP_CAPTURE",
      data: { reason: "physical_input_since_capture" }
    });
    expect(callTool.mock.calls.filter(([toolName]) => toolName === "click")).toHaveLength(0);

    // Re-capture at 110_000, advance 1s with idle = 15s (last input at 96_000 < 110_000) -> allowed!
    const cap2 = await provider.callTool(fence, "get_desktop_state", { screenshot_out_file: "/tmp/unused2.png" });
    const captureId2 = (cap2.structuredContent as { capture_id: string }).capture_id;
    nowMs = 111_000;
    systemIdleMs = 15_000;
    const allowed = await provider.callTool(fence, "click", {
      target: { kind: "desktop", display_id: "primary" },
      delivery_mode: "foreground",
      capture_id: captureId2,
      x: 100,
      y: 100
    });
    expect(allowed.isError).not.toBe(true);
    expect(callTool.mock.calls.filter(([toolName]) => toolName === "click")).toHaveLength(1);
    await provider.closeAll();
  });

  it("defaults drag delivery_mode to background on macOS when omitted and supported by the driver schema", async () => {
    const dispatchedArgs: Array<Readonly<Record<string, unknown>>> = [];
    const connection: ComputerMcpConnection = {
      connect: vi.fn(async () => undefined),
      listTools: vi.fn(async () => ({
        tools: [
          {
            name: "drag",
            inputSchema: {
              type: "object",
              properties: {
                session: { type: "string" },
                pid: { type: "number" },
                window_id: { type: "number" },
                from_x: { type: "number" },
                from_y: { type: "number" },
                to_x: { type: "number" },
                to_y: { type: "number" },
                delivery_mode: { type: "string" }
              }
            }
          }
        ]
      })),
      callTool: vi.fn(async (_name, args) => {
        dispatchedArgs.push(args);
        return { structuredContent: { ok: true, effect: "confirmed" } };
      }),
      close: vi.fn(async () => undefined)
    };

    const macProvider = new ComputerToolProvider({
      platform: "darwin",
      decorateCursor: false,
      connectionFactory: () => connection
    });
    const macFence = await macProvider.openSession("sess-mac-drag");
    const res = await macProvider.callTool(macFence, "drag", {
      pid: 42,
      window_id: 7,
      from_x: 10,
      from_y: 10,
      to_x: 50,
      to_y: 50
    });
    expect(res.isError).not.toBe(true);
    expect(dispatchedArgs[0]?.["delivery_mode"]).toBe("background");
    await macProvider.closeAll();
  });

  it("checks macOS screen recording source.attribution and surfaces stale-grant / non-driver attribution reasons", async () => {
    const makeRunner = (permJson: Record<string, unknown>): ComputerCommandRunner => ({
      run: vi.fn(async (req) => {
        const joined = (req.arguments ?? []).join(" ");
        if (joined === "--version") {
          return { stdout: "cua-driver 0.14.3\n", stderr: "", stdoutTruncated: false, stderrTruncated: false, exitCode: 0, signal: null };
        }
        if (joined === "status") {
          return { stdout: "status: running\npid: 77\n", stderr: "", stdoutTruncated: false, stderrTruncated: false, exitCode: 0, signal: null };
        }
        return { stdout: JSON.stringify(permJson), stderr: "", stdoutTruncated: false, stderrTruncated: false, exitCode: 0, signal: null };
      })
    });

    const foreignRuntime = new ComputerRuntime({
      platform: "darwin",
      runner: makeRunner({
        ok: true,
        accessibility: true,
        screen_recording: true,
        screen_recording_capturable: true,
        source: { attribution: "launching-app" }
      })
    });
    const foreignStatus = await foreignRuntime.status();
    expect(foreignStatus.permissions).toMatchObject({
      status: "missing",
      source: "launching-app",
      reason: expect.stringContaining("launching app")
    });

    const staleRuntime = new ComputerRuntime({
      platform: "darwin",
      runner: makeRunner({
        ok: true,
        accessibility: true,
        screen_recording: true,
        screen_recording_capturable: false,
        source: { attribution: "driver-daemon" }
      })
    });
    const staleStatus = await staleRuntime.status();
    expect(staleStatus.permissions).toMatchObject({
      status: "missing",
      source: "driver-daemon",
      reason: expect.stringContaining("stale grant")
    });

    const validRuntime = new ComputerRuntime({
      platform: "darwin",
      runner: makeRunner({
        ok: true,
        accessibility: true,
        screen_recording: true,
        screen_recording_capturable: true,
        source: { attribution: "driver-daemon" }
      })
    });
    const validStatus = await validRuntime.status();
    expect(validStatus.permissions).toMatchObject({
      status: "granted",
      source: "driver-daemon"
    });
    expect(validStatus.permissions.reason).toBeUndefined();
  });
});
