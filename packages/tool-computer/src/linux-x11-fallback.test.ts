import { describe, expect, it, vi } from "vitest";

import {
  callLinuxX11ComputerFallback,
  isLinuxX11EwmhSession,
  LINUX_X11_EWMH_FALLBACK_SOURCE,
  LINUX_X11_EWMH_PYTHON_PATH,
  parseLinuxX11EwmhSnapshot,
  parseWmctrlWindowsOutput
} from "./linux-x11-fallback.js";
import type { ComputerCommandRequest, ComputerCommandRunner } from "./process-runner.js";
import { ComputerToolProvider, type ComputerMcpConnection } from "./provider.js";
import { ComputerRuntime } from "./runtime.js";

const EWMH_SNAPSHOT = JSON.stringify({
  Processes: [
    {
      ProcessId: 401,
      ParentProcessId: 100,
      Name: "code",
      CommandLine: "/usr/share/code/code /home/ada/project",
      ExecutablePath: "/usr/share/code/code",
      Cwd: "/home/ada/project"
    },
    {
      ProcessId: 402,
      ParentProcessId: 100,
      Name: "firefox",
      CommandLine: "/usr/bin/firefox",
      ExecutablePath: "/usr/bin/firefox",
      Cwd: "/home/ada"
    }
  ],
  Windows: [
    {
      WindowId: 1001,
      ProcessId: 401,
      ClientMachine: "workstation",
      RemoteClient: false,
      Title: "project - Visual Studio Code",
      WmClass: "code.Code",
      Left: 10,
      Top: 20,
      Width: 1200,
      Height: 800,
      ZIndex: 1,
      IsVisible: true,
      IsIconic: false,
      IsOnScreen: true
    },
    {
      WindowId: 1002,
      ProcessId: 402,
      ClientMachine: "workstation",
      RemoteClient: false,
      Title: "Docs - Firefox",
      WmClass: "Navigator.firefox",
      Left: 0,
      Top: 0,
      Width: 900,
      Height: 700,
      ZIndex: 0,
      IsVisible: true,
      IsIconic: true,
      IsOnScreen: false
    },
    {
      WindowId: 1003,
      ProcessId: null,
      ClientMachine: "remote-x11-host",
      RemoteClient: true,
      Title: "Forwarded XTerm",
      WmClass: "xterm.XTerm",
      Left: 40,
      Top: 40,
      Width: 640,
      Height: 480,
      ZIndex: 2,
      IsVisible: true,
      IsIconic: false,
      IsOnScreen: true
    }
  ],
  Truncated: false,
  TotalWindowCount: 3
});

