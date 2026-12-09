import { spawn, execFile, type ChildProcess } from "node:child_process";
import { constants as fsConstants, existsSync } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { dirname, join, posix, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { LocalRuntimeError } from "./errors.js";
import { managedRuntimeBinary, runtimeRoot, supportsManagedRuntimeInstall } from "./installer.js";
import { OllamaLoopbackClient } from "./ollama-client.js";
import { runtimeAbortReason, waitForRuntimeOperation } from "./runtime-wait.js";
import { assertActiveOwner, assertPathWithin, localRuntimeEnvironment } from "./security.js";
import type { LocalRuntimeCapabilities, LocalRuntimeStatus, RuntimeOwnerGeneration } from "./types.js";

const MAC_APPLICATION = "/Applications/Ollama.app";
const MAC_OPEN = "/usr/bin/open";
const START_TIMEOUT_MS = 15_000;
const START_POLL_MS = 400;
const LINUX_STANDARD_CLI_DIRS = ["/usr/local/bin", "/usr/bin", "/bin"] as const;
const MAX_LINUX_PATH_ENTRIES = 64;

export interface LinuxExecutableProbeFs {
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<{ isFile(): boolean; isDirectory(): boolean; mode: number }>;
  access(path: string, mode?: number): Promise<void>;
}

const DEFAULT_LINUX_PROBE_FS: LinuxExecutableProbeFs = {
  realpath: (filePath) => realpath(filePath),
  stat: (filePath) => stat(filePath),
  access: (filePath, mode) => access(filePath, mode)
};

function isSafePosixDirectory(value: string): boolean {
  if (value.length === 0 || value.includes("\0") || !posix.isAbsolute(value)) return false;
  const segments = value.split("/");
  return !segments.some((segment) => segment === "." || segment === "..");
}

export function linuxOllamaCliCandidates(environment: NodeJS.ProcessEnv = process.env): readonly string[] {
  const directories: string[] = [];
  const home = environment["HOME"]?.trim();
  if (home !== undefined && isSafePosixDirectory(home)) {
    directories.push(posix.join(home, ".local", "bin"));
  }
  directories.push(...LINUX_STANDARD_CLI_DIRS);
  const pathValue = environment["PATH"];
  if (pathValue !== undefined) {
    let added = 0;
    for (const entry of pathValue.split(":")) {
      const trimmed = entry.trim();
      if (!isSafePosixDirectory(trimmed)) continue;
      directories.push(trimmed);
      added += 1;
      if (added >= MAX_LINUX_PATH_ENTRIES) break;
    }
  }
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const directory of directories) {
    const candidate = posix.join(directory, "ollama");
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    candidates.push(candidate);
  }
  return candidates;
}

