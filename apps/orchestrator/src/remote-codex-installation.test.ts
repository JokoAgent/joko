import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { RemoteProcessHandle, RemoteProcessStartRequest, RemoteProcessTransportPort } from "@joko/remote-ssh";
import { describe, expect, it } from "vitest";

import {
  REMOTE_CODEX_BINARY_SUFFIX,
  REMOTE_CODEX_EXPECTED_VERSION,
  REMOTE_CODEX_EXPECTED_VERSION_OUTPUT,
  REMOTE_CODEX_PROFILE_SUFFIX,
  REMOTE_CODEX_SENTINEL_SUFFIX,
  installRemoteCodex,
  probeRemoteCodexInstallation,
  uninstallRemoteCodex
} from "./remote-codex-installation.js";
import { LOCAL_CODEX_RUNTIME_ASSETS, codexPackageDownloadUrl } from "./local-codex-runtime.js";
import { mkdtemp } from "./test-paths.js";

describe("remote Codex installation", () => {
  it("requires the Joko sentinel, managed standalone layout, and exact fixed version", async () => {
    const processes = new ScriptedProcesses([probeOutput("ready", REMOTE_CODEX_EXPECTED_VERSION_OUTPUT)]);
    await expect(probeRemoteCodexInstallation(processes, "/srv/project", () => undefined)).resolves.toMatchObject({
      state: "ready",
      workspaceRoot: "/srv/project-real",
      profileRoot: "/home/test/.joko/runtime/v1/codex-home",
      installedVersion: REMOTE_CODEX_EXPECTED_VERSION
    });
    expect(processes.requests[0]).toMatchObject({ executable: "/bin/sh", cwd: "/srv/project", args: ["-c", expect.stringContaining(".joko-runtime-ready-v1")] });

    const missing = new ScriptedProcesses([probeOutput("not_installed", "codex-cli 9.9.9")]);
    await expect(probeRemoteCodexInstallation(missing, "/", () => undefined)).resolves.toMatchObject({ state: "not_installed", installedVersion: "9.9.9" });
    const stale = new ScriptedProcesses([probeOutput("ready", "codex-cli 0.159.2")]);
    await expect(probeRemoteCodexInstallation(stale, "/", () => undefined)).rejects.toThrow(/invalid metadata/);
  });

  it("verifies each supported complete archive before extraction and publishes the staged package", async () => {
    const processes = new ScriptedProcesses([
      { stdout: "JOKO_PHASE probing\nJOKO_PHASE downloading\nJOKO_PHASE installing\nJOKO_PHASE validating\nJOKO_PHASE complete\n", exitCode: 0 },
      probeOutput("ready", REMOTE_CODEX_EXPECTED_VERSION_OUTPUT)
    ]);
    const phases: string[] = [];
    await expect(installRemoteCodex(processes, {
      reinstall: true,
      assertCurrent: () => undefined,
      onPhase: (phase) => phases.push(phase)
    })).resolves.toMatchObject({ state: "ready" });
    expect(phases).toEqual(["probing", "downloading", "installing", "validating", "complete"]);
    const script = processes.inputs[0] ?? "";
    for (const platform of ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"]) {
      const asset = LOCAL_CODEX_RUNTIME_ASSETS[platform]!;
      expect(script).toContain(`url='${codexPackageDownloadUrl(asset)}'; size=${asset.size}; digest='${asset.sha256}'`);
    }
    expect(script).toContain('case "$checksum" in "$digest"[[:space:]]*)');
    expect(script.indexOf('case "$checksum"')).toBeLessThan(script.indexOf('tar -xzf "$archive"'));
    expect(script).toContain("bin/codex-code-mode-host codex-path/rg");
    expect(script).toContain(".joko-install-lock");
    expect(script).toContain('mv "$stage/packages" "$next"');
    expect(script).toContain('mv "$profile/packages" "$previous"');
    expect(script).toContain('if [ "$new_moved" -eq 1 ]; then rm -rf "$profile/packages"; fi');
    expect(script).toContain('if [ "$old_moved" -eq 1 ] && [ -e "$previous" ]; then mv "$previous" "$profile/packages"');
    const finalValidation = script.indexOf(`= "${REMOTE_CODEX_EXPECTED_VERSION_OUTPUT}" ] || exit 47`);
    const sentinelCommit = script.indexOf(".joko-runtime-ready-v1.tmp");
    expect(finalValidation).toBeGreaterThan(-1);
    expect(sentinelCommit).toBeGreaterThan(finalValidation);
    expect(script).not.toContain("auth.json");
    expect(script).not.toMatch(/\.bashrc|\.zshrc|\.profile/u);
    expect(script).not.toContain("export PATH=");
  });

  it("uninstalls only the admission sentinel and confirms the result with the shared probe", async () => {
    const processes = new ScriptedProcesses([
      { stdout: "", exitCode: 0 },
      probeOutput("not_installed", REMOTE_CODEX_EXPECTED_VERSION_OUTPUT)
    ]);
    await expect(uninstallRemoteCodex(processes, () => undefined)).resolves.toMatchObject({ state: "not_installed" });
    const script = processes.requests[0]?.args[1] ?? "";
    expect(script).toContain("rm -f \"$sentinel\"");
    expect(script).not.toContain("rm -rf \"$profile\"");
    expect(script).not.toMatch(/kill|pkill/u);
  });

  it.runIf(process.platform !== "win32")("uses canonical HOME and retires a dead legacy install owner during uninstall", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "joko-codex-install-owner-")));
    const profile = join(home, REMOTE_CODEX_PROFILE_SUFFIX);
    const sentinel = join(home, REMOTE_CODEX_SENTINEL_SUFFIX);
    const packageRoot = dirname(dirname(join(home, REMOTE_CODEX_BINARY_SUFFIX)));
    const lock = join(profile, ".joko-install-lock");
    const processes: RemoteProcessTransportPort = {
      open: async request => spawn(request.executable, [...request.args], {
        cwd: request.cwd, env: { ...process.env, HOME: `${home}/` }, stdio: "pipe"
      })
    };
    try {
      for (const directory of ["bin", "codex-path", "codex-resources"]) await mkdir(join(packageRoot, directory), { recursive: true, mode: 0o700 });
      for (const entry of ["bin/codex", "bin/codex-code-mode-host", "codex-path/rg"]) {
        await writeFile(join(packageRoot, entry), `#!/bin/sh\nprintf '%s\\n' '${REMOTE_CODEX_EXPECTED_VERSION_OUTPUT}'\n`, { mode: 0o700 });
      }
      await writeFile(join(packageRoot, "codex-package.json"), "{}", { mode: 0o600 });
      await writeFile(sentinel, `joko-codex-runtime-v1:${REMOTE_CODEX_EXPECTED_VERSION}\n`, { mode: 0o600 });
      await expect(probeRemoteCodexInstallation(processes, home, () => undefined)).resolves.toMatchObject({ state: "ready", profileRoot: profile });

      await mkdir(lock, { mode: 0o700 });
      await writeFile(join(lock, "pid"), `${process.pid}\n`, { mode: 0o600 });
      await expect(uninstallRemoteCodex(processes, () => undefined)).rejects.toMatchObject({ code: "busy" });
      expect(await readFile(sentinel, "utf8")).toContain(REMOTE_CODEX_EXPECTED_VERSION);

      const previousOwner = spawn("/bin/sh", ["-c", "exit 0"]);
      await once(previousOwner, "exit");
      expect(previousOwner.pid).toBeDefined();
      await writeFile(join(lock, "pid"), `${previousOwner.pid}\n`, { mode: 0o600 });
      await expect(uninstallRemoteCodex(processes, () => undefined)).resolves.toMatchObject({ state: "not_installed", profileRoot: profile });
      await expect(readFile(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(packageRoot, "codex-package.json"), "utf8")).toBe("{}");
    } finally { await rm(home, { recursive: true, force: true }); }
  });
});

