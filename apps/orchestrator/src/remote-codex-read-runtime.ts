import { createHash, randomBytes } from "node:crypto";
import { posix, win32, type PlatformPath } from "node:path";
import { TextDecoder } from "node:util";
import {
  AppServerHost,
  StdioJsonRpcTransport,
  TransportFault,
  type CodexMcpOpenInput,
  type CodexRemoteRuntime,
  type CodexRemoteRuntimePort,
  type JsonRpcRecordChannel,
  type JsonRpcRecordChannelHandlers,
  type JsonRpcRecordWriteAdmission
} from "@joko/adapter-codex";
import type { RemoteWorkspaceBinding, TargetDescriptor } from "@joko/core";
import { DEVICE_PEER_RUNTIME_EXECUTABLES } from "@joko/device-peer";
import type {
  RemoteProcessHandle,
  RemoteProcessTransportPort
} from "@joko/remote-ssh";
import { isTargetDeleted, type OperationalStore, type StoredTarget } from "@joko/store";
import { probeRemoteCodexInstallation, REMOTE_CODEX_RULES_SCRIPT } from "./remote-codex-installation.js";
import { pairedCodexRulesProgram } from "./codex-desktop-input.js";
import type { CodexMcpBridgeManager } from "./remote-codex-mcp-bridge.js";
import type { RemoteExecutionRouter, RemoteProcessAuthority } from "./remote-execution-router.js";
import { RemoteNativeSkillOwner } from "./remote-native-skills.js";
import type { RemoteSkillSourceAuthority } from "./remote-workspace-service.js";

const PROBE_TIMEOUT_MS = 10_000;
const DAEMON_BOOTSTRAP_TIMEOUT_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const SHUTDOWN_TIMEOUT_MS = 2_000;
const RUNTIME_AUTHORITY_CHECK_INTERVAL_MS = 30_000;
const MAXIMUM_COMMAND_OUTPUT_BYTES = 64 * 1_024;
const MAXIMUM_HANDSHAKE_BYTES = 64 * 1_024;
const MAXIMUM_MESSAGE_BYTES = 16 * 1_024 * 1_024;
const MAXIMUM_FRAME_BUFFER_BYTES = 20 * 1_024 * 1_024;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

interface ResolverEntry {
  readonly key: string;
  readonly targetId: string;
  readonly target: {
    revision: bigint;
    requested: TargetDescriptor;
    stored: TargetDescriptor;
  };
  readonly authority: RemoteProcessAuthority;
  readonly runtime: CodexRemoteRuntime;
}

export interface RemoteCodexRuntimeResolverOptions {
  readonly store: Pick<OperationalStore, "getTarget">;
  readonly remoteExecution: Pick<RemoteExecutionRouter, "processes">;
  readonly mcpBridge?: Pick<CodexMcpBridgeManager, "open" | "shutdown">;
  readonly captureSkillSourceAuthority?: (workspaceId: string, signal?: AbortSignal) => Promise<RemoteSkillSourceAuthority>;
  readonly captureWorkspaceLifetime?: (target: TargetDescriptor) => (() => void) | undefined;
  readonly nativeSkillJournalRoot?: string;
}

