import { EventEmitter } from "node:events";
import { win32 } from "node:path";
import { PassThrough } from "node:stream";
import { runInNewContext } from "node:vm";
import { DEVICE_PEER_RUNTIME_EXECUTABLES } from "@joko/device-peer";
import { RemoteSshError, type RemoteProcessHandle, type RemoteSshTransportLease, type RemoteTerminalHandle } from "@joko/remote-ssh";
import { describe, expect, it, vi } from "vitest";
import { DevicePeerExecutionError } from "./device-peer-capability-ports.js";
import { RemoteExecutionUnavailableError, type RemoteExecutionRouter } from "./remote-execution-router.js";
import { RemoteTerminalRuntimeResolver } from "./remote-terminal-runtime.js";

const binding = { kind: "ssh" as const, hostTargetId: "remote-target", hostId: "host-one", workspaceRoot: "/work/project" };
const scope = { sessionId: "remote-task", targetId: "remote-target", remoteWorkspace: binding, workspaceRoot: "/work/project" };

describe("remote terminal connection and workspace authority", () => {
  it("uses one remote lease for the user's shell catalog, canonical directory and PTY without forwarding local environment", async () => {
    const f = fixture();
    const signal = new AbortController().signal;
    const runtime = await f.resolver.resolve(scope, signal);
    const shells = await runtime.discoverShells();
    expect(shells).toEqual([
      { id: "/usr/bin/zsh", label: "zsh", executable: "/usr/bin/zsh", args: ["-i"], isDefault: true },
      { id: "/bin/sh", label: "sh", executable: "/bin/sh", args: ["-i"], isDefault: false }
    ]);
    expect(await runtime.canonicalDirectory(scope.workspaceRoot, "src")).toBe("/work/project/src");
    expect(await runtime.spawn(shells[0]!, { cwd: "/work/project/src", cols: 90, rows: 30 }, signal)).toBe(f.pty);
    expect(f.terminal).toHaveBeenCalledExactlyOnceWith(binding, signal);
    expect(f.openTerminal).toHaveBeenCalledExactlyOnceWith({ executable: "/usr/bin/zsh", args: ["-i"], cwd: "/work/project/src", cols: 90, rows: 30, signal });
    expect(f.openProcess.mock.calls[0]![0]).toMatchObject({ executable: "/bin/sh", cwd: "/work/project" });
    expect(f.openProcess.mock.calls[0]![0]).not.toHaveProperty("env");
  });

  it("probes Windows shells through the peer's installed runtime and opens only the absolute selected shell", async () => {
    const f = fixture("win32");
    const workspaceRoot = "C:\\work\\project";
    const remoteWorkspace = { kind: "device_peer" as const, controllerDeviceId: "controller", targetDeviceId: "peer", workspaceRoot };
    const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
    const cmd = "C:\\Windows\\System32\\cmd.exe";
    const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
    const wsl = "C:\\Windows\\System32\\wsl.exe";
    f.setOutput([cmd, pwsh, gitBash, wsl].join("\n") + "\n");
    const runtime = await f.resolver.resolve({ ...scope, workspaceRoot, remoteWorkspace });
    const shells = await runtime.discoverShells();
    expect(shells).toEqual([
      { id: "cmd", label: "Command Prompt", executable: cmd, args: ["/d"], isDefault: true },
      { id: "pwsh", label: "PowerShell", executable: pwsh, args: ["-NoLogo"], isDefault: false },
      { id: "gitbash", label: "Git Bash", executable: gitBash, args: ["--login", "-i"], isDefault: false },
      { id: "wsl", label: "WSL", executable: wsl, args: [], isDefault: false }
    ]);
    expect(f.openProcess).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ executable: DEVICE_PEER_RUNTIME_EXECUTABLES.node,
      args: ["-e", expect.any(String)], cwd: workspaceRoot, env: { NODE_OPTIONS: "" } }));
    expect(f.openTerminal).not.toHaveBeenCalled();
    await runtime.spawn(shells[0]!, { cwd: workspaceRoot, cols: 80, rows: 24 });
    expect(f.openTerminal).toHaveBeenCalledExactlyOnceWith({ executable: cmd, args: ["/d"], cwd: workspaceRoot, cols: 80, rows: 24 });
  });

  it.each([
    ["cmd\\git.exe", "usr\\bin\\bash.exe"], ["git-bash.exe", "bin\\bash.exe"],
    ["mingw64\\bin\\git.exe", "usr\\bin\\bash.exe"], ["clang64\\bin\\git.exe", "bin\\bash.exe"]
  ])("runs the paired Windows shell probe against the peer's portable %s installation", async (marker, shell) => {
    const f = fixture("win32");
    const workspaceRoot = "C:\\work\\project", portable = "D:\\Git Portable";
    const remoteWorkspace = { kind: "device_peer" as const, controllerDeviceId: "controller", targetDeviceId: "peer", workspaceRoot };
    const git = win32.join(portable, marker), bash = win32.join(portable, shell);
    const cmd = "C:\\Windows\\System32\\cmd.exe";
    const local = "C:\\Users\\peer\\AppData\\Local", pwsh = "C:\\Program Files\\WindowsApps\\Microsoft.PowerShell\\pwsh.exe";
    const files = new Set([cmd, git, bash, pwsh, "C:\\Incomplete\\git.exe", win32.join(workspaceRoot, "git-bash.exe"),
      "C:\\work\\bin\\bash.exe", win32.join(workspaceRoot, "bin", "bash.exe"), "C:\\Program Files\\Git\\bin\\bash.exe"]);
    const visited: string[] = [];
    const native = (path: string) => {
      visited.push(path);
      if (path !== workspaceRoot && !files.has(path)) throw new Error("Missing file");
      return path;
    };
    const runtime = await f.resolver.resolve({ ...scope, workspaceRoot, remoteWorkspace });
    f.setOutput(undefined);
    const catalog = runtime.discoverShells();
    await vi.waitFor(() => expect(f.openProcess).toHaveBeenCalledOnce());
    const request = f.openProcess.mock.calls[0]![0];
    expect(request.executable).toBe(DEVICE_PEER_RUNTIME_EXECUTABLES.node);
    expect(request.env).toEqual({ NODE_OPTIONS: "" });
    expect(request.args[0]).toBe("-e");
    let stdout = "";
    runInNewContext(request.args[1]!, {
      require: (id: string) => {
        if (id === "node:path") return { win32 };
        if (id === "node:fs") return { realpathSync: { native }, statSync: (path: string) => ({ isFile: () => files.has(path) }),
          readlinkSync: (path: string) => {
            if (path !== win32.join(local, "Microsoft", "WindowsApps", "pwsh.exe")) throw new Error("Missing");
            return pwsh;
          } };
        throw new Error("Unexpected module");
      },
      process: { cwd: () => workspaceRoot, stdout: { write: (data: string) => { stdout += data; } },
        env: { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files", LocalAppData: local,
          Path: ["\\\\server\\share", workspaceRoot, "C:\\Incomplete", "c:\\incomplete", ' "' + win32.dirname(git) + '" '].join(";") } }
    }, { timeout: 1_000 });
    expect(visited.every(candidate => !candidate.startsWith("\\\\"))).toBe(true);
    expect(visited.filter(candidate => candidate.toLowerCase() === "c:\\incomplete\\git.exe")).toHaveLength(1);
    f.probes[0]!.complete(stdout);
    const shells = await catalog;
    expect(shells).toEqual([
      { id: "cmd", label: "Command Prompt", executable: cmd, args: ["/d"], isDefault: true },
      { id: "pwsh", label: "PowerShell", executable: pwsh, args: ["-NoLogo"], isDefault: false },
      { id: "gitbash", label: "Git Bash", executable: bash, args: ["--login", "-i"], isDefault: false }
    ]);
    await runtime.spawn(shells[2]!, { cwd: workspaceRoot, cols: 80, rows: 24 });
    expect(f.openTerminal).toHaveBeenCalledExactlyOnceWith({ executable: bash, args: ["--login", "-i"], cwd: workspaceRoot, cols: 80, rows: 24 });
  });

  it("rejects missing capability, escaped directories and symlinked workspace roots before a PTY can start", async () => {
    const f = fixture();
    f.terminal.mockRejectedValueOnce(new RemoteExecutionUnavailableError("terminal"));
    await expect(f.resolver.resolve(scope)).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE", stateMayHaveChanged: false });
    const runtime = await f.resolver.resolve(scope);
    for (const cwd of ["../elsewhere", "/outside", "../../work/project-two"]) {
      await expect(runtime.canonicalDirectory(scope.workspaceRoot, cwd)).rejects.toMatchObject({ code: "WORKSPACE_PATH_DENIED" });
    }
    f.realpath.mockResolvedValueOnce("/other/project");
    await expect(runtime.canonicalDirectory(scope.workspaceRoot, ".")).rejects.toMatchObject({ code: "WORKSPACE_PATH_DENIED" });
    expect(f.openTerminal).not.toHaveBeenCalled();
  });

  it("reports an unavailable installed shell probe from the peer without a cleanup error", async () => {
    const f = fixture("win32");
    const workspaceRoot = "C:\\work\\project";
    const remoteWorkspace = { kind: "device_peer" as const, controllerDeviceId: "controller", targetDeviceId: "peer", workspaceRoot };
    f.openProcess.mockRejectedValueOnce(new DevicePeerExecutionError("capability_unavailable", "Fixture runtime is missing."));
    const runtime = await f.resolver.resolve({ ...scope, workspaceRoot, remoteWorkspace });
    await expect(runtime.discoverShells()).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE", stateMayHaveChanged: false });
    expect(f.openTerminal).not.toHaveBeenCalled();
  });

  it("bounds discovery output and preserves uncertain creation outcomes without exposing connector details", async () => {
    const f = fixture();
    f.setOutput("x".repeat(17 * 1024));
    const runtime = await f.resolver.resolve(scope);
    await expect(runtime.discoverShells()).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(f.probes[0]?.kill).toHaveBeenCalledOnce();
    f.openTerminal.mockRejectedValueOnce(new RemoteSshError("TERMINAL_UNKNOWN", "private transport text", false, { stateMayHaveChanged: true }));
    const result = runtime.spawn({ id: "/bin/sh", label: "sh", executable: "/bin/sh", args: ["-i"], isDefault: true }, { cwd: scope.workspaceRoot, cols: 80, rows: 24 });
    await expect(result).rejects.toMatchObject({ code: "CLEANUP_UNKNOWN", stateMayHaveChanged: true });
    await expect(result).rejects.not.toThrow("private transport text");
  });

  it("cancels a shell probe and never requests an interactive process", async () => {
    const f = fixture();
    f.setOutput(undefined);
    const controller = new AbortController();
    const runtime = await f.resolver.resolve(scope, controller.signal);
    const discovered = runtime.discoverShells();
    await vi.waitFor(() => expect(f.openProcess).toHaveBeenCalledOnce());
    controller.abort();
    await expect(discovered).rejects.toMatchObject({ code: "ABORTED", stateMayHaveChanged: false });
    expect(f.probes[0]?.kill).toHaveBeenCalledOnce();
    expect(f.openTerminal).not.toHaveBeenCalled();
  });

  it("waits for both output streams after exit and cleans a discovery channel delivered after cancellation", async () => {
    const f = fixture();
    f.setOutput(undefined);
    const runtime = await f.resolver.resolve(scope);
    let settled = false;
    const discovered = runtime.discoverShells().finally(() => { settled = true; });
    await vi.waitFor(() => expect(f.probes).toHaveLength(1));
    f.probes[0]!.exitCode = 0;
    f.probes[0]!.emit("exit", 0, null);
    await Promise.resolve();
    expect(settled).toBe(false);
    f.probes[0]!.stdout.end("/bin/sh\n");
    f.probes[0]!.stderr.end();
    expect(await discovered).toMatchObject([{ id: "/bin/sh", isDefault: true }]);

    let deliver!: (process: Probe) => void;
    f.openProcess.mockImplementationOnce(async () => new Promise<Probe>((resolve) => { deliver = resolve; }));
    const controller = new AbortController();
    const delayedRuntime = await f.resolver.resolve(scope, controller.signal);
    const pending = delayedRuntime.discoverShells();
    await vi.waitFor(() => expect(f.openProcess).toHaveBeenCalledTimes(2));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "CLEANUP_UNKNOWN", stateMayHaveChanged: true });
    const late = new Probe();
    deliver(late);
    await vi.waitFor(() => expect(late.kill).toHaveBeenCalledOnce());
    expect(f.openTerminal).not.toHaveBeenCalled();
  });
});