interface ProcessResult { readonly stdout: string | Buffer; readonly exitCode: number }

class ScriptedProcesses implements RemoteProcessTransportPort {
  readonly requests: RemoteProcessStartRequest[] = [];
  readonly inputs: string[] = [];
  readonly #results: ProcessResult[];

  constructor(results: ProcessResult[]) { this.#results = [...results]; }

  async open(request: RemoteProcessStartRequest): Promise<RemoteProcessHandle> {
    const result = this.#results.shift();
    if (result === undefined) throw new Error("Unexpected remote process request.");
    this.requests.push(request);
    const process = new FixtureProcess((input) => this.inputs.push(input), result);
    return process;
  }
}

class FixtureProcess extends EventEmitter implements RemoteProcessHandle {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  readonly pid = 42;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  #input = "";
  #finished = false;

  constructor(onInput: (input: string) => void, result: ProcessResult) {
    super();
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => { this.#input += Buffer.from(chunk).toString("utf8"); callback(); },
      final: (callback) => {
        onInput(this.#input);
        queueMicrotask(() => {
          this.stdout.write(result.stdout);
          this.finish(result.exitCode);
        });
        callback();
      }
    });
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (this.#finished) return false;
    this.signalCode = typeof signal === "string" ? signal : "SIGTERM";
    this.finish(null);
    return true;
  }

  private finish(code: number | null): void {
    if (this.#finished) return;
    this.#finished = true;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, this.signalCode);
  }
}

function probeOutput(state: "ready" | "not_installed", version: string): ProcessResult {
  return {
    stdout: Buffer.from([
      "/srv/project-real",
      "/home/test/.joko/runtime/v1/codex-home",
      `/home/test/${REMOTE_CODEX_BINARY_SUFFIX}`,
      version,
      state,
      ""
    ].join("\0"), "utf8"),
    exitCode: 0
  };
}