/** Target- and SSH-generation-bound owner for a remote Codex runtime. */
export class RemoteCodexRuntimeResolver implements CodexRemoteRuntimePort {
  readonly #store: Pick<OperationalStore, "getTarget">;
  readonly #remoteExecution: Pick<RemoteExecutionRouter, "processes">;
  readonly #mcpBridge: RemoteCodexRuntimeResolverOptions["mcpBridge"];
  readonly #captureSkills: RemoteCodexRuntimeResolverOptions["captureSkillSourceAuthority"];
  readonly #captureWorkspaceLifetime: RemoteCodexRuntimeResolverOptions["captureWorkspaceLifetime"];
  readonly #nativeSkills: RemoteNativeSkillOwner | undefined;
  readonly #entries = new Map<string, ResolverEntry>();
  readonly #flights = new Map<string, Promise<CodexRemoteRuntime>>();
  readonly #retirements = new Set<Promise<void>>();
  #sweepTimer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(options: RemoteCodexRuntimeResolverOptions) {
    this.#store = options.store;
    this.#remoteExecution = options.remoteExecution;
    this.#mcpBridge = options.mcpBridge;
    this.#captureSkills = options.captureSkillSourceAuthority;
    this.#captureWorkspaceLifetime = options.captureWorkspaceLifetime;
    this.#nativeSkills = options.nativeSkillJournalRoot === undefined ? undefined : new RemoteNativeSkillOwner({ journalRoot: options.nativeSkillJournalRoot });
  }

  async validateRegistration(target: TargetDescriptor, assertCurrent: () => void): Promise<void> {
    this.#assertOpen();
    assertCurrent();
    const binding = requireRemoteBinding(target);
    const authority = await this.#remoteExecution.processes(binding);
    const installation = await this.#probeInstallation(binding, authority, undefined, assertCurrent);
    if (installation.workspaceRoot !== binding.workspaceRoot) throw remoteRuntimeFault("The prepared remote Codex project is not canonical.");
  }

  async resolve(target: TargetDescriptor, signal?: AbortSignal): Promise<CodexRemoteRuntime> {
    this.#assertOpen();
    if (signal?.aborted) throw remoteRuntimeFault("The remote Codex runtime lookup was cancelled.");
    const stored = this.#storedTarget(target);
    const binding = requireRemoteBinding(target);
    const key = JSON.stringify([target.id, binding.workspaceRoot]);
    const signature = targetSignature(target);
    const existing = this.#entries.get(key);
    if (existing !== undefined
      && existing.target.revision === stored.revision
      && targetSignature(existing.target.requested) === signature) {
      try {
        existing.runtime.assertCurrent();
        return existing.runtime;
      } catch {
        await this.#retire(existing, true);
      }
    } else if (existing !== undefined) {
      await this.#retire(existing, true);
    }
    const activeFlight = this.#flights.get(key);
    if (activeFlight !== undefined) return activeFlight;
    const flight = this.#resolveFresh(target, stored, key, signal);
    this.#flights.set(key, flight);
    try {
      return await flight;
    } finally {
      if (this.#flights.get(key) === flight) this.#flights.delete(key);
    }
  }

  adoptTargetDisplayNameChange(targetId: string, previousRevision: bigint, currentRevision: bigint): void {
    this.#assertOpen();
    const current = this.#store.getTarget(targetId);
    if (current.revision !== currentRevision || current.descriptor.remoteWorkspace?.kind !== "ssh") return;
    for (const entry of this.#entries.values()) {
      const host = entry.runtime.host;
      if (entry.targetId !== targetId || entry.target.revision !== previousRevision
        || host.initializeResult === undefined || !host.isActiveGeneration(host.generation)
        || current.descriptor.displayName === entry.target.stored.displayName
        || targetSignature({ ...current.descriptor, displayName: entry.target.stored.displayName }) !== targetSignature(entry.target.stored)) continue;
      try { entry.authority.assertCurrent(); }
      catch { continue; }
      entry.target.requested = { ...entry.target.requested, displayName: current.descriptor.displayName };
      entry.target.stored = current.descriptor;
      entry.target.revision = currentRevision;
    }
  }

  async shutdown(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#stopSweep();
    await Promise.allSettled([...this.#flights.values()]);
    await this.#nativeSkills?.shutdown();
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    await this.#mcpBridge?.shutdown();
    await Promise.allSettled([...this.#retirements, ...entries.map((entry) => entry.runtime.host.shutdown())]);
  }

  async forceShutdown(): Promise<void> {
    this.#closed = true;
    this.#stopSweep();
    await this.#nativeSkills?.shutdown();
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    await this.#mcpBridge?.shutdown();
    await Promise.allSettled([...this.#retirements, ...entries.map((entry) => entry.runtime.host.forceShutdown())]);
  }

  async #resolveFresh(
    target: TargetDescriptor,
    stored: StoredTarget,
    key: string,
    signal?: AbortSignal
  ): Promise<CodexRemoteRuntime> {
    const binding = requireRemoteBinding(target);
    const assertWorkspaceCurrent = this.#captureWorkspaceLifetime?.(target);
    const workspaceId = stored.metadata !== null && typeof stored.metadata === "object"
      ? (stored.metadata as Record<string, unknown>)["workspaceId"] : undefined;
    const skillAuthority = binding.kind === "ssh" && target.trusted && typeof workspaceId === "string"
      && this.#captureSkills !== undefined && this.#nativeSkills !== undefined
      ? await this.#captureSkills(workspaceId, signal) : undefined;
    if (skillAuthority !== undefined && (skillAuthority.registration.remote?.targetId !== target.id
      || JSON.stringify(skillAuthority.registration.remote.binding) !== JSON.stringify(binding)
      || skillAuthority.registration.root !== binding.workspaceRoot)) throw remoteRuntimeFault("The remote Skill workspace authority changed.");
    const authority: RemoteProcessAuthority = skillAuthority === undefined
      ? await this.#remoteExecution.processes(binding, signal)
      : Object.freeze({ ...skillAuthority, kind: "ssh" as const, binding, pathStyle: "posix" as const });
    const processes = authority.processes;
    const installation = await this.#probeInstallation(binding, authority, signal, assertWorkspaceCurrent);
    if (skillAuthority !== undefined && skillAuthority.registration.root !== installation.workspaceRoot) throw remoteRuntimeFault("The registered remote Skill workspace is not canonical.");
    if (signal?.aborted) throw remoteRuntimeFault("The remote Codex runtime lookup was cancelled.");
    const executionDomain = executionDomainFor(authority.executionIdentity, installation.profileRoot);
    const profileKey = createHash("sha256").update(executionDomain, "utf8").digest("hex");
    const targetState = { revision: stored.revision, requested: target, stored: stored.descriptor };
    let entry: ResolverEntry;
    const assertCurrent = (): void => {
      this.#assertOpen();
      const current = this.#store.getTarget(target.id);
      if (isTargetDeleted(current) || current.revision !== targetState.revision
        || targetSignature(current.descriptor) !== targetSignature(targetState.stored)
        || this.#entries.get(key) !== entry) {
        throw remoteRuntimeFault("The remote Codex Target authority changed.");
      }
      assertWorkspaceCurrent?.();
      authority.assertCurrent();
    };
    const host = new AppServerHost({
      transportFactory: () => new StdioJsonRpcTransport({
        channelFactory: () => new RemoteCodexWebSocketChannel({
          processes,
          executable: installation.executable,
          profileRoot: installation.profileRoot,
          workspaceRoot: installation.workspaceRoot,
          pathStyle: authority.pathStyle,
          assertCurrent
        })
      })
    });
    const runtime: CodexRemoteRuntime = Object.freeze({
      host,
      workspaceRoot: installation.workspaceRoot,
      profileKey,
      executionDomain,
      assertCurrent,
      ...(authority.kind !== "ssh" ? {} : {
        assertNewSessionAdmitted: async (admissionSignal?: AbortSignal) => {
          assertCurrent();
          const current = await this.#probeInstallation(binding, authority, admissionSignal, assertCurrent);
          if (current.profileRoot !== installation.profileRoot || current.workspaceRoot !== installation.workspaceRoot) {
            throw remoteRuntimeFault("The remote Codex installation authority changed.");
          }
        }
      }),
      openExecServerProcess: async (processSignal: AbortSignal) => {
        assertCurrent(); processSignal.throwIfAborted();
        // Transfer every opened handle to the relay before its final authority
        // recheck. The relay owns confirmed retirement even when this await
        // finishes after revocation; throwing here would strand that handle.
        return processes.open({ executable: installation.executable, args: ["exec-server", "--listen", "stdio://"],
          cwd: installation.workspaceRoot, env: { CODEX_HOME: installation.profileRoot }, signal: processSignal });
      },
      ...(skillAuthority === undefined ? {} : {
        prepareNativeSkills: (seeds: Parameters<RemoteNativeSkillOwner["prepare"]>[0]["seeds"], skillSignal: AbortSignal,
          policy?: Parameters<RemoteNativeSkillOwner["prepare"]>[0]["policy"]) => this.#nativeSkills!.prepare({
          authority: skillAuthority, profileRoot: installation.profileRoot, seeds, signal: skillSignal,
          ...(policy === undefined ? {} : { policy }), assertRuntimeCurrent: assertCurrent
        })
      }),
      ...(this.#mcpBridge === undefined ? {} : {
        openMcpBridge: async (input: CodexMcpOpenInput) => {
          assertCurrent();
          const bridge = await this.#mcpBridge!.open({
            forwarding: authority.forwarding,
            assertCurrent: authority.assertCurrent,
            assertForwardingCurrent: authority.assertForwardingCurrent
          }, input);
          try {
            assertCurrent();
            bridge.assertCurrent();
            return bridge;
          } catch (error) {
            await bridge.release();
            throw error;
          }
        }
      })
    });
    entry = Object.freeze({
      key,
      targetId: target.id,
      target: targetState,
      authority,
      runtime
    });
    this.#assertOpen();
    authority.assertCurrent();
    this.#entries.set(key, entry);
    try {
      runtime.assertCurrent();
      if (this.#sweepTimer === undefined) {
        this.#sweepTimer = setInterval(() => this.#sweep(), RUNTIME_AUTHORITY_CHECK_INTERVAL_MS);
        this.#sweepTimer.unref();
      }
      return runtime;
    } catch (error) {
      await this.#retire(entry, true);
      throw error;
    }
  }

  async #probeInstallation(binding: RemoteWorkspaceBinding, authority: RemoteProcessAuthority, signal?: AbortSignal, assertPrepared?: () => void) {
    const assertCurrent = (): void => {
      this.#assertOpen();
      assertPrepared?.();
      authority.assertCurrent();
      signal?.throwIfAborted();
    };
    assertCurrent();
    const installation = authority.kind === "device_peer"
      ? Object.freeze({
          state: "ready" as const,
          workspaceRoot: binding.workspaceRoot,
          profileRoot: remotePaths(authority.pathStyle).join(binding.workspaceRoot, ".joko", "runtime", "v1", "codex-home"),
          executable: DEVICE_PEER_RUNTIME_EXECUTABLES.codex
        })
      : await probeRemoteCodexInstallation(authority.processes, binding.workspaceRoot, assertCurrent, signal);
    assertCurrent();
    if (installation.state !== "ready") throw remoteRuntimeFault("The fixed remote Codex runtime is unavailable.");
    return installation;
  }

  async #retire(entry: ResolverEntry, force: boolean): Promise<void> {
    if (this.#entries.get(entry.key) === entry) this.#entries.delete(entry.key);
    if (this.#entries.size === 0) this.#stopSweep();
    const retirement = force ? entry.runtime.host.forceShutdown() : entry.runtime.host.shutdown();
    this.#retirements.add(retirement);
    try { await retirement; } catch { /* The same stale runtime stays retired. */ }
    finally { this.#retirements.delete(retirement); }
  }

  #sweep(): void {
    for (const entry of this.#entries.values()) {
      try { entry.runtime.assertCurrent(); }
      catch { void this.#retire(entry, true); }
    }
  }

  #stopSweep(): void {
    if (this.#sweepTimer !== undefined) clearInterval(this.#sweepTimer);
    this.#sweepTimer = undefined;
  }

  #storedTarget(target: TargetDescriptor): StoredTarget {
    const stored = this.#store.getTarget(target.id);
    if (isTargetDeleted(stored)) throw remoteRuntimeFault("The remote Codex Target was retired.");
    if (targetSignature(stored.descriptor) !== targetSignature(target)) {
      const binding = target.remoteWorkspace;
      const primaryBinding = stored.descriptor.remoteWorkspace;
      const normalized = binding !== undefined && primaryBinding !== undefined
        && sameRemoteWorkspaceAuthority(binding, primaryBinding)
        && binding.workspaceRoot === target.workspaceRoot
        ? {
            ...target,
            workspaceRoot: stored.descriptor.workspaceRoot,
            remoteWorkspace: primaryBinding
          }
        : undefined;
      if (target.workspaceRoot === stored.descriptor.workspaceRoot
        || !normalizedAbsoluteRemotePath(
          target.workspaceRoot,
          target.workspaceRoot.startsWith("/") ? "posix" : "win32"
        )
        || normalized === undefined
        || targetSignature(normalized) !== targetSignature(stored.descriptor)) {
        throw remoteRuntimeFault("The remote Codex Target binding is stale.");
      }
    }
    requireRemoteBinding(stored.descriptor);
    return stored;
  }

  #assertOpen(): void {
    if (this.#closed) throw remoteRuntimeFault("The remote Codex runtime resolver is closed.");
  }
}