class Probe extends EventEmitter implements RemoteProcessHandle {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = vi.fn(() => { this.signalCode = "SIGTERM"; this.emit("exit", null, "SIGTERM"); return true; });
  complete(output: string): void {
    this.stdout.end(output);
    this.stderr.end();
    this.exitCode = 0;
    this.emit("exit", 0, null);
  }
}

function fixture(pathStyle: "posix" | "win32" = "posix") {
  let output: string | undefined = "/usr/bin/zsh\n/bin/sh\n/bin/sh\n";
  const probes: Probe[] = [];
  const pty: RemoteTerminalHandle = { onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }), async write() {}, async resize() {}, async kill() {}, pause() {}, resume() {} };
  const openTerminal = vi.fn<NonNullable<RemoteSshTransportLease["terminals"]>["open"]>(async () => pty);
  const openProcess = vi.fn<NonNullable<RemoteSshTransportLease["processes"]>["open"]>(async () => {
    const probe = new Probe();
    probes.push(probe);
    probe.stdin.once("finish", () => { if (output !== undefined) probe.complete(output); });
    return probe;
  });
  const realpath = vi.fn(async (path: string) => path);
  const lease: RemoteSshTransportLease = {
    capabilities: { commandExecution: false, processStreaming: true, fileTransfer: true, tcpForwarding: false, interactiveTerminal: true },
    terminals: { open: openTerminal }, processes: { open: openProcess },
    files: { realpath, stat: async () => ({ kind: "directory", size: 0, modifiedAt: 0, mode: 0o755 }),
      list: async () => [], read: async () => new Uint8Array(), write: async () => {}, mkdir: async () => {}, rename: async () => {}, remove: async () => {} }
  };
  const terminal = vi.fn(async () => ({
    kind: "ssh" as const,
    binding,
    executionIdentity: "ssh",
    authorityIdentity: "1",
    pathStyle,
    terminals: lease.terminals!,
    processes: lease.processes!,
    files: lease.files!,
    assertCurrent: () => undefined
  }));
  return { resolver: new RemoteTerminalRuntimeResolver({ terminal } as unknown as RemoteExecutionRouter), terminal, lease, openTerminal, openProcess, realpath, pty, probes,
    setOutput(value: string | undefined) { output = value; } };
}
