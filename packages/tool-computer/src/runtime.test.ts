import { describe, expect, it, vi } from "vitest";

import {
  ComputerProcessError,
  type ComputerCommandRequest,
  type ComputerCommandResult,
  type ComputerCommandRunner
} from "./process-runner.js";
import {
  computerDriverReleaseAssetName,
  compareSemver,
  ComputerRuntime,
  ComputerRuntimeActionError
} from "./runtime.js";

describe("ComputerRuntime status", () => {
  it("accepts only a complete Windows editor verdict for a valid, live target", async () => {
    const runner = queuedRunner([
      result("ordinary\r\n"), result("password"), result("unknown"), result("ordinary", "", 1),
      { ...result("ordinary"), stdoutTruncated: true }, new Error("unavailable")
    ]);
    const runtime = new ComputerRuntime({ platform: "win32", runner });
    const abort = new AbortController();
    for (const id of [-1, 0, 0.1, 2 ** 32, Number.NaN]) {
      expect(await runtime.windowsFocus(1, id, abort.signal)).toBe("unavailable");
      expect(await runtime.windowsFocus(id, 1, abort.signal)).toBe("unavailable");
    }
    expect(runner.run).not.toHaveBeenCalled();
    for (const expected of ["ordinary", "password", "unavailable", "unavailable", "unavailable", "unavailable"]) {
      expect(await runtime.windowsFocus(1, 123, abort.signal)).toBe(expected);
    }
    expect(runner.run).toHaveBeenLastCalledWith(expect.objectContaining({
      command: expect.stringMatching(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/iu),
      arguments: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Mta", "-Command", expect.any(String)],
      timeoutMs: 3000, signal: abort.signal, systemPowerShellOnly: true
    }));
    abort.abort();
    await expect(runtime.windowsFocus(1, 2, abort.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(runner.run).toHaveBeenCalledTimes(6);
  });

  it("recognizes only isolated, complete Windows focus refusal results", async () => {
    const runner = queuedRunner([
      ...[10, 12, 15, 16, 13, 14, 11, 99].map(code => result("", "", code)),
      result("private", "", 13), result("", "private", 14), result("", "", 10, true),
      { ...result("ordinary"), signal: "SIGTERM" as const }, result("ordinary", "warning"),
      result("ordinary", "", 0, false, true)
    ]);
    const runtime = new ComputerRuntime({ platform: "win32", runner });
    const signal = new AbortController().signal;
    for (const expected of [
      "focus-unconfirmed", "focus-unconfirmed", "focus-unconfirmed", "focus-unconfirmed",
      "password-property-unsupported", "control-type-unsupported", ...Array(8).fill("unavailable")
    ]) {
      expect(await runtime.windowsFocus(7, 42, signal)).toBe(expected);
    }
    expect(runner.run).toHaveBeenCalledTimes(14);
  });

  it("only accepts two matching Windows virtual editor samples under the original window", async () => {
    const sample = {
      pid: 7, rootPid: 7, root: 42, handle: 0, handleSource: "declared", editor: true, focused: true,
      enabled: true, readOnly: false, password: false, runtimeId: [42, -7, 3]
    };
    const rejected = [
      { pid: 8 }, { rootPid: 8 }, { root: 41 }, { handle: 42 }, { handle: undefined }, { editor: false }, { focused: false },
      { handleSource: undefined }, { handleSource: "unknown" }, { handleSource: "wpf-textbox" },
      { enabled: false }, { readOnly: true }, { password: null }, { readOnly: undefined },
      { runtimeId: [] }, { runtimeId: [42, -7, 4] }, { runtimeId: [42, -7, "3"] }
    ];
    const pair = JSON.stringify([sample, sample]);
    const wpf = { ...sample, handleSource: "wpf-textbox" };
    const masked = { ...sample, password: true };
    const failures = [
      ...rejected.flatMap(change => [
        result(JSON.stringify([sample, { ...sample, ...change }])),
        result(JSON.stringify([{ ...sample, ...change }, sample]))
      ]),
      ...[null, {}, [sample], [null, sample], [sample, sample, sample],
        [wpf, { ...wpf, readOnly: true }], [{ ...wpf, password: null }, wpf],
        [wpf, { ...wpf, root: 43 }], [wpf, { ...wpf, handle: 42 }],
        [{ ...wpf, handleSource: "unknown" }, { ...wpf, handleSource: "unknown" }]
      ].map(value => result(JSON.stringify(value))),
      result(pair + " warning"), result(pair, "warning"), result(pair, "", 1), { ...result(pair), stdoutTruncated: true }
    ];
    const runner = queuedRunner([
      result(pair), result(JSON.stringify([wpf, wpf])), result(JSON.stringify([masked, sample])), result(JSON.stringify([sample, masked])), ...failures
    ]);
    const runtime = new ComputerRuntime({ platform: "win32", runner });
    const signal = new AbortController().signal;
    for (const expected of ["ordinary", "ordinary", "password", "password", ...failures.map(() => "unavailable")]) {
      expect(await runtime.windowsFocus(7, 42, signal)).toBe(expected);
    }
  });

  it("reports a missing executable without attempting any mutating command", async () => {
    const runner = queuedRunner([
      new ComputerProcessError("spawn", result("", "not found", null))
    ]);
    const runtime = new ComputerRuntime({ platform: "linux", runner });

    await expect(runtime.status()).resolves.toMatchObject({
      installed: false,
      issue: "not_found",
      daemon: { state: "unknown" },
      permissions: { required: false, status: "not_required" }
    });
    expect(argumentsFor(runner)).toEqual([["--version"]]);
  });

  it("discovers version and daemon state on Linux without probing permissions", async () => {
    const runner = queuedRunner([
      result("cua-driver 0.14.3\n"),
      result("status: running\npid: 987\n")
    ]);
    const runtime = new ComputerRuntime({
      platform: "linux",
      architecture: "arm64",
      executablePath: "/runtime/bin/driver",
      runner
    });

    await expect(runtime.status()).resolves.toEqual({
      installed: true,
      executablePath: "/runtime/bin/driver",
      version: "0.14.3",
      platform: {
        platform: "linux",
        architecture: "arm64",
        supported: true,
        permissionsRequired: false,
        installation: "posix"
      },
      daemon: { state: "running", processId: 987 },
      permissions: {
        required: false,
        status: "not_required",
        accessibility: "not_required",
        screenRecording: "not_required",
        liveScreenCapture: "not_required",
        canGrant: false,
        passiveProbe: "not_required"
      }
    });
    expect(argumentsFor(runner)).toEqual([["--version"], ["status"]]);
  });

  it("does not use the macOS permission probe on versions where it may prompt", async () => {
    const runner = queuedRunner([
      result("0.12.1"),
      result("pid: 44")
    ]);
    const runtime = new ComputerRuntime({ platform: "darwin", runner });

    await expect(runtime.status()).resolves.toMatchObject({
      installed: true,
      permissions: {
        status: "unknown",
        passiveProbe: "unsupported_version"
      }
    });
    expect(argumentsFor(runner)).toEqual([["--version"], ["status"]]);
  });

  it("uses the passive macOS permission probe only for a compatible running daemon", async () => {
    const runner = queuedRunner([
      result("driver version 0.12.2"),
      result("pid: 55"),
      result(JSON.stringify({
        ok: true,
        accessibility: true,
        screen_recording: false,
        screen_recording_capturable: true
      }))
    ]);
    const runtime = new ComputerRuntime({ platform: "darwin", runner });

    await expect(runtime.status()).resolves.toMatchObject({
      daemon: { state: "running", processId: 55 },
      permissions: {
        status: "granted",
        accessibility: "granted",
        screenRecording: "missing",
        liveScreenCapture: "granted",
        canGrant: true,
        passiveProbe: "supported"
      }
    });
    expect(argumentsFor(runner)).toEqual([
      ["--version"],
      ["status"],
      ["permissions", "status", "--json"]
    ]);
  });

  it("skips the macOS permission probe while the daemon is stopped", async () => {
    const runner = queuedRunner([result("0.13.0"), result("", "stopped", 1)]);
    const runtime = new ComputerRuntime({ platform: "darwin", runner });

    await expect(runtime.status()).resolves.toMatchObject({
      daemon: { state: "stopped" },
      permissions: { passiveProbe: "daemon_unavailable" }
    });
    expect(argumentsFor(runner)).toEqual([["--version"], ["status"]]);
  });

  it("only attempts the macOS daemon recovery on an explicit fresh probe", async () => {
    const runner = queuedRunner([
      result("0.13.0"),
      result("", "stopped", 1),
      result(),
      result("pid: 82"),
      result('{"ok":true,"accessibility":true,"screen_recording":true}')
    ]);
    const runtime = new ComputerRuntime({ platform: "darwin", runner });

    await expect(runtime.status({ fresh: true })).resolves.toMatchObject({
      daemon: { state: "running", processId: 82 },
      permissions: { status: "granted" }
    });
    expect(runner.run).toHaveBeenNthCalledWith(3, expect.objectContaining({
      command: "open",
      arguments: ["-n", "-g", "-a", "CuaDriver", "--args", "serve", "--no-permissions-gate"]
    }));
  });

  it("restarts an idle bundled macOS daemon before a fresh permission observation", async () => {
    const runner = queuedRunner([
      result("0.13.0"),
      result("pid: 41"),
      result(),
      result("", "stopped", 1),
      result(),
      result("pid: 42"),
      result('{"ok":true,"accessibility":false,"screen_recording":true}')
    ]);
    const runtime = new ComputerRuntime({
      platform: "darwin",
      runner,
      pathExists: (path) => path === "/Applications/CuaDriver.app"
    });

    await expect(runtime.status({ fresh: true })).resolves.toMatchObject({
      daemon: { state: "running", processId: 42 },
      permissions: { accessibility: "missing" }
    });
    expect(argumentsFor(runner)).toEqual([
      ["--version"],
      ["status"],
      ["stop"],
      ["status"],
      ["-n", "-g", "-a", "CuaDriver", "--args", "serve", "--no-permissions-gate"],
      ["status"],
      ["permissions", "status", "--json"]
    ]);
  });

  it("never restarts the macOS daemon while a computer session is active", async () => {
    const runner = queuedRunner([
      result("0.13.0"),
      result("pid: 41"),
      result('{"ok":true,"accessibility":true,"screen_recording":true}')
    ]);
    const runtime = new ComputerRuntime({
      platform: "darwin",
      runner,
      pathExists: (path) => path === "/Applications/CuaDriver.app"
    });
    runtime.retainDriverSession();
    try {
      await runtime.status({ fresh: true });
    } finally {
      runtime.releaseDriverSession();
    }

    expect(argumentsFor(runner)).toEqual([
      ["--version"],
      ["status"],
      ["permissions", "status", "--json"]
    ]);
  });

  it("reuses a denied live-capture result only while the same daemon remains alive", async () => {
    const runner = queuedRunner([
      result("0.13.0"),
      result("pid: 55"),
      result('{"ok":true,"accessibility":true,"screen_recording":true,"screen_recording_capturable":false}'),
      result("0.13.0"),
      result("pid: 55")
    ]);
    const runtime = new ComputerRuntime({ platform: "darwin", runner });

    await runtime.status();
    await runtime.status();

    expect(argumentsFor(runner)).toEqual([
      ["--version"],
      ["status"],
      ["permissions", "status", "--json"],
      ["--version"],
      ["status"]
    ]);
  });
});

describe("ComputerRuntime explicit actions", () => {
  it("uses a bounded one-shot driver call for lightweight state fallback", async () => {
    const runner = queuedRunner([result('{"ok":true,"width":1920,"height":1080}\n')]);
    const runtime = new ComputerRuntime({
      platform: "linux",
      executablePath: "/runtime/bin/driver",
      runner
    });

    await expect(runtime.callCliFallback("get_screen_size")).resolves.toEqual({
      ok: true,
      width: 1920,
      height: 1080
    });
    expect(runner.run).toHaveBeenCalledWith(expect.objectContaining({
      command: "/runtime/bin/driver",
      arguments: ["call", "get_screen_size"],
      stdin: "{}\n",
      timeoutMs: 8_000,
      maximumStdoutBytes: 256 * 1024
    }));
  });

  it("keeps a metadata-only CLI read bound to the same display or pointer request", async () => {
    const runner = queuedRunner([result('{"width":1200}'), result('{"x":200}')]);
    const runtime = new ComputerRuntime({ platform: "linux", runner });
    await expect(runtime.callCliFallback("get_screen_size", { metadataOnly: true })).resolves.toEqual({ width: 1200 });
    await expect(runtime.callCliFallback("get_cursor_position", { metadataOnly: true })).resolves.toEqual({ x: 200 });
    expect(runner.run).toHaveBeenNthCalledWith(1, expect.objectContaining({
      arguments: ["call", "get_desktop_state"], stdin: '{"metadata_only":"display"}\n'
    }));
    expect(runner.run).toHaveBeenNthCalledWith(2, expect.objectContaining({
      arguments: ["call", "get_desktop_state"], stdin: '{"metadata_only":"pointer"}\n'
    }));
  });

  it("rejects malformed or failed one-shot state fallback output", async () => {
    const runtime = new ComputerRuntime({
      platform: "linux",
      runner: queuedRunner([result("not-json"), result('{"ok":false}', "failed", 1)])
    });

    await expect(runtime.callCliFallback("get_cursor_position")).resolves.toBeUndefined();
    await expect(runtime.callCliFallback("get_cursor_position")).resolves.toBeUndefined();
  });

  it("runs an injected install plan only when install is explicitly invoked", async () => {
    const onSpawn = vi.fn();
    const runner = queuedRunner([
      result("installed", "warning"),
      result("0.15.0"),
      result("pid: 12")
    ]);
    const installPlan = vi.fn(() => ({
      command: "/trusted/installer",
      arguments: ["--quiet"]
    }));
    const runtime = new ComputerRuntime({
      platform: "linux",
      executablePath: "/runtime/bin/driver",
      runner,
      installPlan
    });

    const installed = await runtime.install({ timeoutMs: 7_000, onSpawn });

    expect(installPlan).toHaveBeenCalledWith({
      platform: "linux",
      executablePath: "/runtime/bin/driver"
    });
    expect(runner.run).toHaveBeenNthCalledWith(1, expect.objectContaining({
      command: "/trusted/installer",
      arguments: ["--quiet"],
      timeoutMs: 7_000,
      maximumStdoutBytes: 1024 * 1024,
      maximumStderrBytes: 256 * 1024,
      onSpawn
    }));
    expect(installed).toMatchObject({
      stdout: "installed",
      stderr: "warning",
      status: { installed: true, version: "0.15.0" }
    });
  });

  it.each(["ready", "missing", "cancelled"])("checks delayed post-install availability without reinstalling (%s)", async mode => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const installed = result("installed", "original warning");
      const runner = queuedRunner([installed, new Error("not visible"), result("", "", 1), new Error("busy"),
        mode === "missing" ? new Error("still missing") : result("driver 0.15.0"), result("pid: 12")]);
      const runtime = new ComputerRuntime({
        platform: "linux", homeDirectory: "/fixtures/driver-check", runner,
        installPlan: () => ({ command: "/trusted/installer", arguments: [] })
      });
      const controller = new AbortController();
      let started!: () => void;
      const installing = new Promise<void>(resolve => { started = resolve; });
      const task = runtime.install({ signal: controller.signal, onProgress: () => started() });
      const settled = task.catch((error: unknown) => error);
      await installing;
      await vi.advanceTimersByTimeAsync(1_999);
      expect(runner.run).toHaveBeenCalledTimes(2);
      if (mode === "cancelled") {
        controller.abort();
        await expect(settled).resolves.toMatchObject({ name: "AbortError" });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(runner.run).toHaveBeenCalledTimes(2);
      } else {
        for (const count of [3, 4]) {
          await vi.advanceTimersByTimeAsync(2_000);
          expect(runner.run).toHaveBeenCalledTimes(count);
        }
        await vi.advanceTimersByTimeAsync(1);
        if (mode === "missing") {
          await expect(settled).resolves.toMatchObject({ code: "install_failed", result: installed });
        } else {
          await expect(settled).resolves.toMatchObject({ stderr: "original warning",
            status: { installed: true, version: "0.15.0" } });
        }
        expect(runner.run.mock.calls.filter(([req]) => req.arguments?.[0] === "--version")).toHaveLength(4);
      }
      expect(runner.run.mock.calls.filter(([req]) => req.command === "/trusted/installer")).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("injects the host outbound proxy decision into the installer without publishing it", async () => {
    const runner = queuedRunner([
      result("installed"),
      result("0.15.0"),
      result("pid: 12")
    ]);
    const resolveOutboundProxy = vi.fn(async () => "http://127.0.0.1:8899/");
    const runtime = new ComputerRuntime({
      platform: "linux",
      environment: {},
      runner,
      resolveOutboundProxy,
      installPlan: () => ({ command: "/trusted/installer", arguments: [] })
    });

    const installed = await runtime.install();

    expect(resolveOutboundProxy).toHaveBeenCalledWith(
      expect.stringContaining("raw.githubusercontent.com"),
      { signal: undefined }
    );
    expect(runner.run).toHaveBeenNthCalledWith(1, expect.objectContaining({
      extraEnvironment: expect.objectContaining({
        HTTP_PROXY: "http://127.0.0.1:8899/",
        HTTPS_PROXY: "http://127.0.0.1:8899/"
      })
    }));
    expect(JSON.stringify(installed)).not.toContain("127.0.0.1:8899");
  });

  it("maps a host SOCKS verdict to remote-DNS installer proxy variables only", async () => {
    const runner = queuedRunner([
      result("installed"),
      result("0.15.0"),
      result("pid: 12")
    ]);
    const runtime = new ComputerRuntime({
      platform: "linux",
      environment: {},
      runner,
      resolveOutboundProxy: async () => "socks5://127.0.0.1:1080/",
      installPlan: () => ({ command: "/trusted/installer", arguments: [] })
    });

    const installed = await runtime.install();

    expect(runner.run).toHaveBeenNthCalledWith(1, expect.objectContaining({
      extraEnvironment: expect.objectContaining({
        ALL_PROXY: "socks5h://127.0.0.1:1080/",
        all_proxy: "socks5h://127.0.0.1:1080/"
      })
    }));
    const environment = runner.run.mock.calls[0]?.[0]?.extraEnvironment;
    expect(environment).not.toHaveProperty("HTTP_PROXY");
    expect(environment).not.toHaveProperty("HTTPS_PROXY");
    expect(JSON.stringify(installed)).not.toContain("127.0.0.1:1080");
  });

  it("keeps explicit proxy environment authoritative over the host resolver", async () => {
    const runner = queuedRunner([
      result("installed"),
      result("0.15.0"),
      result("pid: 12")
    ]);
    const resolveOutboundProxy = vi.fn(async () => "http://127.0.0.1:9988/");
    const runtime = new ComputerRuntime({
      platform: "linux",
      environment: { HTTPS_PROXY: "http://127.0.0.1:8877" },
      runner,
      resolveOutboundProxy,
      installPlan: () => ({ command: "/trusted/installer", arguments: [] })
    });

    await runtime.install();

    expect(resolveOutboundProxy).not.toHaveBeenCalled();
    expect(runner.run).toHaveBeenNthCalledWith(1, expect.objectContaining({
      extraEnvironment: expect.objectContaining({ HTTPS_PROXY: "http://127.0.0.1:8877/" })
    }));
  });

  it("reports a stopped Windows installer without exposing its process output in the public reason", async () => {
    const runner = queuedRunner([new ComputerProcessError("descendant_limit", result("untrusted-output", "private-path", null))]);
    const runtime = new ComputerRuntime({ platform: "win32", runner,
      installPlan: () => ({ command: "installer.exe", arguments: [] }) });
    await expect(runtime.install()).rejects.toMatchObject({
      code: "install_process_limit",
      message: "The Windows installer stopped because it created too many child processes."
    });
    expect(runner.run).toHaveBeenCalledOnce();
  });

  it("returns a typed failure with bounded command output metadata", async () => {
    const failure = result("partial", "failed", 9, true, true);
    const runner = queuedRunner([failure]);
    const runtime = new ComputerRuntime({
      platform: "win32",
      runner,
      installPlan: () => ({ command: "installer.exe", arguments: [] })
    });

    try {
      await runtime.install();
      throw new Error("Expected installation to fail.");
    } catch (error) {
      expect(error).toBeInstanceOf(ComputerRuntimeActionError);
      expect(error).toMatchObject({ code: "install_failed", result: failure });
    }
    expect(runner.run).toHaveBeenCalledOnce();
    expect(runner.run).toHaveBeenNthCalledWith(1, expect.objectContaining({
      timeoutMs: 30 * 60_000,
      idleTimeoutMs: 30 * 60_000,
      activityPollMs: 2_000,
      maximumDescendantProcesses: 16,
      killProcessTree: true
    }));
  });

  it("does not run a grant command on platforms that do not require permissions", async () => {
    const grantPlan = vi.fn(() => ({ command: "grant", arguments: [] }));
    const runner = queuedRunner([result("0.15.0"), result("pid: 7")]);
    const runtime = new ComputerRuntime({ platform: "win32", runner, permissionGrantPlan: grantPlan });

    await expect(runtime.grantPermissions()).resolves.toMatchObject({
      stdout: "",
      stderr: "",
      status: { installed: true, permissions: { required: false } }
    });
    expect(grantPlan).not.toHaveBeenCalled();
    expect(argumentsFor(runner)).toEqual([["--version"], ["status"]]);
  });

  it("runs an injected macOS grant plan and re-reads passive status", async () => {
    const runner = queuedRunner([
      result("0.15.0"),
      result("pid: 7"),
      result('{"ok":true,"accessibility":false,"screen_recording":false}'),
      result("grant complete"),
      result("0.15.0"),
      result("pid: 7"),
      result('{"ok":true,"accessibility":true,"screen_recording":true}')
    ]);
    const runtime = new ComputerRuntime({
      platform: "darwin",
      runner,
      permissionGrantPlan: ({ executablePath }) => ({
        command: executablePath,
        arguments: ["consent", "request"]
      })
    });

    await expect(runtime.grantPermissions({ timeoutMs: 9_000 })).resolves.toMatchObject({
      stdout: "grant complete",
      status: { permissions: { status: "granted" } }
    });
    expect(argumentsFor(runner)).toEqual([
      ["--version"],
      ["status"],
      ["permissions", "status", "--json"],
      ["consent", "request"],
      ["--version"],
      ["status"],
      ["permissions", "status", "--json"]
    ]);
    expect(runner.run).toHaveBeenNthCalledWith(4, expect.objectContaining({ timeoutMs: 9_000 }));
  });

  it("reuses an active permission flow and cancellation reaps the owned process", async () => {
    let grantSignal: AbortSignal | undefined;
    const run = vi.fn(async (request: ComputerCommandRequest): Promise<ComputerCommandResult> => {
      const arguments_ = request.arguments ?? [];
      if (arguments_.join(" ") === "consent request") {
        grantSignal = request.signal;
        return await new Promise<ComputerCommandResult>((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => {
            reject(new DOMException("Cancelled", "AbortError"));
          }, { once: true });
        });
      }
      if (arguments_[0] === "--version") return result("0.15.0");
      if (arguments_[0] === "status") return result("pid: 7");
      if (arguments_.join(" ") === "permissions status --json") {
        return result('{"ok":true,"accessibility":false,"screen_recording":false,"screen_recording_capturable":false}');
      }
      throw new Error("Unexpected command invocation.");
    });
    const runtime = new ComputerRuntime({
      platform: "darwin",
      runner: { run },
      permissionGrantSettleMs: 0,
      permissionGrantReuseMs: 15_000,
      now: () => 1_000,
      permissionGrantPlan: ({ executablePath }) => ({
        command: executablePath,
        arguments: ["consent", "request"]
      })
    });

    await runtime.grantPermissions();
    await runtime.grantPermissions();

    expect(run.mock.calls.filter(([request]) =>
      (request.arguments ?? []).join(" ") === "consent request")).toHaveLength(1);
    expect(grantSignal?.aborted).toBe(false);
    runtime.cancelPermissionGrant();
    expect(grantSignal?.aborted).toBe(true);
  });

  it("opens only the fixed macOS pane selected by a permission capability", async () => {
    const runner = queuedRunner([result()]);
    const runtime = new ComputerRuntime({ platform: "darwin", runner });

    await runtime.openPermissionSettings("screenRecording");

    expect(runner.run).toHaveBeenCalledWith(expect.objectContaining({
      command: "/usr/bin/open",
      arguments: ["x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"],
      timeoutMs: 5_000
    }));
  });

  it("never exposes the macOS settings opener on another service-node platform", async () => {
    const runner = queuedRunner([]);
    const runtime = new ComputerRuntime({ platform: "linux", runner });

    await expect(runtime.openPermissionSettings("accessibility")).rejects.toMatchObject({
      code: "unsupported_platform"
    });
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("rejects explicit actions on unsupported platforms", async () => {
    const runner = queuedRunner([]);
    const runtime = new ComputerRuntime({ platform: "aix", runner });

    await expect(runtime.install()).rejects.toMatchObject({
      name: "ComputerRuntimeActionError",
      code: "unsupported_platform"
    });
    expect(runner.run).not.toHaveBeenCalled();
  });
});

describe("compareSemver", () => {
  it("compares stable semantic version cores", () => {
    expect(compareSemver("0.12.1", "0.12.2")).toBe(-1);
    expect(compareSemver("v0.12.2", "0.12.2")).toBe(0);
    expect(compareSemver("1.0.0", "0.99.99")).toBe(1);
  });
});

describe("ComputerRuntime update lifecycle", () => {
  it("quietly verifies a stable tag and current-platform asset, then serves the cached result", async () => {
    const runner = queuedRunner([result("driver 0.12.0")]);
    const fetchImpl = updateFetch("0.13.0", "linux", "x64");
    const runtime = new ComputerRuntime({ platform: "linux", architecture: "x64", runner });

    await expect(runtime.checkForUpdate({ fetchImpl })).resolves.toEqual({
      currentVersion: "0.12.0",
      latestVersion: "0.13.0",
      updateAvailable: true,
      updating: false
    });
    await expect(runtime.checkForUpdate({ fetchImpl })).resolves.toMatchObject({ updateAvailable: true });
    expect(runner.run).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("returns a recovered Windows driver update to both callers after the negative cache expires", async () => {
    const runner = queuedRunner([result("driver 0.12.0"), result("driver 0.12.0")]);
    const verified = updateFetch("0.13.0", "win32", "x64");
    let release!: () => void;
    const responseReady = new Promise<void>(resolve => { release = resolve; });
    const fetchImpl = vi.fn<typeof fetch>(async (input, options) => { await responseReady; return verified(input, options); })
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const runtime = new ComputerRuntime({ platform: "win32", architecture: "x64", runner });
    const now = vi.spyOn(Date, "now").mockReturnValue(1_900_000_000_000);
    try {
      await expect(runtime.checkForUpdate({ fetchImpl })).resolves.toMatchObject({ currentVersion: "0.12.0", updateAvailable: false });
      await expect(runtime.checkForUpdate({ fetchImpl })).resolves.toMatchObject({ updateAvailable: false });
      expect(fetchImpl).toHaveBeenCalledOnce();
      now.mockReturnValue(1_900_000_000_000 + 600_001);
      const adopted = vi.fn();
      const first = runtime.checkForUpdate({ fetchImpl }).then(adopted);
      const reopened = runtime.checkForUpdate({ fetchImpl });
      await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
      expect(adopted).not.toHaveBeenCalled();
      release();
      const recovered = { currentVersion: "0.12.0", latestVersion: "0.13.0", updateAvailable: true, updating: false };
      await expect(reopened).resolves.toEqual(recovered);
      await first;
      expect(adopted).toHaveBeenCalledExactlyOnceWith(recovered);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally { release(); now.mockRestore(); }
  });

  it("pins the reverified target through installation and publishes bounded progress phases", async () => {
    const runner = queuedRunner([
      result("driver 0.12.0"),
      result("installed"),
      result("driver 0.13.0"),
      result("pid: 15")
    ]);
    const fetchImpl = updateFetch("0.13.0", "linux", "x64");
    const installPlan = vi.fn(({ targetVersion }: { targetVersion?: string }) => ({
      command: "/trusted/installer",
      arguments: [],
      extraEnvironment: targetVersion === undefined ? undefined : { CUA_DRIVER_RS_VERSION: targetVersion }
    }));
    const progress: string[] = [];
    const runtime = new ComputerRuntime({
      platform: "linux",
      architecture: "x64",
      runner,
      installPlan
    });

    await runtime.checkForUpdate({ fetchImpl });
    await expect(runtime.update({
      fetchImpl,
      onProgress: (event) => progress.push(event.phase)
    })).resolves.toMatchObject({ status: { version: "0.13.0" } });

    expect(installPlan).toHaveBeenCalledWith(expect.objectContaining({ targetVersion: "0.13.0" }));
    expect(runner.run).toHaveBeenNthCalledWith(2, expect.objectContaining({
      command: "/trusted/installer",
      extraEnvironment: expect.objectContaining({ CUA_DRIVER_RS_VERSION: "0.13.0" })
    }));
    expect(progress).toEqual(["downloading", "installing", "done"]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("authenticates catalog requests from bounded GitHub environment without returning the token", async () => {
    const runner = queuedRunner([result("driver 0.12.0")]);
    const fetchImpl = updateFetch("0.13.0", "linux", "x64");
    const runtime = new ComputerRuntime({
      platform: "linux",
      architecture: "x64",
      environment: { GITHUB_TOKEN: "release-catalog-token" },
      runner
    });

    const update = await runtime.checkForUpdate({ fetchImpl });

    for (const [, init] of fetchImpl.mock.calls) {
      expect(init?.headers).toMatchObject({ Authorization: "Bearer release-catalog-token" });
    }
    expect(JSON.stringify(update)).not.toContain("release-catalog-token");
  });

  it("requires a cached verified target before update and never discovers one as a side effect", async () => {
    const runner = queuedRunner([]);
    const fetchImpl = updateFetch("0.13.0", "linux", "x64");
    const runtime = new ComputerRuntime({ platform: "linux", architecture: "x64", runner });

    await expect(runtime.update({ fetchImpl })).rejects.toMatchObject({ code: "no_verified_update" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(runner.run).not.toHaveBeenCalled();
  });

  it.each([
    ["unknown", "AMD64", " arm64 ", "arm64"],
    ["", "x86", "AMD64", "x64"],
    ["unknown", "AARCH64", "", "arm64"],
    [" UNKNOWN ", "amd64", "unrecognized", "x64"],
    ["x86_64", "arm64", "ARM64", "x64"],
    ["arm64", "x86", "AMD64", "arm64"]
  ])("verifies the Windows host binary for machine=%s process=%s native=%s", async (architecture, processArch, native, expected) => {
    const runner = queuedRunner([result("driver 0.12.0")]);
    const runtime = new ComputerRuntime({
      platform: "win32", architecture, runner,
      environment: { PROCESSOR_ARCHITEW6432: native, PROCESSOR_ARCHITECTURE: processArch }
    });
    const asset = expected === "arm64" ? "windows-arm64.zip" : "windows-x86_64.zip";
    expect(computerDriverReleaseAssetName("0.13.0", "win32", runtime.platformSummary().architecture))
      .toBe("cua-driver-rs-0.13.0-" + asset);
    const fetchImpl = updateFetch("0.13.0", "win32", expected);
    await expect(runtime.checkForUpdate({ fetchImpl })).resolves.toMatchObject({
      latestVersion: "0.13.0", updateAvailable: true
    });
  });

  it("uses WOW64 for an unknown Windows machine only and never masks a known unsupported machine", () => {
    try {
      vi.stubEnv("PROCESSOR_ARCHITEW6432", "ARM64");
      vi.stubEnv("PROCESSOR_ARCHITECTURE", "AMD64");
      expect(computerDriverReleaseAssetName("1.2.3", "win32", "unknown")).toBe("cua-driver-rs-1.2.3-windows-arm64.zip");
      expect(computerDriverReleaseAssetName("1.2.3", "win32", "riscv64")).toBeUndefined();
      expect(computerDriverReleaseAssetName("1.2.3", "linux", "ia32")).toBeUndefined();
      expect(computerDriverReleaseAssetName("1.2.3", "linux", "unknown"))
        .toBe(computerDriverReleaseAssetName("1.2.3", "linux", process.arch));
    } finally { vi.unstubAllEnvs(); }
  });

  it("maps official release assets for every supported host family", () => {
    expect(computerDriverReleaseAssetName("1.2.3", "darwin", "arm64"))
      .toBe("cua-driver-rs-1.2.3-darwin-universal.tar.gz");
    expect(computerDriverReleaseAssetName("1.2.3", "linux", "aarch64"))
      .toBe("cua-driver-rs-1.2.3-linux-arm64-binary.tar.gz");
    expect(computerDriverReleaseAssetName("1.2.3", "win32", "amd64"))
      .toBe("cua-driver-rs-1.2.3-windows-x86_64.zip");
  });
});

function queuedRunner(
  responses: readonly (ComputerCommandResult | Error)[]
): { readonly run: ReturnType<typeof vi.fn<ComputerCommandRunner["run"]>> } {
  const queue = [...responses];
  const run = vi.fn(async (_request: ComputerCommandRequest) => {
    _request.onSpawn?.(123);
    const next = queue.shift();
    if (next === undefined) throw new Error("Unexpected command invocation.");
    if (next instanceof Error) throw next;
    return next;
  });
  return { run };
}

describe("ComputerRuntime idle updates", () => {
  const posixIdle = result("  1  0 /sbin/init\n  12  1 /opt/cua-driver daemon");
  const windowsIdle = result(JSON.stringify([{ ProcessId: 1, Name: "explorer.exe" }]));
  const homeDirectory = "/fixture-no-real-driver";
  const pathExists = () => true;
  const arch = { architecture: "x64", homeDirectory, pathExists };
  const environment = { LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local", GH_TOKEN: "private-token" };

  it.each(["linux", "win32", "darwin"] as const)("pins a stable %s release, checks twice and never configures other clients", async platform => {
    const snapshot = platform === "win32" ? windowsIdle : posixIdle;
    const permission = result(JSON.stringify({
      accessibility: true, screen_recording: true, source: { attribution: "driver-daemon" }
    }));
    const runner = queuedRunner([
      result("cua-driver 0.12.2"), snapshot, result("0.12.2"), result("running pid 23"),
      ...(platform === "darwin" ? [permission] : []),
      snapshot, result("installed"), result("0.13.0"), result("running pid 23"),
      ...(platform === "darwin" ? [permission] : [])
    ]);
    const fetchImpl = updateFetch("0.13.0", platform, "x64");
    const runtime = new ComputerRuntime({ ...arch, environment, platform, runner, fetchImpl });
    const onProgress = vi.fn();
    await expect(runtime.updateWhileIdle({ onProgress })).resolves.toMatchObject({
      kind: "updated", fromVersion: "0.12.2", version: "0.13.0", permissionsNeedAttention: false,
      status: { installed: true, version: "0.13.0" }
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(fetchImpl.mock.calls)).not.toContain("private-token");
    expect(onProgress.mock.calls.map(([event]) => event.phase)).toEqual(["downloading", "installing", "done"]);
    expect(onProgress.mock.calls[0]?.[0]).toMatchObject({ totalBytes: 12_345 });
    const plan = runner.run.mock.calls.find(([request]) => request.extraEnvironment)?.[0];
    expect(plan).toMatchObject({
      extraEnvironment: { CUA_DRIVER_RS_VERSION: "0.13.0" }, timeoutMs: 600_000, killProcessTree: true
    });
    if (platform === "win32") {
      expect(plan?.arguments?.at(-1)).toContain("-NoAutoStart -NoPathUpdate -NoConnect -NoTest");
      expect(plan).toMatchObject({ maximumDescendantProcesses: 16, idleTimeoutMs: 600_000 });
    } else {
      expect(plan?.arguments?.at(-1)).toContain("--no-modify-path --no-connect --no-test");
    }
    expect(argumentsFor(runner).filter(args => ["stop", "start", "permissions grant"].includes((args as string[]).join(" ")))).toEqual([]);
    expect(runtime.backgroundInstallation).toBeUndefined();
  });

  it.each([
    ["driver-daemon", true, true], ["launcher", true, false], ["driver-daemon", false, false]
  ] as const)("only reports a revoked live macOS grant for %s after granted=%s", async (source, granted, attention) => {
    const permission = (live: boolean, attribution: string) => result(JSON.stringify({
      accessibility: true, screen_recording: true, screen_recording_capturable: live, source: { attribution }
    }));
    const runner = queuedRunner([
      result("0.12.2"), posixIdle, result("0.12.2"), result("running pid 51"), permission(granted, "driver-daemon"),
      posixIdle, result("installed"), result("0.13.0"), result("running pid 51"), permission(false, source)
    ]);
    const runtime = new ComputerRuntime({ ...arch, platform: "darwin", runner, fetchImpl: updateFetch("0.13.0", "darwin", "x64") });
    await expect(runtime.updateWhileIdle()).resolves.toMatchObject({
      kind: "updated", permissionsNeedAttention: attention, status: { permissions: { status: "missing", source } }
    });
    expect(argumentsFor(runner).filter(args => (args as string[])[0] === "permissions")).toEqual([
      ["permissions", "status", "--json"], ["permissions", "status", "--json"]
    ]);
  });

  it.each([
    ["linux", result(" 74 1 /opt/cua-driver mcp --device local")],
    ["linux", result("")],
    ["linux", { ...posixIdle, stdoutTruncated: true }],
    ["win32", result(JSON.stringify({ ProcessId: 81, Name: "CUA-DRIVER.EXE" }))],
    ["win32", result(JSON.stringify({ ProcessId: 82, CommandLine: '"C:\\My Tools\\Cua-Driver.exe" mcp' }))],
    ["win32", result("bad snapshot")],
    ["darwin", result("permission denied", "", 1)]
  ] as const)("treats a busy or unavailable %s process list as busy before any network request", async (platform, snapshot) => {
    const runner = queuedRunner([result("0.12.2"), snapshot]);
    const fetchImpl = vi.fn<typeof fetch>();
    const runtime = new ComputerRuntime({ ...arch, environment, platform, runner, fetchImpl });
    await expect(runtime.updateWhileIdle()).resolves.toEqual({ kind: "busy" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(runner.run).toHaveBeenCalledTimes(2);
  });

  it("never installs a missing, custom, PATH-only or package-managed driver", async () => {
    const runner = queuedRunner([]);
    const fetchImpl = vi.fn<typeof fetch>();
    for (const options of [{ pathExists: () => false }, { executablePath: "/custom" },
      { pathExists: (name: string) => name.startsWith("/opt/homebrew/") }]) {
      const runtime = new ComputerRuntime({ ...arch, platform: "darwin", runner, fetchImpl, ...options });
      await expect(runtime.updateWhileIdle()).resolves.toEqual({ kind: "unavailable" });
    }
    expect(runner.run).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["0.86.99", "0.87.0", "1.0.0"])("guards the idle driver series before inspecting assets for %s", async version => {
    const runner = queuedRunner([result("0.12.2"), posixIdle]);
    const fetchImpl = updateFetch(version, "linux", "x64");
    const runtime = new ComputerRuntime({ ...arch, platform: "linux", runner, fetchImpl });
    const shouldSkip = vi.fn(() => true);
    await expect(runtime.updateWhileIdle({ shouldSkip })).resolves.toEqual({ kind: "skipped", version });
    expect(shouldSkip).toHaveBeenCalledTimes(version === "0.86.99" ? 1 : 0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(runner.run).toHaveBeenCalledTimes(2);
  });

  it("keeps idle metadata out of the explicit update cache and skips failed versions before probing an asset", async () => {
    const runner = queuedRunner([result("0.12.2"), posixIdle]);
    const fetchImpl = updateFetch("0.13.0", "linux", "x64");
    const runtime = new ComputerRuntime({ ...arch, platform: "linux", runner, fetchImpl });
    const pending = runtime.updateWhileIdle({ shouldSkip: version => version === "0.13.0" });
    await expect(runtime.updateWhileIdle()).resolves.toEqual({ kind: "busy" });
    await expect(pending).resolves.toEqual({ kind: "skipped", version: "0.13.0" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(runtime.update()).rejects.toMatchObject({ code: "no_verified_update" });
  });

  it.each(["version", "foreign", "session", "owner"] as const)("yields to changed %s right before install", async reason => {
    const runner = queuedRunner([
      result("0.12.2"), posixIdle, result(reason === "version" ? "0.14.0" : "0.12.2"), result("running"),
      reason === "foreign" ? result("2 1 /opt/cua-driver mcp") : posixIdle
    ]);
    const fetchImpl = updateFetch("0.13.0", "linux", "x64");
    const runtime = new ComputerRuntime({ ...arch, platform: "linux", runner, fetchImpl });
    const original = runner.run.getMockImplementation()!;
    runner.run.mockImplementation(async request => {
      if (reason === "session" && runner.run.mock.calls.length === 5) runtime.retainDriverSession();
      return original(request);
    });
    const onProgress = vi.fn();
    await expect(runtime.updateWhileIdle({
      isBusy: () => reason === "owner" && runner.run.mock.calls.length === 5, onProgress
    })).resolves.toEqual({ kind: "busy" });
    expect(onProgress).not.toHaveBeenCalled();
    expect(runner.run.mock.calls.some(([request]) => request.extraEnvironment !== undefined)).toBe(false);
  });

  it("joins the reserved install once, defers to foreground work and never replaces an active driver", async () => {
    const runner = queuedRunner([
      result("0.12.2"), posixIdle, result("0.12.2"), result("running"), posixIdle,
      result("installed"), result("0.13.0"), result("running")
    ]);
    const fetchImpl = updateFetch("0.13.0", "linux", "x64");
    const runtime = new ComputerRuntime({ ...arch, platform: "linux", runner, fetchImpl });
    await expect(runtime.updateWhileIdle({ isBusy: () => true })).resolves.toEqual({ kind: "busy" });
    expect(runner.run).not.toHaveBeenCalled();
    let joined: ReturnType<ComputerRuntime["update"]> | undefined;
    let standby: Promise<void> | undefined;
    const pending = runtime.updateWhileIdle({ onProgress: event => {
      if (event.phase !== "downloading") return;
      joined = runtime.update({ joinOnly: true });
      standby = runtime.backgroundInstallation;
    } });
    await expect(pending).resolves.toMatchObject({ kind: "updated", version: "0.13.0" });
    await expect(joined).resolves.toMatchObject({ status: { version: "0.13.0" } });
    await expect(standby).resolves.toBeUndefined();
    expect(runner.run.mock.calls.filter(([request]) => request.extraEnvironment)).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each(["current", "prerelease", "server"] as const)("does not enter an installer for a %s response", async reason => {
    const runner = queuedRunner([result("0.12.2"), posixIdle]);
    const fetchImpl = updateFetch(reason === "current" ? "0.12.2" : "0.13.0", "linux", "x64");
    if (reason === "server") fetchImpl.mockResolvedValueOnce(new Response("", { status: 503 }));
    if (reason === "prerelease") {
      const fetchRelease = fetchImpl.getMockImplementation()!;
      fetchImpl.mockImplementation(async (input, init) => {
        const response = await fetchRelease(input, init);
        if (String(input).includes("matching-refs")) return response;
        return Response.json({ ...await response.json(), prerelease: true });
      });
    }
    const runtime = new ComputerRuntime({ ...arch, platform: "linux", runner, fetchImpl });
    await expect(runtime.updateWhileIdle()).resolves.toEqual({ kind: reason === "current" ? "current" : "check_failed" });
    expect(runner.run).toHaveBeenCalledTimes(2);
  });

  it("distinguishes bad release metadata, wrong installed versions, and a cancelled installation", async () => {
    const bad = updateFetch("0.13.0", "win32", "x64");
    const host = { ...arch, platform: "linux" as const };
    const plan = [result("0.12.2"), posixIdle, result("0.12.2"), result("running"), posixIdle];
    const runner = queuedRunner(plan);
    await expect(new ComputerRuntime({ ...host, runner, fetchImpl: bad }).updateWhileIdle())
      .resolves.toEqual({ kind: "check_failed" });
    expect(runner.run).toHaveBeenCalledTimes(2);
    const fetchImpl = updateFetch("0.13.0", "linux", "x64");
    const stale = queuedRunner([...plan, result("installed"), result("0.12.2"), result("running")]);
    await expect(new ComputerRuntime({ ...host, runner: stale, fetchImpl }).updateWhileIdle())
      .resolves.toEqual({ kind: "install_failed", version: "0.13.0" });
    const abort = new AbortController();
    const cancelled = queuedRunner(plan);
    const runtime = new ComputerRuntime({ ...host, runner: cancelled, fetchImpl });
    const pending = runtime.updateWhileIdle({
      signal: abort.signal, onProgress: event => { if (event.phase === "downloading") abort.abort(); }
    });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(runtime.backgroundInstallation).toBeUndefined();
    expect(cancelled.run).toHaveBeenCalledTimes(5);
  });
});

function updateFetch(
  version: string,
  platform: NodeJS.Platform,
  architecture: string
): ReturnType<typeof vi.fn<typeof fetch>> {
  const assetName = computerDriverReleaseAssetName(version, platform, architecture);
  return vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (url.includes("matching-refs")) {
      return new Response(JSON.stringify([{ ref: `refs/tags/cua-driver-rs-v${version}` }]), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return new Response(JSON.stringify({
      tag_name: `cua-driver-rs-v${version}`,
      draft: false,
      assets: [{ name: assetName, state: "uploaded", size: 12_345 }]
    }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  });
}

function argumentsFor(runner: ComputerCommandRunner & { readonly run: ReturnType<typeof vi.fn> }): unknown[] {
  return runner.run.mock.calls.map(([request]) => (request as ComputerCommandRequest).arguments ?? []);
}

function result(
  stdout = "",
  stderr = "",
  exitCode: number | null = 0,
  stdoutTruncated = false,
  stderrTruncated = false
): ComputerCommandResult {
  return {
    stdout,
    stderr,
    stdoutTruncated,
    stderrTruncated,
    exitCode,
    signal: null
  };
}