interface RemoteCommandInput {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

async function runRemoteCommand(
  processes: RemoteProcessTransportPort,
  input: RemoteCommandInput
): Promise<{ readonly stdout: Buffer; readonly exitCode: number | null }> {
  if (input.signal?.aborted) throw remoteRuntimeFault("The remote Codex command was cancelled.");
  const lifetime = new AbortController();
  const onAbort = (): void => lifetime.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  let handle: RemoteProcessHandle;
  try {
    handle = await processes.open({
      executable: input.executable,
      args: input.args,
      cwd: input.cwd,
      ...(input.env === undefined ? {} : { env: input.env }),
      signal: lifetime.signal
    });
  } catch {
    input.signal?.removeEventListener("abort", onAbort);
    throw remoteRuntimeFault("The remote Codex command could not be started.");
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    let exited = handle.exitCode !== null || handle.signalCode !== null;
    let exitCode = handle.exitCode;
    const timer = setTimeout(() => fail("The remote Codex command timed out."), input.timeoutMs);
    timer.unref?.();
    const cleanup = (): void => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", abort);
      input.signal?.removeEventListener("abort", onAbort);
      handle.stdout.removeListener("data", onData);
      handle.stdout.removeListener("end", complete);
      handle.stderr.removeListener("end", complete);
      handle.stdout.removeListener("error", onStreamError);
      handle.stderr.removeListener("error", onStreamError);
      handle.stdin.removeListener("error", onStreamError);
    };
    const fail = (message: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      lifetime.abort();
      try { handle.kill("SIGKILL"); } catch { /* The channel may already be closed. */ }
      void processExitBefore(handle, SHUTDOWN_TIMEOUT_MS).then((confirmed) => {
        reject(confirmed ? remoteRuntimeFault(message) : new TransportFault("shutdown_unconfirmed",
          "The remote Codex command did not confirm shutdown.", { stateMayHaveChanged: true }));
      });
    };
    const abort = (): void => fail("The remote Codex command was cancelled.");
    const onStreamError = (): void => fail("The remote Codex command stream failed.");
    const complete = (): void => {
      if (settled || !exited || !handle.stdout.readableEnded || !handle.stderr.readableEnded) return;
      settled = true;
      cleanup();
      resolve(Object.freeze({ stdout: Buffer.concat(chunks, bytes), exitCode }));
    };
    const onData = (chunk: Buffer | string): void => {
      const value = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      bytes += value.byteLength;
      if (bytes > MAXIMUM_COMMAND_OUTPUT_BYTES) {
        fail("The remote Codex command exceeded its output limit.");
        return;
      }
      chunks.push(Buffer.from(value));
    };
    input.signal?.addEventListener("abort", abort, { once: true });
    handle.stdout.on("data", onData);
    handle.stdout.once("end", complete);
    handle.stderr.once("end", complete);
    handle.stdout.once("error", onStreamError);
    handle.stderr.once("error", onStreamError);
    handle.stdin.once("error", onStreamError);
    handle.stderr.resume();
    handle.once("error", onStreamError);
    handle.once("exit", (code) => {
      exited = true;
      exitCode = code;
      complete();
    });
    try {
      handle.stdin.end();
    } catch {
      fail("The remote Codex command stream failed.");
    }
    if (input.signal?.aborted) abort();
    else complete();
  });
}

