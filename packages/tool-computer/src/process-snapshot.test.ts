import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { BoundedCommandRunner, ComputerProcessError } from "./process-runner.js";

import type {
  ComputerCommandRequest,
  ComputerCommandResult,
  ComputerCommandRunner
} from "./process-runner.js";
import { ComputerProcessSnapshotReader, redactProcessCommand } from "./process-snapshot.js";

describe("ComputerProcessSnapshotReader", () => {
  it("enriches windows with bounded host identity and redacts command credentials", async () => {
    const runner = runnerReturning(result(JSON.stringify({
      ProcessId: 4321,
      ParentProcessId: 4100,
      Name: "node.exe",
      ExecutablePath: "C:\\Program Files\\nodejs\\node.exe",
      CommandLine: "node.exe C:\\work\\repo\\app.js --token supersecret"
    })));
    const reader = new ComputerProcessSnapshotReader({
      platform: "win32",
      runner,
      pathExists: (candidate) => candidate.toLowerCase() === "c:\\work\\repo\\.git"
    });

    const payload = await reader.enrichAndFilter({
      ok: true,
      windows: [{ id: 7, pid: 4321, title: "Development server" }]
    }, {
      process_name: "node",
      workspace_root: "C:\\work\\repo"
    });

    expect(payload).toMatchObject({
      windows: [{
        pid: 4321,
        process: {
          pid: 4321,
          parent_pid: 4100,
          name: "node.exe",
          command: expect.stringContaining("--token [redacted]")
        },
        identity: {
          kind: "node-dev",
          workspace_root: "C:\\work\\repo"
        }
      }]
    });
    expect(JSON.stringify(payload)).not.toContain("supersecret");
    expect(runner.run).toHaveBeenCalledWith(expect.objectContaining({
      command: expect.stringMatching(/^[a-z]:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/iu),
      systemPowerShellOnly: true,
      timeoutMs: 4_000,
      maximumStdoutBytes: 2 * 1024 * 1024
    }));
  });

  it("keeps credential arguments out of process details, identity, and window filters", async () => {
    const reader = new ComputerProcessSnapshotReader({
      platform: "win32",
      runner: runnerReturning(result(JSON.stringify({
        ProcessId: 7, Name: "editor.exe",
        CommandLine: 'editor.exe --token "test C:\\hidden\\marker" --authorization Bearer tail-value --port=8123'
      }))),
      pathExists: path => path === "C:\\hidden\\.git"
    });
    const data = { windows: [{ pid: 7 }] };
    const visible = await reader.enrichAndFilter(data, { query: "8123" });
    expect(visible).toMatchObject({ windows: [{ process: { command: "editor.exe --token [redacted] --authorization [redacted] --port=8123" } }] });
    for (const filters of [{ workspace_root: "C:\\hidden" }, { process_name: "marker" }, { query: "tail-value" }]) {
      expect(await reader.enrichAndFilter(data, filters)).toMatchObject({ windows: [] });
    }
  });

  it.each([
    "API_KEY='one two'", '--password="one \\"two\\" three"', "/credential 'one two'",
    'Bearer "one two"', "--token=one\\ two"
  ])("redacts a whole argument before a second X11 projection (%#)", value => {
    const command = redactProcessCommand("editor " + value + " --ready");
    expect(command).toMatch(/^editor \S+ ?\[redacted\] --ready$/u);
    expect(redactProcessCommand(command)).toBe(command);
  });

  it("recognizes a quoted option as one argument and hides truncated values", () => {
    const command = redactProcessCommand('editor "--token=one two" "API_KEY=three four" --ready');
    expect(command).toBe('editor "--token=[redacted]" "API_KEY=[redacted]" --ready');
    expect(redactProcessCommand(command)).toBe(command);
    expect(redactProcessCommand('editor --secret "one two')).toBe("editor --secret [redacted]");
  });

  it("distinguishes an unreadable Windows snapshot from an empty matching set and never caches it", async () => {
    const runner = runnerReturning(result("not a process table"));
    const reader = new ComputerProcessSnapshotReader({ platform: "win32", runner });
    const data = { windows: [{ pid: 7, title: "Test" }] };
    expect(await reader.enrichAndFilter(data, { process_name: "node" })).toMatchObject({ windows: [], enrichment: "unavailable" });
    runner.run.mockResolvedValueOnce(result(JSON.stringify([{ ProcessId: 7, Name: "node.exe" }])));
    expect(await reader.enrichAndFilter(data, {})).toMatchObject({ windows: [{ process: { name: "node.exe" } }] });
    expect(runner.run).toHaveBeenCalledTimes(2);
  });

  it.runIf(process.platform === "win32")("preserves Unicode in the original Windows process command without using the inherited executable search path", async () => {
    const marker = "项目 🔐";
    const target = spawn(process.execPath, ["-e", "setTimeout(() => {}, 12000)", marker], { windowsHide: true, stdio: "ignore" });
    try {
      const pid = target.pid;
      expect(pid).toBeGreaterThan(0);
      const runner = new BoundedCommandRunner({ environment: { ...process.env, PATH: "" } });
      const reader = new ComputerProcessSnapshotReader({ platform: "win32", runner: {
        async run(request) {
          expect(request.timeoutMs).toBe(4_000);
          try {
            const result = await runner.run(request);
            console.info("System process query", { exit: result.exitCode, truncated: result.stdoutTruncated,
              output: !!result.stdout.trim(), error: !!result.stderr.trim() });
            return result;
          } catch (error) {
            console.info("System process query", error instanceof ComputerProcessError ? error.kind : "failed");
            throw error;
          }
        }
      } });
      const result = await reader.enrichAndFilter({ windows: [{ pid }] }, { pid, process_name: "node", query: marker });
      expect(result).toMatchObject({ windows: [{ pid, process: { pid, name: "node.exe", command: expect.stringContaining(marker) } }] });
    } finally { target.kill(); }
  });

  it.runIf(process.platform === "win32")("can identify the original Windows PID with PowerShell module discovery disabled", async () => {
    const runner = new BoundedCommandRunner();
    const reader = new ComputerProcessSnapshotReader({ platform: "win32", runner: {
      run(request) {
        const args = [...request.arguments ?? []];
        const script = args.pop();
        return runner.run({ ...request, arguments: [...args, "$PSModuleAutoLoadingPreference='None'; " + script] });
      }
    } });
    const pid = process.pid;
    expect(await reader.enrichAndFilter({ windows: [{ pid }] }, { pid, process_name: "node" }))
      .toMatchObject({ windows: [{ pid, process: { pid, parent_pid: process.ppid, name: "node.exe" } }] });
  });

  it("reads only the requested Windows PID and never reuses it as a complete process table", async () => {
    const target = { ProcessId: 7, Name: "chrome.exe", CommandLine: 'chrome.exe "--disk-cache-dir=C:\\My Project\\cache"' };
    const other = { ...target, ProcessId: 8 };
    const runner = runnerReturning(result(JSON.stringify([target, other])));
    const reader = new ComputerProcessSnapshotReader({ platform: "win32", runner,
      pathExists: path => path === "C:\\My Project\\pnpm-workspace.yaml" });
    const data = { data: { windows: [{ pid: 7, title: "Same" }, { pid: 8, title: "Same" }] } };
    expect(await reader.enrichAndFilter(data, { pid: 7, workspace_root: "C:\\My Project", process_name: "chrome", query: "Same" }))
      .toMatchObject({ data: { windows: [{ pid: 7, identity: { kind: "browser", workspace_root: "C:\\My Project" } }] } });
    const projection = "SELECT ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine FROM Win32_Process";
    expect(runner.run.mock.calls[0]![0].arguments.at(-1)).toContain("'" + projection + " WHERE ProcessId=7'");
    expect(await reader.enrichAndFilter(data, {})).toMatchObject({ data: { windows: [
      { pid: 7, process: { name: "chrome.exe" } }, { pid: 8, process: { name: "chrome.exe" } }
    ] } });
    expect(runner.run).toHaveBeenCalledTimes(2);
    expect(runner.run.mock.calls[1]![0].arguments.at(-1)).toContain("'" + projection + "'");
    expect(await reader.enrichAndFilter(data, { pid: 9 })).toMatchObject({ data: { windows: [] } });
    expect(runner.run).toHaveBeenCalledTimes(2);
  });

  it("uses the complete quoted workspace even when a sibling with a shorter name exists", async () => {
    const reader = new ComputerProcessSnapshotReader({
      platform: "win32",
      runner: runnerReturning(result(JSON.stringify({
        ProcessId: 7, Name: "chrome.exe", CommandLine: 'chrome.exe "--user-data-dir=C:\\My Project\\profile"'
      }))),
      pathExists: path => ["C:\\My\\.git", "C:\\My Project\\.git"].includes(path)
    });
    const data = { windows: [{ pid: 7 }] };
    expect(await reader.enrichAndFilter(data, { workspace_root: "C:\\My" })).toMatchObject({ windows: [] });
    expect(await reader.enrichAndFilter(data, { workspace_root: "C:\\My Project" })).toMatchObject({
      windows: [{ pid: 7, identity: { kind: "browser", workspace_root: "C:\\My Project" } }]
    });
  });

  it("searches visible values without treating a schema key, directory or app label as a process", async () => {
    const reader = new ComputerProcessSnapshotReader({
      platform: "win32",
      runner: runnerReturning(result(JSON.stringify([
        { ProcessId: 7, Name: "editor.exe", ExecutablePath: "C:\\marked\\editor.exe" },
        { ProcessId: 8, Name: "marked.exe", CommandLine: "marked.exe --port=8123" }
      ])))
    });
    const data = { windows: [
      { pid: 7, window_id: 9123, app_name: "Marked", title: "marked.exe", other: "confidential-field" },
      { pid: 8, window_id: 456, title: "Office" }
    ] };
    for (const query of ["window_id", "parent_pid", "confidential-field"]) {
      expect(await reader.enrichAndFilter(data, { query })).toMatchObject({ windows: [] });
    }
    for (const query of ["9123", "editor.exe"]) {
      expect(await reader.enrichAndFilter(data, { query })).toMatchObject({ windows: [{ pid: 7 }] });
    }
    for (const query of ["123", "MARKED.EXE"]) {
      expect(await reader.enrichAndFilter(data, { query })).toMatchObject({ windows: [{ pid: 7 }, { pid: 8 }] });
    }
    for (const process_name of ["marked", "8123"]) {
      expect(await reader.enrichAndFilter(data, { process_name })).toMatchObject({ windows: [{ pid: 8 }] });
    }
  });

  it("keeps literal POSIX workspace paths and never includes a similarly named directory", async () => {
    const reader = new ComputerProcessSnapshotReader({
      platform: "darwin",
      runner: runnerReturning(result([
        "7 1 /bin/edit /repo/project/file", "8 1 /bin/edit /repo/project-copy/file",
        '9 1 /bin/edit "/repo/project /file"', "10 1 /bin/edit /repo\\project/file",
        "11 1 /bin/edit --file=/repo/project/../outside/file"
      ].join("\n"))),
      pathExists: () => false
    });
    const data = { windows: [7, 8, 9, 10, 11].map(pid => ({ pid })) };
    expect(await reader.enrichAndFilter(data, { workspace_root: "/repo/project " })).toMatchObject({ windows: [{ pid: 9 }] });
    expect(await reader.enrichAndFilter(data, { workspace_root: "/repo\\project" })).toMatchObject({ windows: [{ pid: 10 }] });
    expect(await reader.enrichAndFilter(data, { workspace_root: "/repo/project" })).toMatchObject({ windows: [{ pid: 7 }] });
    expect(await reader.enrichAndFilter(data, { workspace_root: "/repo/outside" })).toMatchObject({ windows: [{ pid: 11 }] });
  });

  it("advises on simulator and web input by app and process even when titles suggest a different runtime", async () => {
    const reader = new ComputerProcessSnapshotReader({
      platform: "darwin",
      runner: runnerReturning(result([
        "7 1 /Applications/Xcode.app/Contents/Developer/Applications/Simulator.app/Contents/MacOS/Simulator",
        "8 1 /opt/Device Hub.app/Contents/MacOS/Device Hub",
        "9 1 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "10 1 /opt/Electron.app/Contents/MacOS/Electron",
        "11 1 /Users/user/ios-simulator-tools/node_modules/.bin/editor",
        "12 1 /usr/bin/test-runner com.apple.CoreSimulator.SimDevice",
        "13 1 /usr/bin/local-preview"
      ].join("\n"))),
      pathExists: () => false
    });
    const data = await reader.enrichAndFilter({ windows: [
      { pid: 7, app_name: "Preview" }, { pid: 8, app_name: "Device Hub" },
      { pid: 9, app_name: "Google Chrome", title: "Node, Vite and Simulator.app guide" },
      { pid: 10, title: "Safari" }, { pid: 11, title: "Simulator" },
      { pid: 12 }, { pid: 13, app_name: " SIMULATOR " }
    ] }, {});
    const simulator = { identity: { kind: "ios-simulator", confidence: 0.8, labels: ["simulator"],
      hints: [expect.stringContaining("xcrun simctl")] } };
    expect(data).toMatchObject({ windows: [
      simulator, simulator,
      { identity: { kind: "browser", hints: [expect.stringContaining("set_value")] } },
      { identity: { kind: "electron-dev", hints: [expect.stringContaining("element_token")] } },
      { identity: { kind: "unknown" } }, simulator, simulator
    ] });
  });

  it("marks process-filter enrichment unavailable instead of matching unverified data", async () => {
    const reader = new ComputerProcessSnapshotReader({
      platform: "linux",
      runner: runnerReturning(result("", "unavailable", 1))
    });

    await expect(reader.enrichAndFilter({
      data: { windows: [{ id: 1, pid: 99, title: "Editor", process_name: "node", executable_path: "/usr/bin/node" }] }
    }, { process_name: "node" })).resolves.toEqual({
      enrichment: "unavailable",
      data: { windows: [] }
    });
  });

  it("never matches a missing process by the window's reported name or executable", async () => {
    const reader = new ComputerProcessSnapshotReader({
      platform: "darwin", runner: runnerReturning(result("7 1 /Applications/Simulator"))
    });
    const data = { windows: [
      { pid: 7, window_id: 1, title: "Demo" },
      { pid: 8, window_id: 2, process_name: "Simulator" },
      { pid: 9, window_id: 3, executable_path: "/Applications/Simulator" },
      { window_id: 4, process: { name: "Simulator" }, identity: { workspace_root: "/Applications" } }
    ] };
    for (const filters of [{ process_name: "Simulator" }, { workspace_root: "/Applications" }, { query: "Simulator" }]) {
      const result = await reader.enrichAndFilter(data, filters);
      expect(result["windows"]).toEqual([expect.objectContaining({ pid: 7, window_id: 1 })]);
    }
  });

  it("marks a safely truncated public process command instead of hiding the projection boundary", async () => {
    const runner = runnerReturning(result(JSON.stringify({
      ProcessId: 4321,
      ParentProcessId: 4100,
      Name: "node.exe",
      ExecutablePath: "C:\\Program Files\\nodejs\\node.exe",
      CommandLine: `node.exe ${"x".repeat(20_000)}`
    })));
    const reader = new ComputerProcessSnapshotReader({ platform: "win32", runner });

    const payload = await reader.enrichAndFilter({
      ok: true,
      windows: [{ id: 7, pid: 4321, title: "Development server" }]
    }, {});
    const command = (payload as { windows: Array<{ process: { command: string } }> }).windows[0]!.process.command;
    expect(command).toHaveLength(16 * 1024);
    expect(command.endsWith("…")).toBe(true);
  });
});

function runnerReturning(response: ComputerCommandResult): ComputerCommandRunner & {
  readonly run: ReturnType<typeof vi.fn>;
} {
  return {
    run: vi.fn(async (_request: ComputerCommandRequest) => response)
  };
}

function result(stdout: string, stderr = "", exitCode: number | null = 0): ComputerCommandResult {
  return {
    stdout,
    stderr,
    stdoutTruncated: false,
    stderrTruncated: false,
    exitCode,
    signal: null
  };
}