describe("Linux X11 EWMH / wmctrl degraded computer fallback (D4-4B-C3)", () => {
  it("accepts only local Linux X11 sessions and rejects Wayland or remote displays", () => {
    expect(isLinuxX11EwmhSession("linux", { DISPLAY: ":0" })).toBe(true);
    expect(isLinuxX11EwmhSession("linux", { DISPLAY: ":12.0", XDG_SESSION_TYPE: "x11" })).toBe(true);
    expect(isLinuxX11EwmhSession("linux", { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" })).toBe(false);
    expect(isLinuxX11EwmhSession("linux", { DISPLAY: ":0", XDG_SESSION_TYPE: "wayland" })).toBe(false);
    expect(isLinuxX11EwmhSession("linux", { DISPLAY: "192.168.1.5:0" })).toBe(false);
    expect(isLinuxX11EwmhSession("darwin", { DISPLAY: ":0" })).toBe(false);
    expect(isLinuxX11EwmhSession("win32", { DISPLAY: ":0" })).toBe(false);
  });

  it("parses EWMH JSON snapshots preserving local PID ownership and isolating remote X11 clients", () => {
    const parsed = parseLinuxX11EwmhSnapshot(EWMH_SNAPSHOT);
    expect(parsed.windows).toHaveLength(3);
    expect(parsed.windows[0]).toMatchObject({
      window_id: 1001,
      pid: 401,
      app_name: "code",
      source: LINUX_X11_EWMH_FALLBACK_SOURCE,
      accessibility_unavailable: true,
      is_on_screen: true
    });
    expect(parsed.windows[2]).toMatchObject({
      window_id: 1003,
      remote_client: true,
      client_machine: "remote-x11-host",
      app_name: "XTerm"
    });
    expect(parsed.windows[2]!.pid).toBeUndefined();
  });

  it("falls back to wmctrl -lpGx when Python EWMH inspection fails", async () => {
    const wmctrlOutput = [
      "0x04000003  0 401   10   20 1200  800 code.Code workstation project - Visual Studio Code",
      "0x04000004  0 402    0    0  900  700 Navigator.firefox workstation Docs - Firefox"
    ].join("\n");
    expect(parseWmctrlWindowsOutput(wmctrlOutput).windows).toHaveLength(2);

    const run = vi.fn(async (req: ComputerCommandRequest) => {
      if (req.command === LINUX_X11_EWMH_PYTHON_PATH) {
        return { stdout: "", stderr: "libX11 missing", stdoutTruncated: false, stderrTruncated: false, exitCode: 1, signal: null };
      }
      return { stdout: wmctrlOutput, stderr: "", stdoutTruncated: false, stderrTruncated: false, exitCode: 0, signal: null };
    });
    const runner: ComputerCommandRunner = { run };

    const result = await callLinuxX11ComputerFallback(
      runner,
      "list_windows",
      { process_name: "code" },
      { platform: "linux", environment: { DISPLAY: ":0" } }
    );
    expect(result).toMatchObject({
      ok: true,
      source: LINUX_X11_EWMH_FALLBACK_SOURCE,
      degraded: true,
      accessibility_unavailable: true,
      windows: [expect.objectContaining({ window_id: 0x04000003, pid: 401 })]
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]![0].command).toBe("wmctrl");
  });

  it("triggers Linux X11 fallback from ComputerToolProvider on list_windows and list_apps timeouts and skips Wayland", async () => {
    const run = vi.fn(async (req: ComputerCommandRequest) => {
      if (req.command === LINUX_X11_EWMH_PYTHON_PATH) {
        return { stdout: EWMH_SNAPSHOT, stderr: "", stdoutTruncated: false, stderrTruncated: false, exitCode: 0, signal: null };
      }
      return { stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, exitCode: 1, signal: null };
    });

    const createConnection = (): ComputerMcpConnection => ({
      connect: vi.fn(async () => undefined),
      listTools: vi.fn(async () => ({
        tools: [
          { name: "list_windows", inputSchema: { type: "object", properties: { session: { type: "string" }, query: { type: "string" }, workspace_root: { type: "string" }, on_screen_only: { type: "boolean" } } } },
          { name: "list_apps", inputSchema: { type: "object", properties: { session: { type: "string" } } } }
        ]
      })),
      callTool: vi.fn(async () => {
        throw new Error("cua-driver request timed out after 10000ms");
      }),
      close: vi.fn(async () => undefined)
    });

    const x11Runtime = new ComputerRuntime({
      platform: "linux",
      environment: { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" },
      runner: { run }
    });
    const x11Provider = new ComputerToolProvider({
      runtime: x11Runtime,
      platform: "linux",
      environment: { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" },
      connectionFactory: createConnection
    });
    const session = await x11Provider.openSession("sess-x11");

    const winResult = await x11Provider.callTool(session, "list_windows", {
      workspace_root: "/home/ada/project",
      on_screen_only: true
    });
    expect(winResult.isError).not.toBe(true);
    expect(winResult.structuredContent).toMatchObject({
      ok: true,
      source: LINUX_X11_EWMH_FALLBACK_SOURCE,
      degraded: true,
      accessibility_unavailable: true,
      windows: [expect.objectContaining({ window_id: 1001, pid: 401 })]
    });

    const appSession = await x11Provider.openSession("sess-x11-apps");
    const appResult = await x11Provider.callTool(appSession, "list_apps", {});
    expect(appResult.isError).not.toBe(true);
    expect(appResult.structuredContent).toMatchObject({
      ok: true,
      source: LINUX_X11_EWMH_FALLBACK_SOURCE,
      degraded: true,
      apps: [
        expect.objectContaining({ pid: 401, name: "code", window_count: 1 }),
        expect.objectContaining({ pid: 402, name: "firefox", window_count: 1 })
      ]
    });
    await x11Provider.closeAll();

    const waylandRuntime = new ComputerRuntime({
      platform: "linux",
      environment: { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" },
      runner: { run }
    });
    const waylandProvider = new ComputerToolProvider({
      runtime: waylandRuntime,
      platform: "linux",
      environment: { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" },
      connectionFactory: createConnection
    });
    const waylandSession = await waylandProvider.openSession("sess-wayland");
    await expect(waylandProvider.callTool(waylandSession, "list_windows", {})).rejects.toThrow();
    await waylandProvider.closeAll();
  });
});