interface RemoteCodexWebSocketChannelOptions {
  readonly processes: RemoteProcessTransportPort;
  readonly executable: string;
  readonly profileRoot: string;
  readonly workspaceRoot: string;
  readonly pathStyle: "posix" | "win32";
  readonly assertCurrent: () => void;
}

class RemoteCodexWebSocketChannel implements JsonRpcRecordChannel {
  readonly #options: RemoteCodexWebSocketChannelOptions;
  readonly #lifetime = new AbortController();
  #handlers: JsonRpcRecordChannelHandlers | undefined;
  #process: RemoteProcessHandle | undefined;
  #starting: Promise<void> | undefined;
  #state: "idle" | "starting" | "running" | "closing" | "closed" = "idle";
  #handshakeBuffer = Buffer.alloc(0);
  #frameBuffer = Buffer.alloc(0);
  #expectedAccept = "";
  #handshakeResolve: (() => void) | undefined;
  #handshakeReject: ((error: unknown) => void) | undefined;
  #handshakeTimer: NodeJS.Timeout | undefined;
  #fragmentChunks: Buffer[] = [];
  #fragmentBytes = 0;
  #fragmentedText = false;
  #exitDelivered = false;
  #writeTail: Promise<void> = Promise.resolve();

  constructor(options: RemoteCodexWebSocketChannelOptions) {
    this.#options = options;
  }

  get running(): boolean {
    return this.#state === "running";
  }

