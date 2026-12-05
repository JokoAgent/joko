import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { ChildProcess, spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

import { runtimeManifestPath, runtimeRoot } from "./installer.js";
import { LocalRuntimeError } from "./errors.js";
import { OllamaRuntimeLauncher } from "./runtime-launcher.js";

function childProcess() {
  const child = new EventEmitter() as EventEmitter & { killed: boolean; kill: ReturnType<typeof vi.fn> };
  child.killed = false;
  child.kill = vi.fn((signal: NodeJS.Signals) => {
    child.killed = true;
    queueMicrotask(() => child.emit("exit", null, signal));
    return true;
  });
  return child as unknown as ChildProcess;
}

describe("OllamaRuntimeLauncher", () => {
  it("opens an installed macOS application and waits for loopback readiness", async () => {
    let ready = false;
    const openApplication = vi.fn(async () => { ready = true; });
    const launcher = new OllamaRuntimeLauncher({
      client: { version: async () => ready ? "0.14.2" : Promise.reject(new LocalRuntimeError("RUNTIME_UNREACHABLE", "not ready")) },
      dataRoot: "unused",
      platform: "darwin",
      arch: "arm64",
      exists: (path) => path === "/Applications/Ollama.app",
      openApplication,
      sleep: async () => undefined
    });
    const owner = { ownerId: "owner-a", generation: 1 };
    await expect(launcher.start({ owner, currentOwner: () => owner })).resolves.toMatchObject({ state: "ready", source: "application" });
    expect(openApplication).toHaveBeenCalledOnce();
  });

  it("starts a fixed-location Windows CLI with an isolated environment and a loopback host", async () => {
    let ready = false;
    const child = childProcess();
    const spawnProcess = vi.fn(() => {
      ready = true;
      return child;
    }) as unknown as typeof spawn;
    const programs = join("local", "programs"), binary = join(programs, "Ollama", "ollama.exe");
    const launcher = new OllamaRuntimeLauncher({
      client: { version: async () => ready ? "0.14.2" : Promise.reject(new LocalRuntimeError("RUNTIME_UNREACHABLE", "not ready")) },
      dataRoot: "unused",
      platform: "win32",
      arch: "x64",
      environment: { ProgramFiles: programs, Path: "tools", SystemRoot: "os", CUDA_VISIBLE_DEVICES: "0", ollama_host: "ignored", ExampleApiKey: "fixture" },
      exists: (path) => path === binary,
      spawnProcess,
      sleep: async () => undefined
    });
    const owner = { ownerId: "owner-a", generation: 1 };
    await launcher.start({ owner, currentOwner: () => owner });
    expect(spawnProcess).toHaveBeenCalledWith(binary, ["serve"], expect.objectContaining({
      windowsHide: true,
      env: { PROGRAMFILES: programs, PATH: "tools", SYSTEMROOT: "os", CUDA_VISIBLE_DEVICES: "0", OLLAMA_HOST: "127.0.0.1:11434" }
    }));
  });

  it("discovers and starts a verified managed sidecar", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "joko-runtime-launch-"));
    const root = runtimeRoot(dataRoot);
    const binary = join(root, "v1.2.3", "ollama");
    await mkdir(join(root, "v1.2.3"), { recursive: true });
    await writeFile(binary, "binary");
    await writeFile(runtimeManifestPath(dataRoot), JSON.stringify({
      format: 1,
      version: "1.2.3",
      binaryRelativePath: relative(root, binary),
      archiveSha256: "ab".repeat(32)
    }));
    let ready = false;
    const spawnProcess = vi.fn(() => {
      ready = true;
      return childProcess();
    }) as unknown as typeof spawn;
    const launcher = new OllamaRuntimeLauncher({
      client: { version: async () => ready ? "1.2.3" : Promise.reject(new LocalRuntimeError("RUNTIME_UNREACHABLE", "not ready")) },
      dataRoot,
      platform: "linux",
      arch: "x64",
      exists: () => false,
      spawnProcess,
      sleep: async () => undefined
    });
    const owner = { ownerId: "owner-a", generation: 1 };
    await launcher.start({ owner, currentOwner: () => owner });
    expect(spawnProcess).toHaveBeenCalledWith(binary, ["serve"], expect.objectContaining({
      env: expect.objectContaining({ OLLAMA_HOST: "127.0.0.1:11434", OLLAMA_MODELS: join(root, "models") })
    }));
  });

  it("kills only its managed child when the owner generation changes", async () => {
    let activeOwner = { ownerId: "owner-a", generation: 1 };
    const child = childProcess();
    const launcher = new OllamaRuntimeLauncher({
      client: { version: async () => Promise.reject(new LocalRuntimeError("RUNTIME_UNREACHABLE", "not ready")) },
      dataRoot: "unused",
      platform: "linux",
      arch: "x64",
      exists: (path) => path === "/usr/bin/ollama",
      spawnProcess: (() => child) as typeof spawn,
      sleep: async () => { activeOwner = { ownerId: "owner-a", generation: 2 }; }
    });
    await expect(launcher.start({ owner: { ownerId: "owner-a", generation: 1 }, currentOwner: () => activeOwner })).rejects.toMatchObject({ code: "OWNER_CHANGED" });
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("fails a child that exited during startup without probing someone else's loopback service", async () => {
    const child = childProcess();
    const version = vi.fn(async () => { throw new LocalRuntimeError("RUNTIME_UNREACHABLE", "not ready"); });
    const launcher = new OllamaRuntimeLauncher({ client: { version }, dataRoot: "unused", platform: "linux", arch: "x64",
      exists: path => path === "/usr/bin/ollama", spawnProcess: (() => {
        queueMicrotask(() => child.emit("exit", 1, null));
        return child;
      }) as typeof spawn, sleep: () => new Promise(() => undefined) });
    const owner = { ownerId: "owner-a", generation: 1 };
    await expect(launcher.start({ owner, currentOwner: () => owner })).rejects.toMatchObject({ code: "START_FAILED" });
    expect(version).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("retires an owned Ollama child when startup never becomes ready", async () => {
    const child = childProcess();
    let time = 0;
    const launcher = new OllamaRuntimeLauncher({ client: { version: async () => { throw new LocalRuntimeError("RUNTIME_UNREACHABLE", "not ready"); } },
      dataRoot: "unused", platform: "linux", arch: "x64", exists: path => path === "/usr/bin/ollama",
      now: () => time, sleep: async () => { time += 15_000; }, spawnProcess: (() => child) as typeof spawn });
    const owner = { ownerId: "owner-a", generation: 1 };
    await expect(launcher.start({ owner, currentOwner: () => owner })).rejects.toMatchObject({ code: "START_FAILED" });
    expect(child.kill).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    await launcher.stopManaged();
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it("cancels the in-flight readiness probe and retires only its owned process", async () => {
    const child = childProcess();
    const version = vi.fn(async (_signal?: AbortSignal): Promise<string> => { throw new LocalRuntimeError("RUNTIME_UNREACHABLE", "not ready"); })
      .mockImplementationOnce(async () => { throw new LocalRuntimeError("RUNTIME_UNREACHABLE", "not ready"); })
      .mockImplementationOnce(() => new Promise(() => undefined));
    const launcher = new OllamaRuntimeLauncher({ client: { version }, dataRoot: "unused", platform: "linux", arch: "x64",
      exists: path => path === "/usr/bin/ollama", spawnProcess: (() => child) as typeof spawn, sleep: async () => undefined });
    const owner = { ownerId: "owner-a", generation: 1 }, signal = new AbortController();
    const stopped = expect(launcher.start({ owner, currentOwner: () => owner, signal: signal.signal })).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
    await vi.waitFor(() => expect(version).toHaveBeenCalledTimes(2));
    signal.abort();
    await stopped;
    expect(version.mock.calls[1]?.[0]?.aborted).toBe(true);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });
});
