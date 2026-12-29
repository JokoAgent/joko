import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { hostname } from "node:os";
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

const timedOutEnumeration = () => vi.fn(async (name: string, _args: Readonly<Record<string, unknown>>) => {
  if (name === "end_session") return { content: [] };
  throw new Error("driver request timed out after 45000ms");
});

function expectRetiredEnumerations(calls: ReturnType<typeof timedOutEnumeration>["mock"]["calls"], both: boolean) {
  expect(calls.map(([name]) => name)).toEqual(both
    ? ["list_windows", "end_session", "list_apps", "end_session"]
    : ["list_windows", "end_session"]);
  for (let index = 0; index < calls.length; index += 2) {
    const session = calls[index]![1]["session"];
    expect(session).toEqual(expect.any(String));
    expect(calls[index + 1]![1]).toEqual({ session });
  }
  if (both) expect(calls[0]![1]["session"]).not.toBe(calls[2]![1]["session"]);
}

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

  it("filters by a bounded workspace path and searches only public X11 process values", async () => {
    const snapshot = JSON.parse(EWMH_SNAPSHOT);
    snapshot.Processes[1].CommandLine = "/usr/bin/firefox --profile=/home/ada/project-extra --token topsecret";
    const run = vi.fn(async () => ({
      stdout: JSON.stringify(snapshot), stderr: "", stdoutTruncated: false, stderrTruncated: false, exitCode: 0, signal: null
    }));
    const windows = (args: Record<string, unknown>) => callLinuxX11ComputerFallback({ run }, "list_windows", args,
      { platform: "linux", environment: { DISPLAY: ":0" } });
    expect(await windows({ workspace_root: "/home/ada/project" })).toMatchObject({ windows: [{ pid: 401 }] });
    expect(await windows({ workspace_root: "/home/ada/project-extra" })).toMatchObject({ windows: [{ pid: 402 }] });
    expect(await windows({ query: "1002" })).toMatchObject({ windows: [{ pid: 402 }] });
    expect(await windows({ process_name: "profile" })).toMatchObject({ windows: [{ pid: 402 }] });
    expect(await windows({ query: "topsecret" })).toMatchObject({ windows: [] });
    expect(JSON.stringify(await windows({}))).not.toContain("topsecret");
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

  it.runIf(process.env["JOKO_TEST_X11_ENUMERATION"] === "1")("enumerates an owned X11 window and process after a single driver timeout per request", async () => {
    expect(isLinuxX11EwmhSession()).toBe(true);
    const title = `Joko enumeration ${process.pid}`;
    const child = spawn("xmessage", ["-title", title, "-timeout", "25", "Window enumeration"], { stdio: "ignore" });
    await once(child, "spawn");
    const closed = once(child, "close");
    const timeout = timedOutEnumeration();
    const provider = new ComputerToolProvider({
      connectionFactory: () => ({
        async connect() {},
        async listTools() { return { tools: ["list_windows", "list_apps"].map(name => ({
          name, inputSchema: { type: "object", properties: { session: { type: "string" } } }
        })) }; },
        callTool: timeout, async close() {}
      })
    });
    try {
      // Xt clients do not consistently publish their PID. Supply the actual child identity on this private X server.
      await vi.waitFor(() => {
        // xprop treats -set as a terminal action. Write and read back both properties on the same window.
        for (const [atom, format, value] of [["_NET_WM_PID", "32c", String(child.pid)], ["WM_CLIENT_MACHINE", "8s", hostname()]] as const) {
          execFileSync("xprop", ["-name", title, "-f", atom, format, "-set", atom, value], { stdio: "pipe" });
        }
        const properties = execFileSync("xprop", ["-name", title, "WM_STATE", "_NET_WM_PID", "WM_CLIENT_MACHINE"], { encoding: "utf8" });
        expect(properties).toContain("Normal");
        expect(properties).toContain(`_NET_WM_PID(CARDINAL) = ${child.pid}`);
        expect(properties).toContain(`WM_CLIENT_MACHINE(STRING) = "${hostname()}"`);
      }, { timeout: 5000 });
      const session = await provider.openSession("x11-enumeration");
      const window = await provider.callTool(session, "list_windows", {});
      expect(window.structuredContent).toMatchObject({
        ok: true, source: LINUX_X11_EWMH_FALLBACK_SOURCE, degraded: true, accessibility_unavailable: true,
        windows: [expect.objectContaining({ pid: child.pid, title, is_on_screen: true })]
      });
      expectRetiredEnumerations(timeout.mock.calls, false);
      expect(() => provider.callTool(session, "list_apps", {})).toThrow(expect.objectContaining({ code: "stale_session" }));
      const next = await provider.openSession("x11-enumeration");
      const apps = await provider.callTool(next, "list_apps", {});
      expect(apps.structuredContent).toMatchObject({
        ok: true, source: LINUX_X11_EWMH_FALLBACK_SOURCE, degraded: true, accessibility_unavailable: true,
        apps: [expect.objectContaining({ pid: child.pid, name: "xmessage", windows: [expect.objectContaining({ title })] })]
      });
      expectRetiredEnumerations(timeout.mock.calls, true);
    } finally {
      child.kill();
      await closed;
      await provider.closeAll();
    }
  }, 20_000);

  it("triggers Linux X11 fallback from ComputerToolProvider on list_windows and list_apps timeouts and skips Wayland", async () => {
    const run = vi.fn(async (req: ComputerCommandRequest) => {
      if (req.command === LINUX_X11_EWMH_PYTHON_PATH) {
        return { stdout: EWMH_SNAPSHOT, stderr: "", stdoutTruncated: false, stderrTruncated: false, exitCode: 0, signal: null };
      }
      return { stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, exitCode: 1, signal: null };
    });

    const timeout = timedOutEnumeration();
    const createConnection = (): ComputerMcpConnection => ({
      connect: vi.fn(async () => undefined),
      listTools: vi.fn(async () => ({
        tools: [
          { name: "list_windows", inputSchema: { type: "object", properties: { session: { type: "string" }, query: { type: "string" }, workspace_root: { type: "string" }, on_screen_only: { type: "boolean" } } } },
          { name: "list_apps", inputSchema: { type: "object", properties: { session: { type: "string" } } } }
        ]
      })),
      callTool: timeout,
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

    expectRetiredEnumerations(timeout.mock.calls, false);
    expect(() => x11Provider.callTool(session, "list_apps", {})).toThrow(expect.objectContaining({ code: "stale_session" }));
    const appSession = await x11Provider.openSession("sess-x11");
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
    expectRetiredEnumerations(timeout.mock.calls, true);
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