async function isSafeLinuxExecutable(
  filePath: string,
  probeFs: LinuxExecutableProbeFs,
  enforcePosixModes: boolean
): Promise<boolean> {
  try {
    const candidateDir = filePath.includes("/") ? posix.dirname(filePath) : dirname(filePath);
    if (enforcePosixModes) {
      const candidateDirStat = await probeFs.stat(candidateDir);
      if (!candidateDirStat.isDirectory() || (candidateDirStat.mode & 0o002) !== 0) return false;
    }
    const resolvedFile = await probeFs.realpath(filePath);
    const targetStat = await probeFs.stat(resolvedFile);
    if (!targetStat.isFile()) return false;
    if (enforcePosixModes) {
      if ((targetStat.mode & 0o111) === 0 || (targetStat.mode & 0o002) !== 0) return false;
      const resolvedDir = resolvedFile.includes("/") ? posix.dirname(resolvedFile) : dirname(resolvedFile);
      const resolvedDirStat = await probeFs.stat(resolvedDir);
      if (!resolvedDirStat.isDirectory() || (resolvedDirStat.mode & 0o002) !== 0) return false;
    }
    await probeFs.access(resolvedFile, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findLinuxOllamaCliBinary(
  environment: NodeJS.ProcessEnv = process.env,
  options: {
    readonly exists?: (path: string) => boolean;
    readonly signal?: AbortSignal;
    readonly fs?: LinuxExecutableProbeFs;
    readonly enforcePosixModes?: boolean;
  } = {}
): Promise<string | undefined> {
  if (options.signal?.aborted) throw runtimeAbortReason(options.signal);
  const candidates = linuxOllamaCliCandidates(environment);
  if (options.exists !== undefined) {
    for (const candidate of candidates) {
      if (options.signal?.aborted) throw runtimeAbortReason(options.signal);
      if (options.exists(candidate)) {
        if (options.signal?.aborted) throw runtimeAbortReason(options.signal);
        return candidate;
      }
    }
    return undefined;
  }
  const probeFs = options.fs ?? DEFAULT_LINUX_PROBE_FS;
  const enforcePosixModes = options.enforcePosixModes ?? (process.platform !== "win32");
  for (const candidate of candidates) {
    if (options.signal?.aborted) throw runtimeAbortReason(options.signal);
    const safe = await isSafeLinuxExecutable(candidate, probeFs, enforcePosixModes);
    if (options.signal?.aborted) throw runtimeAbortReason(options.signal);
    if (safe) return candidate;
  }
  return undefined;
}

export interface RuntimeLauncherOptions {
  readonly client: Pick<OllamaLoopbackClient, "version">;
  readonly dataRoot: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: NodeJS.Architecture;
  readonly environment?: NodeJS.ProcessEnv;
  readonly exists?: (path: string) => boolean;
  readonly spawnProcess?: typeof spawn;
  readonly openApplication?: () => Promise<void>;
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}

interface RuntimeLaunchTarget {
  readonly source: "application" | "cli" | "managed_sidecar";
  readonly binary?: string;
}

interface ManagedOllamaProcess {
  readonly handle: ChildProcess;
  readonly stopped: Promise<void>;
  readonly interruption: AbortController;
}

function capabilities(input: { readonly install: boolean; readonly start: boolean; readonly ready: boolean }): LocalRuntimeCapabilities {
  return {
    canInstall: input.install,
    canStart: input.start,
    canListModels: input.ready,
    canPullModels: input.ready,
    canDeleteModels: input.ready,
    canPausePulls: input.ready
  };
}

function fixedCliCandidates(platform: NodeJS.Platform, environment: NodeJS.ProcessEnv): readonly string[] {
  if (platform === "win32") {
    return [
      ...(environment["LOCALAPPDATA"] === undefined ? [] : [join(environment["LOCALAPPDATA"], "Programs", "Ollama", "ollama.exe")]),
      ...(environment["PROGRAMFILES"] === undefined ? [] : [join(environment["PROGRAMFILES"], "Ollama", "ollama.exe")])
    ];
  }
  return ["/opt/homebrew/bin/ollama", "/usr/local/bin/ollama", "/usr/bin/ollama"];
}

function openMacApplication(env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    execFile(MAC_OPEN, ["-g", "-j", MAC_APPLICATION, "--args", "hidden"], { timeout: 5_000, env }, (error) => {
      if (error === null) resolvePromise();
      else reject(new LocalRuntimeError("START_FAILED", "The local runtime application could not be opened."));
    });
  });
}

export class OllamaRuntimeLauncher {
  private readonly platform: NodeJS.Platform;
  private readonly arch: NodeJS.Architecture;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly exists: (path: string) => boolean;
  private readonly spawnProcess: typeof spawn;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  private child: ManagedOllamaProcess | undefined;
  private stopping: Promise<void> | undefined;
  private lastSource: LocalRuntimeStatus["source"] = "none";

  constructor(private readonly options: RuntimeLauncherOptions) {
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.environment = localRuntimeEnvironment(options.environment ?? process.env, this.platform);
    this.exists = options.exists ?? existsSync;
    this.spawnProcess = options.spawnProcess ?? spawn;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((milliseconds, signal) => delay(milliseconds, undefined, { signal }));
  }

  async status(_owner?: RuntimeOwnerGeneration, signal?: AbortSignal): Promise<LocalRuntimeStatus> {
    if (signal?.aborted) throw runtimeAbortReason(signal);
    const target = await this.discover(signal);
    const canInstall = supportsManagedRuntimeInstall(this.platform, this.arch) && target?.source !== "managed_sidecar";
    try {
      const version = await waitForRuntimeOperation(this.options.client.version(signal), signal);
      if (signal?.aborted) throw runtimeAbortReason(signal);
      return {
        runtime: "ollama",
        state: "ready",
        source: this.lastSource === "none" ? "running" : this.lastSource,
        version,
        capabilities: capabilities({ install: canInstall, start: true, ready: true })
      };
    } catch (error) {
      if (signal?.aborted) throw runtimeAbortReason(signal);
      if (error instanceof LocalRuntimeError && error.code === "PORT_CONFLICT") {
        return {
          runtime: "ollama",
          state: "port_conflict",
          source: "none",
          publicErrorCode: "PORT_CONFLICT",
          capabilities: capabilities({ install: false, start: false, ready: false })
        };
      }
      if (error instanceof LocalRuntimeError && error.code !== "RUNTIME_UNREACHABLE") {
        return {
          runtime: "ollama",
          state: "error",
          source: target?.source ?? "none",
          publicErrorCode: error.code,
          capabilities: capabilities({ install: canInstall, start: target !== undefined, ready: false })
        };
      }
      return {
        runtime: "ollama",
        state: target === undefined ? "absent" : "stopped",
        source: target?.source ?? "none",
        capabilities: capabilities({ install: canInstall, start: target !== undefined, ready: false })
      };
    }
  }

  async start(input: {
    readonly owner: RuntimeOwnerGeneration;
    readonly currentOwner: () => RuntimeOwnerGeneration | undefined;
    readonly signal?: AbortSignal;
    readonly assertCurrent?: () => void;
  }): Promise<LocalRuntimeStatus> {
    const assertCurrent = () => {
      assertActiveOwner(input.owner, input.currentOwner);
      if (input.signal?.aborted) throw runtimeAbortReason(input.signal);
      input.assertCurrent?.();
    };
    assertCurrent();
    const current = await waitForRuntimeOperation(this.status(input.owner, input.signal), input.signal);
    assertCurrent();
    if (current.state === "ready" || current.state === "port_conflict") return current;
    const target = await this.discover(input.signal);
    assertCurrent();
    if (target === undefined) return current;
    let child: ManagedOllamaProcess | undefined;
    const deadline = this.now() + START_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(START_TIMEOUT_MS);
    try {
      if (target.source === "application") {
        const opening = this.options.openApplication?.() ?? openMacApplication(this.environment);
        await waitForRuntimeOperation(opening, input.signal);
      } else {
        const binary = target.binary;
        if (binary === undefined) throw new LocalRuntimeError("START_FAILED", "The runtime executable is missing.");
        if (target.source === "managed_sidecar") assertPathWithin(runtimeRoot(this.options.dataRoot), resolve(binary));
        await this.stopManaged();
        assertCurrent();
        const environment = {
          ...this.environment,
          OLLAMA_HOST: "127.0.0.1:11434",
          ...(target.source === "managed_sidecar" ? { OLLAMA_MODELS: join(runtimeRoot(this.options.dataRoot), "models") } : {})
        };
        child = this.trackProcess(this.spawnProcess(binary, ["serve"], { stdio: "ignore", windowsHide: true, env: environment }));
      }
      const startup = AbortSignal.any([timeout, ...(input.signal ? [input.signal] : []), ...(child ? [child.interruption.signal] : [])]);
      while (this.now() < deadline) {
        assertCurrent();
        await waitForRuntimeOperation(this.sleep(START_POLL_MS, startup), startup);
        assertCurrent();
        if (this.now() >= deadline) break;
        const status = await this.status(input.owner, startup);
        assertCurrent();
        if (startup.aborted) throw runtimeAbortReason(startup);
        if (status.state === "ready") {
          this.lastSource = target.source;
          return { ...status, source: target.source };
        }
        if (status.state === "port_conflict") {
          if (child !== undefined && this.child === child) await this.stopManaged();
          assertCurrent();
          return status;
        }
      }
      throw new LocalRuntimeError("START_FAILED", "The local runtime did not become ready in time.");
    } catch (error) {
      if (child !== undefined && this.child === child) await this.stopManaged();
      assertCurrent();
      if (timeout.aborted) throw new LocalRuntimeError("START_FAILED", "The local runtime did not become ready in time.");
      if (error instanceof LocalRuntimeError) throw error;
      throw new LocalRuntimeError("START_FAILED", "The local runtime could not be started.");
    }
  }

  async stopManaged(): Promise<void> {
    if (this.stopping !== undefined) return this.stopping;
    const child = this.child;
    if (child === undefined) return;
    const stopping = this.retireProcess(child).finally(() => { if (this.stopping === stopping) this.stopping = undefined; });
    this.stopping = stopping;
    return stopping;
  }

  private trackProcess(handle: ChildProcess): ManagedOllamaProcess {
    let markStopped!: () => void;
    const stopped = new Promise<void>(resolve => { markStopped = resolve; });
    const failure = new LocalRuntimeError("START_FAILED", "The local runtime process exited before it became ready.");
    const child = { handle, stopped, interruption: new AbortController() };
    this.child = child;
    const confirmExit = () => {
      markStopped();
      child.interruption.abort(failure);
      if (this.child === child) { this.child = undefined; this.lastSource = "none"; }
    };
    handle.once("exit", confirmExit);
    handle.on("error", (error: NodeJS.ErrnoException) => {
      if (error.syscall === "kill") return;
      if (handle.pid === undefined) confirmExit();
      else child.interruption.abort(failure);
    });
    if (typeof handle.exitCode === "number" || typeof handle.signalCode === "string") confirmExit();
    return child;
  }

  private async retireProcess(child: ManagedOllamaProcess): Promise<void> {
    const settled = async (milliseconds: number) => {
      const timer = new AbortController();
      try { return await Promise.race([child.stopped.then(() => true), delay(milliseconds, false, { signal: timer.signal })]); }
      finally { timer.abort(); }
    };
    try { child.handle.kill("SIGTERM"); } catch { /* Await exit before releasing the process. */ }
    if (await settled(1_500)) return;
    try { child.handle.kill("SIGKILL"); } catch { /* The original process remains owned until exit. */ }
    if (!await settled(1_500)) throw new LocalRuntimeError("START_FAILED", "The original local runtime did not confirm shutdown.");
  }

  private async discover(signal?: AbortSignal): Promise<RuntimeLaunchTarget | undefined> {
    if (signal?.aborted) throw runtimeAbortReason(signal);
    if (this.platform === "darwin" && this.exists(MAC_APPLICATION)) return { source: "application" };
    const cli = this.platform === "linux"
      ? await findLinuxOllamaCliBinary(this.environment, {
          ...(this.options.exists === undefined ? {} : { exists: this.options.exists }),
          ...(signal === undefined ? {} : { signal })
        })
      : fixedCliCandidates(this.platform, this.environment).find((candidate) => this.exists(candidate));
    if (signal?.aborted) throw runtimeAbortReason(signal);
    if (cli !== undefined) return { source: "cli", binary: cli };
    const managed = await managedRuntimeBinary(this.options.dataRoot);
    if (signal?.aborted) throw runtimeAbortReason(signal);
    return managed === undefined ? undefined : { source: "managed_sidecar", binary: managed };
  }
}