  start(handlers: JsonRpcRecordChannelHandlers): Promise<void> {
    if (this.#state !== "idle") return Promise.reject(new TransportFault("closed", "The remote Codex channel cannot be started twice."));
    this.#state = "starting";
    this.#handlers = handlers;
    const starting = this.#start();
    this.#starting = starting;
    const settled = (): void => { if (this.#starting === starting) this.#starting = undefined; };
    void starting.then(settled, settled);
    return starting;
  }

  async #start(): Promise<void> {
    try {
      this.#options.assertCurrent();
      const socketPath = await ensureDaemon(this.#options, this.#lifetime.signal);
      this.#lifetime.signal.throwIfAborted();
      this.#options.assertCurrent();
      const processHandle = await this.#options.processes.open({
        executable: this.#options.executable,
        args: ["app-server", "proxy", "--sock", socketPath],
        cwd: this.#options.workspaceRoot,
        env: { CODEX_HOME: this.#options.profileRoot },
        signal: this.#lifetime.signal
      });
      // Adopt the returned handle before checking Target authority. A failed
      // adoption still owns the exact proxy process and its SSH channel.
      this.#process = processHandle;
      processHandle.once("error", () => this.#fail(new TransportFault("process_exited", "The remote Codex proxy process failed.", { stateMayHaveChanged: true })));
      processHandle.stderr.once("error", () => this.#fail(new TransportFault("process_exited", "The remote Codex proxy error stream failed.", { stateMayHaveChanged: true })));
      processHandle.stdout.once("error", () => this.#fail(new TransportFault("process_exited", "The remote Codex proxy stream failed.", { stateMayHaveChanged: true })));
      processHandle.stdin.once("error", () => this.#fail(new TransportFault("write_failed", "The remote Codex proxy write stream failed.", { stateMayHaveChanged: true })));
      if (this.#state !== "starting") {
        throw new TransportFault("closed", "The remote Codex channel closed during startup.");
      }
      this.#options.assertCurrent();
      processHandle.stderr.resume();
      processHandle.stdout.on("data", (chunk: Buffer | string) => this.#acceptBytes(chunk));
      processHandle.once("exit", () => this.#fail(new TransportFault("process_exited", "The remote Codex proxy process exited.", { stateMayHaveChanged: true })));
      const key = randomBytes(16).toString("base64");
      this.#expectedAccept = createHash("sha1").update(key + WS_GUID, "ascii").digest("base64");
      const ready = new Promise<void>((resolve, reject) => {
        this.#handshakeResolve = resolve;
        this.#handshakeReject = reject;
      });
      void ready.catch(() => undefined);
      this.#handshakeTimer = setTimeout(() => {
        this.#fail(new TransportFault("request_timeout", "The remote Codex WebSocket handshake timed out."));
      }, HANDSHAKE_TIMEOUT_MS);
      this.#handshakeTimer.unref?.();
      await writeProcessBytes(processHandle, Buffer.from([
        "GET / HTTP/1.1",
        "Host: localhost",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        "",
        ""
      ].join("\r\n"), "ascii"));
      await ready;
    } catch (error) {
      const fault = error instanceof TransportFault
        ? error
        : new TransportFault("spawn_failed", "The remote Codex channel could not be started.");
      this.#fail(fault);
      throw fault;
    }
  }

  write(record: Buffer, admission?: JsonRpcRecordWriteAdmission): Promise<void> {
    if (!this.running || record.byteLength < 2 || record.at(-1) !== 0x0a
      || record.subarray(0, record.byteLength - 1).includes(0x0a)) {
      return Promise.reject(new TransportFault("protocol_violation", "The remote Codex channel received an invalid JSONL record."));
    }
    return this.#enqueueFrame(0x1, record.subarray(0, record.byteLength - 1), admission);
  }

  async close(): Promise<void> {
    if (this.#state === "closed") return;
    const wasRunning = this.#state === "running";
    this.#state = "closing";
    this.#clearHandshake();
    if (this.#process === undefined) await this.#cancelStartup();
    const processHandle = this.#process;
    if (processHandle === undefined) {
      this.#state = "closed";
      return;
    }
    if (wasRunning) await this.#writeCloseFrame(processHandle).catch(() => undefined);
    try { processHandle.stdin.end(); } catch { /* The proxy may already be gone. */ }
    let exited = await processExitBefore(processHandle, SHUTDOWN_TIMEOUT_MS);
    if (!exited) {
      try { processHandle.kill("SIGTERM"); } catch { /* Fall through to hard close. */ }
      exited = await processExitBefore(processHandle, SHUTDOWN_TIMEOUT_MS);
    }
    if (!exited) {
      try { processHandle.kill("SIGKILL"); } catch { /* Exit confirmation below is authoritative. */ }
      exited = await processExitBefore(processHandle, SHUTDOWN_TIMEOUT_MS);
      if (!exited) {
        throw new TransportFault("shutdown_unconfirmed", "The remote Codex proxy did not confirm shutdown.", { stateMayHaveChanged: true });
      }
    }
    this.#process = undefined;
    this.#lifetime.abort();
    this.#state = "closed";
  }

  async forceClose(): Promise<void> {
    if (this.#state === "closed") return;
    this.#state = "closing";
    this.#clearHandshake();
    if (this.#process === undefined) await this.#cancelStartup();
    const processHandle = this.#process;
    if (processHandle !== undefined && processHandle.exitCode === null && processHandle.signalCode === null) {
      try { processHandle.kill("SIGKILL"); } catch { /* Exit confirmation below is authoritative. */ }
      if (!(await processExitBefore(processHandle, SHUTDOWN_TIMEOUT_MS))) {
        throw new TransportFault("shutdown_unconfirmed", "The remote Codex proxy did not confirm hard shutdown.", { stateMayHaveChanged: true });
      }
    }
    this.#process = undefined;
    this.#lifetime.abort();
    this.#state = "closed";
  }

  async #cancelStartup(): Promise<void> {
    const starting = this.#starting;
    this.#lifetime.abort();
    try { await starting; }
    catch (error) {
      if (error instanceof TransportFault && error.code === "shutdown_unconfirmed") throw error;
    }
  }

  #acceptBytes(chunk: Buffer | string): void {
    if (this.#state !== "starting" && this.#state !== "running") return;
    const value = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    try {
      if (this.#state === "starting") this.#acceptHandshakeBytes(value);
      else this.#acceptFrameBytes(value);
    } catch (error) {
      this.#fail(error instanceof TransportFault
        ? error
        : new TransportFault("protocol_violation", "The remote Codex WebSocket stream was invalid."));
    }
  }

  #acceptHandshakeBytes(chunk: Buffer): void {
    if (this.#handshakeBuffer.byteLength + chunk.byteLength > MAXIMUM_HANDSHAKE_BYTES) {
      throw new TransportFault("buffer_overflow", "The remote Codex WebSocket handshake exceeded its byte limit.");
    }
    this.#handshakeBuffer = Buffer.concat([this.#handshakeBuffer, chunk]);
    const end = this.#handshakeBuffer.indexOf("\r\n\r\n", 0, "ascii");
    if (end < 0) return;
    const header = this.#handshakeBuffer.subarray(0, end).toString("ascii");
    const remainder = this.#handshakeBuffer.subarray(end + 4);
    this.#handshakeBuffer = Buffer.alloc(0);
    const lines = header.split("\r\n");
    if (!/^HTTP\/1\.1 101(?:\s|$)/u.test(lines[0] ?? "")) {
      throw new TransportFault("protocol_violation", "The remote Codex WebSocket upgrade was rejected.");
    }
    const headers = new Map<string, string>();
    for (const line of lines.slice(1)) {
      const colon = line.indexOf(":");
      if (colon <= 0) throw new TransportFault("protocol_violation", "The remote Codex WebSocket upgrade headers were invalid.");
      const name = line.slice(0, colon).trim().toLowerCase();
      const value = line.slice(colon + 1).trim();
      if (headers.has(name)) throw new TransportFault("protocol_violation", "The remote Codex WebSocket upgrade headers were ambiguous.");
      headers.set(name, value);
    }
    if (headers.get("upgrade")?.toLowerCase() !== "websocket"
      || !headers.get("connection")?.toLowerCase().split(",").map((value) => value.trim()).includes("upgrade")
      || headers.get("sec-websocket-accept") !== this.#expectedAccept
      || headers.has("sec-websocket-extensions")) {
      throw new TransportFault("protocol_violation", "The remote Codex WebSocket upgrade proof was invalid.");
    }
    this.#options.assertCurrent();
    this.#state = "running";
    this.#clearHandshake(true);
    if (remainder.byteLength > 0) this.#acceptFrameBytes(remainder);
  }

  #acceptFrameBytes(chunk: Buffer): void {
    if (this.#frameBuffer.byteLength + chunk.byteLength > MAXIMUM_FRAME_BUFFER_BYTES) {
      throw new TransportFault("buffer_overflow", "The remote Codex WebSocket input exceeded its byte limit.");
    }
    this.#frameBuffer = Buffer.concat([this.#frameBuffer, chunk]);
    while (this.#frameBuffer.byteLength >= 2) {
      const first = this.#frameBuffer[0]!;
      const second = this.#frameBuffer[1]!;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      if ((first & 0x70) !== 0 || (second & 0x80) !== 0) throw frameProtocolFault();
      let headerBytes = 2;
      let payloadBytes = second & 0x7f;
      if (payloadBytes === 126) {
        if (this.#frameBuffer.byteLength < 4) return;
        payloadBytes = this.#frameBuffer.readUInt16BE(2);
        headerBytes = 4;
        if (payloadBytes < 126) throw frameProtocolFault();
      } else if (payloadBytes === 127) {
        if (this.#frameBuffer.byteLength < 10) return;
        const length = this.#frameBuffer.readBigUInt64BE(2);
        if (length < 65_536n || length > BigInt(MAXIMUM_MESSAGE_BYTES)) throw frameProtocolFault();
        payloadBytes = Number(length);
        headerBytes = 10;
      }
      if (payloadBytes > MAXIMUM_MESSAGE_BYTES) throw new TransportFault("buffer_overflow", "A remote Codex WebSocket message exceeded its byte limit.");
      if (this.#frameBuffer.byteLength < headerBytes + payloadBytes) return;
      const payload = Buffer.from(this.#frameBuffer.subarray(headerBytes, headerBytes + payloadBytes));
      this.#frameBuffer = this.#frameBuffer.subarray(headerBytes + payloadBytes);
      this.#acceptFrame(opcode, fin, payload);
      if (this.#state !== "running") return;
    }
  }

  #acceptFrame(opcode: number, fin: boolean, payload: Buffer): void {
    if (opcode >= 0x8) {
      if (!fin || payload.byteLength > 125) throw frameProtocolFault();
      if (opcode === 0x8) {
        if (payload.byteLength === 1) throw frameProtocolFault();
        if (payload.byteLength > 2) decodeUtf8(payload.subarray(2));
        const processHandle = this.#process;
        if (processHandle !== undefined) void this.#enqueueFrame(0x8, payload).catch(() => undefined);
        this.#fail(new TransportFault("process_exited", "The remote Codex WebSocket peer closed the channel.", { stateMayHaveChanged: true }));
        return;
      }
      if (opcode === 0x9) {
        void this.#enqueueFrame(0x0a, payload).catch(() => undefined);
        return;
      }
      if (opcode === 0x0a) return;
      throw frameProtocolFault();
    }
    if (opcode === 0x2) throw frameProtocolFault();
    if (opcode === 0x1) {
      if (this.#fragmentedText) throw frameProtocolFault();
      if (fin) {
        this.#deliverText(payload);
        return;
      }
      this.#fragmentedText = true;
      this.#fragmentChunks = [payload];
      this.#fragmentBytes = payload.byteLength;
      return;
    }
    if (opcode !== 0x0 || !this.#fragmentedText) throw frameProtocolFault();
    this.#fragmentBytes += payload.byteLength;
    if (this.#fragmentBytes > MAXIMUM_MESSAGE_BYTES) {
      throw new TransportFault("buffer_overflow", "A fragmented remote Codex WebSocket message exceeded its byte limit.");
    }
    this.#fragmentChunks.push(payload);
    if (!fin) return;
    const message = Buffer.concat(this.#fragmentChunks, this.#fragmentBytes);
    this.#fragmentChunks = [];
    this.#fragmentBytes = 0;
    this.#fragmentedText = false;
    this.#deliverText(message);
  }

  #deliverText(payload: Buffer): void {
    const text = decodeUtf8(payload);
    if (text.length === 0 || text.includes("\n") || text.includes("\r")) throw frameProtocolFault();
    this.#handlers?.onData(Buffer.from(`${text}\n`, "utf8"));
  }

  #enqueueFrame(opcode: number, payload: Buffer, admission?: JsonRpcRecordWriteAdmission): Promise<void> {
    const operation = this.#writeTail.then(async () => {
      if (!this.running) throw new TransportFault("closed", "The remote Codex channel closed before write.");
      this.#options.assertCurrent();
      const processHandle = this.#process;
      if (processHandle === undefined) throw new TransportFault("closed", "The remote Codex proxy is unavailable.");
      if (admission?.beforeWrite !== undefined && !await admission.beforeWrite()) return;
      if (!this.running || this.#process !== processHandle) throw new TransportFault("closed", "The remote Codex proxy changed before write.");
      this.#options.assertCurrent();
      if (admission?.finalBeforeWrite !== undefined && !admission.finalBeforeWrite()) return;
      await writeProcessBytes(processHandle, clientFrame(opcode, payload));
    });
    this.#writeTail = operation.catch(() => undefined);
    return operation;
  }

  async #writeCloseFrame(processHandle: RemoteProcessHandle): Promise<void> {
    await writeProcessBytes(processHandle, clientFrame(0x8, Buffer.alloc(0)));
  }

  #clearHandshake(success = false): void {
    if (this.#handshakeTimer !== undefined) clearTimeout(this.#handshakeTimer);
    this.#handshakeTimer = undefined;
    const resolve = this.#handshakeResolve;
    const reject = this.#handshakeReject;
    this.#handshakeResolve = undefined;
    this.#handshakeReject = undefined;
    if (success) resolve?.();
    else reject?.(new TransportFault("closed", "The remote Codex WebSocket handshake was closed."));
  }

  #fail(fault: TransportFault): void {
    if (this.#state === "closed" || this.#state === "closing") return;
    const starting = this.#state === "starting";
    this.#state = "closed";
    if (this.#handshakeTimer !== undefined) clearTimeout(this.#handshakeTimer);
    this.#handshakeTimer = undefined;
    const reject = this.#handshakeReject;
    this.#handshakeResolve = undefined;
    this.#handshakeReject = undefined;
    this.#handshakeBuffer = Buffer.alloc(0);
    this.#frameBuffer = Buffer.alloc(0);
    this.#killProxy();
    if (starting) {
      reject?.(fault);
      return;
    }
    if (this.#exitDelivered) return;
    this.#exitDelivered = true;
    void Promise.resolve(this.#handlers?.onExit(fault)).catch(() => undefined);
  }

  #killProxy(): void {
    const processHandle = this.#process;
    this.#process = undefined;
    if (processHandle !== undefined && processHandle.exitCode === null && processHandle.signalCode === null) {
      try { processHandle.kill("SIGKILL"); } catch { /* The captured channel closes below. */ }
      try { processHandle.stdin.end(); } catch { /* The captured channel may already be closed. */ }
    }
    this.#lifetime.abort();
  }
}

async function ensureDaemon(options: RemoteCodexWebSocketChannelOptions, signal: AbortSignal): Promise<string> {
  options.assertCurrent();
  const peer = options.executable === DEVICE_PEER_RUNTIME_EXECUTABLES.codex;
  const rules = await runRemoteCommand(options.processes, {
    executable: peer ? DEVICE_PEER_RUNTIME_EXECUTABLES.node : "/bin/sh",
    args: peer ? ["-e", pairedCodexRulesProgram()] : ["-c", REMOTE_CODEX_RULES_SCRIPT, "joko-rules", options.profileRoot],
    cwd: options.workspaceRoot, timeoutMs: PROBE_TIMEOUT_MS, signal
  });
  options.assertCurrent();
  if (rules.exitCode !== 0 || rules.stdout.length !== 0) throw remoteRuntimeFault("The remote Codex desktop rules could not be prepared.");
  const version = async () => {
    options.assertCurrent();
    const result = await runRemoteCommand(options.processes, {
      executable: options.executable,
      args: ["app-server", "daemon", "version"],
      cwd: options.workspaceRoot,
      env: { CODEX_HOME: options.profileRoot },
      timeoutMs: PROBE_TIMEOUT_MS,
      signal
    });
    options.assertCurrent();
    return result;
  };
  let available = await version();
  if (available.exitCode !== 0) {
    options.assertCurrent();
    const bootstrap = await runRemoteCommand(options.processes, {
      executable: options.executable,
      args: ["app-server", "daemon", "bootstrap", "--remote-control"],
      cwd: options.workspaceRoot,
      env: { CODEX_HOME: options.profileRoot },
      timeoutMs: DAEMON_BOOTSTRAP_TIMEOUT_MS,
      signal
    });
    options.assertCurrent();
    if (bootstrap.exitCode !== 0) throw remoteRuntimeFault("The remote Codex daemon could not be bootstrapped.");
    available = await version();
  }
  if (available.exitCode !== 0) throw remoteRuntimeFault("The remote Codex daemon is unavailable.");
  return daemonSocketPath(available.stdout, options.profileRoot, options.pathStyle);
}

function daemonSocketPath(stdout: Buffer, profileRoot: string, pathStyle: "posix" | "win32"): string {
  let value: unknown;
  try {
    value = JSON.parse(stdout.toString("utf8"));
  } catch {
    throw remoteRuntimeFault("The remote Codex daemon returned invalid availability metadata.");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw remoteRuntimeFault("The remote Codex daemon returned invalid availability metadata.");
  }
  const record = value as Readonly<Record<string, unknown>>;
  const socketPath = typeof record["socketPath"] === "string"
    ? record["socketPath"]
    : typeof record["socket_path"] === "string"
      ? record["socket_path"]
      : undefined;
  const paths = remotePaths(pathStyle);
  const relative = socketPath === undefined ? undefined : paths.relative(profileRoot, socketPath);
  const invalid = socketPath === undefined || (pathStyle === "win32"
    ? socketPath.length > 512 || !/^\\\\\.\\pipe\\[A-Za-z0-9._-]+$/u.test(socketPath)
    : !normalizedAbsoluteRemotePath(socketPath, pathStyle)
      || relative === undefined || relative === "" || relative === ".."
      || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative));
  if (invalid) {
    throw remoteRuntimeFault("The remote Codex daemon socket is outside its isolated profile.");
  }
  return socketPath;
}

function clientFrame(opcode: number, payload: Buffer): Buffer {
  if (payload.byteLength > MAXIMUM_MESSAGE_BYTES) throw new TransportFault("buffer_overflow", "The remote Codex WebSocket output exceeded its byte limit.");
  const extended = payload.byteLength < 126 ? 0 : payload.byteLength <= 0xffff ? 2 : 8;
  const frame = Buffer.allocUnsafe(2 + extended + 4 + payload.byteLength);
  frame[0] = 0x80 | opcode;
  if (extended === 0) frame[1] = 0x80 | payload.byteLength;
  else if (extended === 2) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(payload.byteLength, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(payload.byteLength), 2);
  }
  const maskOffset = 2 + extended;
  randomBytes(4).copy(frame, maskOffset);
  for (let index = 0; index < payload.byteLength; index += 1) {
    frame[maskOffset + 4 + index] = payload[index]! ^ frame[maskOffset + (index % 4)]!;
  }
  return frame;
}

function decodeUtf8(value: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    throw frameProtocolFault();
  }
}

function frameProtocolFault(): TransportFault {
  return new TransportFault("protocol_violation", "The remote Codex WebSocket peer emitted an invalid frame.");
}

async function writeProcessBytes(processHandle: RemoteProcessHandle, bytes: Buffer): Promise<void> {
  if (processHandle.exitCode !== null || processHandle.signalCode !== null) {
    throw new TransportFault("write_failed", "The remote Codex proxy closed before write.", { stateMayHaveChanged: true });
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error | null): void => {
      if (settled) return;
      settled = true;
      if (error === undefined || error === null) resolve();
      else reject(new TransportFault("write_failed", "The remote Codex proxy write failed.", { stateMayHaveChanged: true }));
    };
    try {
      processHandle.stdin.write(bytes, finish);
    } catch {
      finish(new Error("write failed"));
    }
  });
}

async function processExitBefore(processHandle: RemoteProcessHandle, timeoutMs: number): Promise<boolean> {
  if (processHandle.exitCode !== null || processHandle.signalCode !== null) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      new Promise<true>((resolve) => processHandle.once("exit", () => resolve(true))),
      timeout
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function requireRemoteBinding(target: TargetDescriptor): RemoteWorkspaceBinding {
  const binding = target.remoteWorkspace;
  if (binding === undefined || !validRemoteBindingIdentity(binding)
    || !normalizedAbsoluteRemotePath(binding.workspaceRoot,
      binding.kind === "ssh" || binding.workspaceRoot.startsWith("/") ? "posix" : "win32")) {
    throw remoteRuntimeFault("The remote Codex Target binding is invalid.");
  }
  return binding;
}

function normalizedAbsoluteRemotePath(value: string, pathStyle: "posix" | "win32"): boolean {
  const paths = remotePaths(pathStyle);
  return value.length > 0
    && value.length <= 16_384
    && !/[\u0000-\u001f\u007f]/u.test(value)
    && paths.isAbsolute(value)
    && paths.normalize(value) === value;
}

function remotePaths(pathStyle: "posix" | "win32"): PlatformPath {
  return pathStyle === "win32" ? win32 : posix;
}

function executionDomainFor(executionIdentity: string, profileRoot: string): string {
  return JSON.stringify({
    kind: "remote-codex-profile-v1",
    executionIdentity,
    profileRoot
  });
}

function validRemoteBindingIdentity(binding: RemoteWorkspaceBinding): boolean {
  return binding.kind === "ssh"
    ? boundedIdentity(binding.hostTargetId) && boundedIdentity(binding.hostId)
    : boundedIdentity(binding.controllerDeviceId) && boundedIdentity(binding.targetDeviceId);
}

function sameRemoteWorkspaceAuthority(left: RemoteWorkspaceBinding, right: RemoteWorkspaceBinding): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind === "ssh" && right.kind === "ssh"
    ? left.hostTargetId === right.hostTargetId && left.hostId === right.hostId
    : left.kind === "device_peer" && right.kind === "device_peer"
      && left.controllerDeviceId === right.controllerDeviceId
      && left.targetDeviceId === right.targetDeviceId;
}

function boundedIdentity(value: string): boolean {
  return value.length > 0 && value.length <= 512 && value === value.trim()
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function targetSignature(target: TargetDescriptor): string {
  return JSON.stringify({
    id: target.id,
    backendId: target.backendId,
    displayName: target.displayName,
    workspaceRoot: target.workspaceRoot,
    managed: target.managed,
    trusted: target.trusted,
    remoteWorkspace: target.remoteWorkspace ?? null
  });
}

function remoteRuntimeFault(message: string): Error {
  return new Error(message);
}
