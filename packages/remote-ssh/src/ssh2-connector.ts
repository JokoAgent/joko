import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { constants as osConstants } from "node:os";
import { connect as connectTcp } from "node:net";
import { posix as remotePath } from "node:path";
import type { Duplex, Readable, Writable } from "node:stream";
import ssh2, {
  type ClientChannel,
  type ClientErrorExtensions,
  type ConnectConfig,
  type FileEntryWithStats,
  type IdentityCallback,
  type ParsedKey,
  type SignCallback,
  type SigningRequestOptions,
  type SFTPWrapper,
  type Stats
} from "ssh2";
import { isRemoteSshError, RemoteSshError } from "./errors.js";
import { openSsh2Terminal, type Ssh2TerminalTimeouts } from "./ssh2-terminal.js";
import type {
  AgentAuthConnection,
  AgentAuthExecutionRequest,
  AgentAuthExecutionResult,
  RemoteDirectoryEntry,
  RemoteFileReadRequest,
  RemoteFileStat,
  RemoteFileTransportPort,
  RemoteFileVerification,
  RemoteFileWriteRequest,
  RemoteForwardingTransportPort,
  RemoteForwardRequest,
  RemoteReverseForwardHandle,
  RemoteReverseForwardRequest,
  RemoteProcessHandle,
  RemoteProcessStartRequest,
  RemoteProcessTransportPort,
  RemoteSshTransportCapabilities,
  RemoteTerminalStartRequest,
  RemoteTerminalTransportPort,
  ResolvedAgentAuthConnectorPort,
  ResolvedAgentAuthConnectorRequest
} from "./types.js";
import { AgentAuthConnectorFailure, MAXIMUM_MANAGED_PI_EXECUTABLE_BYTES } from "./types.js";

const { Client, utils, BaseAgent, createAgent } = ssh2;

/** The selected public identity is the entire authority granted to this agent. */
class SelectedKeyAgent extends BaseAgent {
  readonly #agent: InstanceType<typeof BaseAgent>;
  readonly #publicKey: Buffer;
  constructor(endpoint: string, publicKey: Uint8Array, readonly failed: () => void) {
    super();
    this.#agent = createAgent(endpoint);
    if (publicKey.byteLength === 0 || publicKey.byteLength > 64 * 1024) throw new RemoteSshError("NODE_KEY_CHANGED", "The selected node key changed.", false);
    const parsed = utils.parseKey(Buffer.from(publicKey));
    if (parsed instanceof Error || parsed.isPrivateKey()) throw new RemoteSshError("NODE_KEY_CHANGED", "The selected node key changed.", false);
    this.#publicKey = parsed.getPublicSSH();
  }
  #matches(key: string | Buffer | ParsedKey): boolean {
    const parsed = typeof key === "object" && "getPublicSSH" in key ? key : utils.parseKey(key);
    return !(parsed instanceof Error) && parsed.getPublicSSH().equals(this.#publicKey);
  }
  getIdentities(callback: IdentityCallback): void {
    this.#agent.getIdentities((error, keys) => {
      const selected = error ? undefined : keys?.find((key) => !(typeof key === "object" && "pubKey" in key) && this.#matches(key));
      if (!selected) { this.failed(); callback(new Error("Selected SSH identity is unavailable.")); return; }
      callback(null, [selected]);
    });
  }
  sign(key: string | Buffer | ParsedKey, data: Buffer, options: SigningRequestOptions | SignCallback, callback?: SignCallback): void {
    const done = typeof options === "function" ? options : callback;
    if (!done) return;
    if (!this.#matches(key)) { this.failed(); done(new Error("Selected SSH identity is unavailable.")); return; }
    this.#agent.sign(key, data, typeof options === "function" ? {} : options, (error, signature) => {
      if (error) { this.failed(); done(new Error("Selected SSH identity is unavailable.")); return; }
      done(null, signature);
    });
  }
}

const MAXIMUM_FILE_TRANSFER_BYTES = 64 * 1_024 * 1_024;
const MAXIMUM_FILE_DELIVERY_BYTES = 100 * 1_024 * 1_024;
// Keep each range below ssh2's non-OpenSSH packet limit and cap speculative
// reads at 240 KiB before rechecking the original file grant.
const VERIFIED_READ_BYTES = 30 * 1_024;
const VERIFIED_READ_WINDOW = 8;
const MAXIMUM_DIRECTORY_ENTRIES = 10_000;
const MAXIMUM_DIRECTORY_DEPTH = 128;
const MAXIMUM_PROCESS_ARGUMENT_BYTES = 256 * 1_024;
const DEFAULT_READY_TIMEOUT_MS = 20_000;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 10_000;
const DEFAULT_KEEPALIVE_COUNT_MAX = 3;

const SSH2_CAPABILITIES: RemoteSshTransportCapabilities = Object.freeze({
  commandExecution: true,
  processStreaming: true,
  interactiveTerminal: true,
  fileTransfer: true,
  tcpForwarding: true
});

export interface Ssh2ResolvedAgentAuthConnectorOptions {
  /** Service-owned agent endpoint. It is never projected through public contracts. */
  readonly systemAgentEndpoint?: string;
  readonly readyTimeoutMs?: number;
  readonly keepaliveIntervalMs?: number;
  readonly keepaliveCountMax?: number;
  readonly terminalOpenTimeoutMs?: number;
  readonly terminalOperationTimeoutMs?: number;
  readonly terminalStopTimeoutMs?: number;
  readonly terminalDrainTimeoutMs?: number;
}

/**
 * Production SSH transport. All thrown errors are stable and intentionally
 * omit server text, commands, paths, credentials, and stream contents.
 */
export class Ssh2ResolvedAgentAuthConnector implements ResolvedAgentAuthConnectorPort {
  readonly capabilities = SSH2_CAPABILITIES;
  readonly #systemAgentEndpoint: string | undefined;
  readonly #readyTimeoutMs: number;
  readonly #keepaliveIntervalMs: number;
  readonly #keepaliveCountMax: number;
  readonly #terminalTimeouts: Ssh2TerminalTimeouts;

  constructor(options: Ssh2ResolvedAgentAuthConnectorOptions = {}) {
    this.#systemAgentEndpoint = options.systemAgentEndpoint;
    this.#terminalTimeouts = Object.freeze({
      open: boundedInteger(options.terminalOpenTimeoutMs ?? 20_000, "terminal open timeout", 1, 120_000),
      operation: boundedInteger(options.terminalOperationTimeoutMs ?? 5_000, "terminal operation timeout", 1, 30_000),
      stop: boundedInteger(options.terminalStopTimeoutMs ?? 2_000, "terminal stop timeout", 1, 30_000),
      drain: boundedInteger(options.terminalDrainTimeoutMs ?? 1_000, "terminal output drain timeout", 1, 2_000)
    });
    this.#readyTimeoutMs = boundedInteger(
      options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
      "ready timeout",
      1,
      120_000
    );
    this.#keepaliveIntervalMs = boundedInteger(
      options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS,
      "keepalive interval",
      0,
      120_000
    );
    this.#keepaliveCountMax = boundedInteger(
      options.keepaliveCountMax ?? DEFAULT_KEEPALIVE_COUNT_MAX,
      "keepalive count",
      1,
      100
    );
  }

  async connect(request: ResolvedAgentAuthConnectorRequest): Promise<AgentAuthConnection> {
    const host = boundedText(request.hostname, "hostname", 1_024);
    const username = boundedText(request.user, "user", 256);
    const port = boundedInteger(request.port, "port", 1, 65_535);
    if (request.signal.aborted) throw abortedError();

    const privateKey = request.authentication.kind === "private_key"
      ? Buffer.from(request.authentication.privateKey)
      : undefined;
    const passphrase = request.authentication.kind === "private_key" && request.authentication.passphrase !== undefined
      ? Buffer.from(request.authentication.passphrase)
      : undefined;

    try {
      if (privateKey !== undefined) {
        if (
          privateKey.byteLength === 0 || privateKey.byteLength > 1_024 * 1_024 ||
          passphrase !== undefined && passphrase.byteLength > 64 * 1_024
        ) throw new AgentAuthConnectorFailure("AUTHENTICATION_FAILED");
        const parsed = utils.parseKey(privateKey, passphrase);
        if (parsed instanceof Error || !parsed.isPrivateKey()) {
          throw new AgentAuthConnectorFailure("AUTHENTICATION_FAILED");
        }
      }

      const agentEndpoint = request.authentication.kind !== "private_key"
        ? resolveSystemAgentEndpoint(request.authentication.endpoint, this.#systemAgentEndpoint)
        : undefined;
      if (request.authentication.kind === "agent_key" && agentEndpoint === undefined) {
        throw new RemoteSshError("NODE_KEY_UNAVAILABLE", "The selected node key is unavailable in the SSH agent.", false);
      }
      if (request.authentication.kind === "system_agent" && agentEndpoint === undefined) {
        throw new AgentAuthConnectorFailure("AUTHENTICATION_FAILED");
      }

      return await new Promise<AgentAuthConnection>((resolve, reject) => {
        const client = new Client();
        let settled = false;
        let hostVerificationAttempted = false;
        let authenticationReported = false;
        let verificationFailure: unknown;
        let identityFailure: RemoteSshError | undefined;
        const agent = request.authentication.kind === "agent_key"
          ? new SelectedKeyAgent(agentEndpoint!, request.authentication.publicKey, () => {
            identityFailure = new RemoteSshError("NODE_KEY_UNAVAILABLE", "The selected node key is unavailable in the SSH agent.", false);
          }) : agentEndpoint;

        const cleanupBeforeReady = (): void => {
          request.signal.removeEventListener("abort", onAbort);
          client.removeListener("ready", onReady);
          client.removeListener("error", onError);
          client.removeListener("close", onClose);
        };
        const fail = (error: unknown): void => {
          if (settled) return;
          settled = true;
          cleanupBeforeReady();
          // Agent callbacks may report a second error after authentication has
          // already failed. The closed client must not emit an unhandled event.
          client.on("error", () => undefined);
          client.destroy();
          reject(safeConnectFailure(error));
        };
        const onAbort = (): void => fail(abortedError());
        const onError = (error: Error & ClientErrorExtensions): void => {
          fail(verificationFailure ?? identityFailure ?? connectorFailure(error));
        };
        const onClose = (): void => fail(verificationFailure ?? identityFailure ?? new AgentAuthConnectorFailure("CONNECTION_FAILED"));
        const onReady = (): void => {
          if (!hostVerificationAttempted || !authenticationReported) {
            fail(new RemoteSshError(
              "CONNECTOR_PROTOCOL",
              "The SSH connector did not complete the required verification lifecycle.",
              false
            ));
            return;
          }
          if (request.signal.aborted) {
            fail(abortedError());
            return;
          }
          settled = true;
          cleanupBeforeReady();
          resolve(new Ssh2AgentAuthConnection(client, this.#terminalTimeouts));
        };

        request.signal.addEventListener("abort", onAbort, { once: true });
        client.once("ready", onReady);
        client.once("error", onError);
        client.once("close", onClose);

        const config: ConnectConfig = {
          ...(request.socket ? { sock: request.socket } : {}),
          host,
          port,
          username,
          readyTimeout: this.#readyTimeoutMs,
          keepaliveInterval: this.#keepaliveIntervalMs,
          keepaliveCountMax: this.#keepaliveCountMax,
          strictVendor: true,
          authHandler: request.authentication.kind === "private_key" ? ["publickey"] : ["agent"],
          ...(privateKey === undefined ? {} : { privateKey }),
          ...(passphrase === undefined ? {} : { passphrase }),
          ...(agent === undefined ? {} : { agent }),
          hostVerifier: (key: Buffer, done: (accepted: boolean) => void): void => {
            hostVerificationAttempted = true;
            let algorithm: string;
            try {
              const parsed = utils.parseKey(key);
              if (parsed instanceof Error) throw parsed;
              algorithm = parsed.type;
            } catch {
              verificationFailure = new RemoteSshError(
                "HOST_KEY_INVALID",
                "The SSH server presented an invalid host key.",
                false
              );
              done(false);
              return;
            }
            const publicKey = Buffer.from(key);
            void Promise.resolve(request.verifyHostKey({ algorithm, key: publicKey }))
              .then(() => {
                if (request.signal.aborted || settled) {
                  done(false);
                  return;
                }
                try {
                  request.onAuthenticating();
                  authenticationReported = true;
                  done(true);
                } catch {
                  verificationFailure = new RemoteSshError(
                    "CONNECTOR_PROTOCOL",
                    "The SSH connector authentication lifecycle failed safely.",
                    false
                  );
                  done(false);
                }
              })
              .catch((error: unknown) => {
                verificationFailure = error;
                done(false);
              });
          }
        };

        try {
          client.connect(config);
        } catch (error) {
          fail(error);
        }
      });
    } finally {
      privateKey?.fill(0);
      passphrase?.fill(0);
    }
  }
}

class Ssh2AgentAuthConnection implements AgentAuthConnection {
  readonly capabilities = SSH2_CAPABILITIES;
  readonly processes: RemoteProcessTransportPort;
  readonly terminals: RemoteTerminalTransportPort;
  readonly files: RemoteFileTransportPort;
  readonly forwarding: RemoteForwardingTransportPort;
  readonly #client: InstanceType<typeof Client>;
  readonly #reverseForwards = new Map<string, {
    readonly remoteHost: "127.0.0.1" | "::1" | "localhost";
    readonly localHost: "127.0.0.1" | "::1" | "localhost";
    readonly localPort: number;
  }>();
  readonly #lifetime = new AbortController();
  readonly closed = this.#lifetime.signal;
  #sftpPromise: Promise<SFTPWrapper> | undefined;

  constructor(client: InstanceType<typeof Client>, terminalTimeouts: Ssh2TerminalTimeouts) {
    this.#client = client;
    this.processes = Object.freeze({
      open: (request: RemoteProcessStartRequest) => this.openProcess(request)
    });
    this.terminals = Object.freeze({ open: async (request: RemoteTerminalStartRequest) => {
      this.assertOpen();
      const command = processCommand({ executable: request.executable, args: request.args, cwd: request.cwd });
      return openSsh2Terminal(client, command, request, terminalTimeouts);
    } });
    this.files = new Ssh2RemoteFileTransport(
      (signal) => this.sftp(signal),
      () => this.invalidateSftp()
    );
    this.forwarding = Object.freeze({
      open: (request: RemoteForwardRequest) => this.openForward(request),
      listen: (request: RemoteReverseForwardRequest) => this.openReverseForward(request)
    });
    client.on("tcp connection", (details, accept, reject) => {
      const route = this.#reverseForwards.get(`${details.destIP}:${details.destPort}`) ?? ((details.destIP === "127.0.0.1" || details.destIP === "::1") ? this.#reverseForwards.get(`localhost:${details.destPort}`) : undefined);
      if (route === undefined) {
        reject();
        return;
      }
      let channel: ClientChannel;
      try {
        channel = accept();
      } catch {
        reject();
        return;
      }
      const socket = connectTcp({ host: route.localHost, port: route.localPort });
      socket.once("error", () => channel.destroy());
      channel.once("error", () => socket.destroy());
      channel.once("close", () => socket.destroy());
      socket.once("close", () => channel.destroy());
      channel.pipe(socket).pipe(channel);
    });
    // The authenticated client's error can precede its terminal close event.
    client.on("error", () => undefined);
    client.once("close", () => {
      this.#sftpPromise = undefined;
      this.#lifetime.abort();
    });
  }

  async execute(request: AgentAuthExecutionRequest): Promise<AgentAuthExecutionResult> {
    this.assertOpen();
    if (request.signal.aborted) throw abortedError();
    const command = request.cwd === undefined
      ? request.command
      : `cd -- ${quotePosix(request.cwd)} && ${request.command}`;
    return new Promise<AgentAuthExecutionResult>((resolve, reject) => {
      let channel: ClientChannel | undefined;
      let settled = false;
      let exitCode: number | null = null;
      let signal: string | undefined;
      let outputCapped = false;
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;

      const cleanup = (): void => {
        clearTimeout(timer);
        request.signal.removeEventListener("abort", onAbort);
      };
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        closeChannel(channel);
        reject(isRemoteSshError(error)
          ? error
          : new RemoteSshError("EXECUTION_FAILED", "The SSH command failed safely.", true));
      };
      const finish = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(Object.freeze({
          stdout: Buffer.concat(stdout, stdoutBytes).toString("utf8"),
          stderr: Buffer.concat(stderr, stderrBytes).toString("utf8"),
          exitCode,
          ...(signal === undefined ? {} : { signal }),
          outputCapped
        }));
      };
      const capStream = (chunks: Buffer[], bytes: number, chunk: Buffer | string): number => {
        const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remaining = request.maxOutputBytes - bytes;
        if (remaining > 0) {
          const accepted = value.byteLength > remaining ? value.subarray(0, remaining) : value;
          chunks.push(Buffer.from(accepted));
          bytes += accepted.byteLength;
        }
        if (value.byteLength > remaining) {
          outputCapped = true;
          closeChannel(channel);
        }
        return bytes;
      };
      const onAbort = (): void => fail(abortedError());
      const timer = setTimeout(
        () => fail(new RemoteSshError("EXECUTION_TIMEOUT", "The SSH command timed out.", true)),
        request.timeoutMs
      );
      timer.unref?.();
      request.signal.addEventListener("abort", onAbort, { once: true });

      try {
        this.#client.exec(command, (error, stream) => {
          if (error || stream === undefined) {
            fail(error);
            return;
          }
          channel = stream;
          if (settled) {
            closeChannel(stream);
            return;
          }
          stream.on("data", (chunk: Buffer | string) => {
            stdoutBytes = capStream(stdout, stdoutBytes, chunk);
          });
          stream.stderr.on("data", (chunk: Buffer | string) => {
            stderrBytes = capStream(stderr, stderrBytes, chunk);
          });
          stream.once("error", fail);
          stream.stderr.once("error", fail);
          stream.once("exit", (code: number | null, exitSignal?: string) => {
            exitCode = code;
            signal = typeof exitSignal === "string" && exitSignal.length <= 64 ? exitSignal : undefined;
          });
          stream.once("close", finish);
          if (request.input === undefined) stream.end();
          else stream.end(request.input, "utf8");
        });
      } catch (error) {
        fail(error);
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed.aborted) return;
    this.#lifetime.abort();
    const client = this.#client;
    this.invalidateSftp();
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.removeListener("close", finish);
        resolve();
      };
      const timer = setTimeout(() => {
        client.destroy();
        finish();
      }, 1_000);
      timer.unref?.();
      client.once("close", finish);
      try {
        client.end();
      } catch {
        client.destroy();
        finish();
      }
    });
  }

  private async openProcess(request: RemoteProcessStartRequest): Promise<RemoteProcessHandle> {
    this.assertOpen();
    const command = processCommand(request);
    const signal = request.signal;
    if (signal?.aborted === true) throw abortedError();
    return new Promise<RemoteProcessHandle>((resolve, reject) => {
      let pending = true;
      const finish = (): boolean => {
        if (!pending) return false;
        pending = false;
        signal?.removeEventListener("abort", onAbort);
        return true;
      };
      const onAbort = (): void => { if (finish()) reject(abortedError()); };
      const failure = (): RemoteSshError => new RemoteSshError(
        "EXECUTION_FAILED",
        "The remote process could not be started safely.",
        true
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.#client.exec(command, (error, stream) => {
          if (!finish()) {
            closeChannel(stream);
            return;
          }
          if (error || stream === undefined) {
            closeChannel(stream);
            reject(failure());
            return;
          }
          if (signal?.aborted === true) {
            closeChannel(stream);
            reject(abortedError());
            return;
          }
          resolve(new Ssh2RemoteProcessHandle(stream, signal));
        });
      } catch {
        if (finish()) reject(failure());
      }
    });
  }

  private async openForward(request: RemoteForwardRequest): Promise<Duplex> {
    this.assertOpen();
    const destinationHost = request.destinationHost;
    if (destinationHost !== "127.0.0.1" && destinationHost !== "::1" && destinationHost !== "localhost") {
      throw new RemoteSshError("INVALID_ARGUMENT", "TCP forwarding is restricted to remote loopback.", false);
    }
    const destinationPort = boundedInteger(request.destinationPort, "destination port", 1, 65_535);
    if (request.signal?.aborted === true) throw abortedError();
    return new Promise<Duplex>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => request.signal?.removeEventListener("abort", onAbort);
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(abortedError());
      };
      request.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.#client.forwardOut("127.0.0.1", 0, destinationHost, destinationPort, (error, stream) => {
          if (settled) {
            stream?.destroy();
            return;
          }
          settled = true;
          cleanup();
          if (error || stream === undefined) {
            reject(new RemoteSshError("FORWARDING_FAILED", "The SSH TCP forward failed safely.", true));
            return;
          }
          if (request.signal?.aborted === true) {
            stream.destroy();
            reject(abortedError());
            return;
          }
          const onStreamAbort = (): void => { stream.destroy(); };
          request.signal?.addEventListener("abort", onStreamAbort, { once: true });
          stream.once("close", () => request.signal?.removeEventListener("abort", onStreamAbort));
          resolve(stream);
        });
      } catch {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new RemoteSshError("FORWARDING_FAILED", "The SSH TCP forward failed safely.", true));
        }
      }
    });
  }

  private async openReverseForward(
    request: RemoteReverseForwardRequest
  ): Promise<RemoteReverseForwardHandle> {
    this.assertOpen();
    const localHost = loopbackHost(request.localDestinationHost, "local destination");
    const localPort = boundedInteger(request.localDestinationPort, "local destination port", 1, 65_535);
    const remoteHost = loopbackHost(request.remoteListenHost ?? "127.0.0.1", "remote listen");
    const requestedRemotePort = request.remoteListenPort === undefined || request.remoteListenPort === 0
      ? 0
      : boundedInteger(request.remoteListenPort, "remote listen port", 1_024, 65_535);
    if (request.signal?.aborted === true) throw abortedError();
    const remotePort = await new Promise<number>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => request.signal?.removeEventListener("abort", onAbort);
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(abortedError());
      };
      request.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.#client.forwardIn(remoteHost, requestedRemotePort, (error, assignedPort) => {
          if (settled) {
            if (!error && assignedPort !== undefined && !this.closed.aborted) {
              try { this.#client.unforwardIn(remoteHost, assignedPort, () => undefined); } catch {}
            }
            return;
          }
          settled = true;
          cleanup();
          if (error || assignedPort === undefined) {
            reject(new RemoteSshError("FORWARDING_FAILED", "The SSH reverse forward failed safely.", true));
            return;
          }
          resolve(assignedPort);
        });
      } catch {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new RemoteSshError("FORWARDING_FAILED", "The SSH reverse forward failed safely.", true));
        }
      }
    });
    const forwardKey = `${remoteHost}:${remotePort}`;
    this.#reverseForwards.set(forwardKey, { remoteHost, localHost, localPort });
    let closed = false;
    const handle: RemoteReverseForwardHandle = Object.freeze({
      remoteHost,
      remotePort,
      close: async (): Promise<void> => {
        if (closed) return;
        closed = true;
        request.signal?.removeEventListener("abort", closeOnAbort);
        this.#reverseForwards.delete(forwardKey);
        if (this.closed.aborted) return;
        await new Promise<void>((resolve) => {
          try {
            this.#client.unforwardIn(remoteHost, remotePort, () => resolve());
          } catch {
            resolve();
          }
        });
      }
    });
    const closeOnAbort = (): void => { void handle.close(); };
    request.signal?.addEventListener("abort", closeOnAbort, { once: true });
    return handle;
  }

  private async sftp(signal?: AbortSignal): Promise<SFTPWrapper> {
    this.assertOpen();
    if (signal?.aborted === true) throw abortedError();
    if (this.#sftpPromise !== undefined) return this.#sftpPromise;
    const operation = new Promise<SFTPWrapper>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => signal?.removeEventListener("abort", onAbort);
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        this.#sftpPromise = undefined;
        reject(abortedError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.#client.sftp((error, sftp) => {
          if (settled) {
            sftp?.end();
            return;
          }
          settled = true;
          cleanup();
          if (error || sftp === undefined) {
            this.#sftpPromise = undefined;
            reject(new RemoteSshError(
              "FILE_TRANSFER_UNAVAILABLE",
              "The SSH server does not provide the required file transport.",
              false
            ));
            return;
          }
          sftp.once("close", () => {
            if (this.#sftpPromise === operation) this.#sftpPromise = undefined;
          });
          resolve(sftp);
        });
      } catch {
        settled = true;
        cleanup();
        this.#sftpPromise = undefined;
        reject(new RemoteSshError(
          "FILE_TRANSFER_UNAVAILABLE",
          "The SSH server does not provide the required file transport.",
          false
        ));
      }
    });
    this.#sftpPromise = operation;
    return operation;
  }

  private invalidateSftp(): void {
    const current = this.#sftpPromise;
    this.#sftpPromise = undefined;
    void current?.then((sftp) => {
      try { sftp.end(); } catch {}
    }, () => undefined);
  }

  private assertOpen(): void {
    if (this.closed.aborted) {
      throw new RemoteSshError("CONNECTION_FAILED", "The SSH connection is closed.", true);
    }
  }
}

function loopbackHost(
  value: string,
  label: string
): "127.0.0.1" | "::1" | "localhost" {
  if (value !== "127.0.0.1" && value !== "::1" && value !== "localhost") {
    throw new RemoteSshError("INVALID_ARGUMENT", `${label} forwarding is restricted to loopback.`, false);
  }
  return value;
}

class Ssh2RemoteProcessHandle extends EventEmitter implements RemoteProcessHandle {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly pid = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly #channel: ClientChannel;
  readonly #signal: AbortSignal | undefined;
  #exited = false;

  constructor(channel: ClientChannel, signal?: AbortSignal) {
    super();
    this.#channel = channel;
    this.stdin = channel;
    this.stdout = channel;
    this.stderr = channel.stderr;
    this.#signal = signal;
    const onAbort = (): void => closeChannel(channel);
    signal?.addEventListener("abort", onAbort, { once: true });
    channel.once("error", (error: Error) => this.emit("error", safeProcessError(error)));
    channel.once("exit", (code: number | null, remoteSignal?: string) => {
      this.exitCode = code;
      this.signalCode = normalizeSignal(remoteSignal);
    });
    channel.once("close", () => {
      signal?.removeEventListener("abort", onAbort);
      this.finish();
    });
    if (signal?.aborted === true) onAbort();
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (this.#exited) return false;
    try {
      this.#channel.signal(signalName(signal));
      return true;
    } catch {
      closeChannel(this.#channel);
      return false;
    }
  }

  private finish(): void {
    if (this.#exited) return;
    this.#exited = true;
    this.emit("exit", this.exitCode, this.signalCode);
  }
}

class Ssh2RemoteFileTransport implements RemoteFileTransportPort {
  readonly #getSftp: (signal?: AbortSignal) => Promise<SFTPWrapper>;
  readonly #invalidate: () => void;

  constructor(getSftp: (signal?: AbortSignal) => Promise<SFTPWrapper>, invalidate: () => void) {
    this.#getSftp = getSftp;
    this.#invalidate = invalidate;
  }

  async realpath(path: string, signal?: AbortSignal): Promise<string> {
    // SFTP realpath(".") is the SSH user's home. No other relative path is accepted.
    const accepted = path === "." ? path : absoluteRemotePath(path);
    return this.withSftp(signal, (sftp) => callbackOperation(
      signal,
      (done) => sftp.realpath(accepted, done),
      this.#invalidate
    ));
  }

  async stat(path: string, signal?: AbortSignal): Promise<RemoteFileStat> {
    const accepted = absoluteRemotePath(path);
    const stats = await this.withSftp(signal, (sftp) => callbackOperation<Stats>(
      signal,
      (done) => sftp.lstat(accepted, done),
      this.#invalidate
    ));
    return statProjection(stats);
  }

  async list(path: string, signal?: AbortSignal): Promise<readonly RemoteDirectoryEntry[]> {
    const accepted = absoluteRemotePath(path);
    const entries = await this.withSftp(signal, (sftp) => callbackOperation<FileEntryWithStats[]>(
      signal,
      (done) => sftp.readdir(accepted, done),
      this.#invalidate
    ));
    if (entries.length > MAXIMUM_DIRECTORY_ENTRIES) throw fileFailure();
    return Object.freeze(entries
      .filter((entry) => entry.filename !== "." && entry.filename !== "..")
      .map((entry) => Object.freeze({
        name: directoryName(entry.filename),
        kind: statKind(entry.attrs)
      })));
  }

  async readDigest(path: string, verification: RemoteFileVerification, signal?: AbortSignal): Promise<string> {
    const size = boundedInteger(verification.expected.size, "file size", 1, MAXIMUM_FILE_TRANSFER_BYTES);
    const hash = await this.#readVerified(absoluteRemotePath(path), verification, size, "digest", signal);
    return hash.toString("hex");
  }

  async #readVerified(path: string, verification: RemoteFileVerification, maximumBytes: number,
    result: "digest" | "content", signal?: AbortSignal): Promise<Buffer> {
    const root = absoluteRemotePath(verification.root);
    const relative = remotePath.relative(root, path);
    if (!relative || relative === ".." || relative.startsWith("../")
      || verification.expected?.kind !== "file" || typeof verification.assertCurrent !== "function") {
      throw new RemoteSshError("INVALID_ARGUMENT", "Invalid remote file read authority.", false);
    }
    verification.assertCurrent();
    return this.withSftp(signal, async sftp => {
      const verifyPath = async (expected: RemoteFileStat) => {
        if (await this.realpath(root, signal) !== root || await this.realpath(path, signal) !== path) {
          throw fileFailure();
        }
        const info = await callbackOperation<Stats>(signal, done => sftp.lstat(path, done), this.#invalidate);
        if (info.size > maximumBytes) throw fileFailure();
        const approved = verifyFileStat(info, expected);
        verification.assertCurrent();
        return approved;
      };
      const approved = await verifyPath(verification.expected);
      const value = await readVerifiedHandle(sftp, path, approved, () => verification.assertCurrent(), signal, this.#invalidate, result);
      await verifyPath(approved);
      return value;
    });
  }

  async read(request: RemoteFileReadRequest): Promise<Uint8Array> {
    const path = absoluteRemotePath(request.path);
    if (request.delivery !== undefined) {
      if (request.allowTruncated || request.managedPiExecutable) {
        throw new RemoteSshError("INVALID_ARGUMENT", "Invalid file delivery authority.", false);
      }
      const limit = boundedInteger(request.maximumBytes, "maximum file bytes", 1, MAXIMUM_FILE_DELIVERY_BYTES);
      return this.#readVerified(path, request.delivery, limit, "content", request.signal);
    }
    const maximumBytes = boundedInteger(
      request.maximumBytes,
      "maximum file bytes",
      1,
      fileTransferLimit(path, request.managedPiExecutable)
    );
    return this.withSftp(request.signal, async (sftp) => {
      const info = await callbackOperation<Stats>(
        request.signal,
        (done) => sftp.lstat(path, done),
        this.#invalidate
      );
      if (
        !info.isFile() || info.size < 0 ||
        (info.size > maximumBytes && request.allowTruncated !== true)
      ) throw fileFailure();
      return new Promise<Uint8Array>((resolve, reject) => {
        const stream = sftp.createReadStream(path, request.allowTruncated === true
          ? { start: 0, end: maximumBytes - 1 }
          : undefined);
        const chunks: Buffer[] = [];
        let bytes = 0;
        let settled = false;
        const cleanup = (): void => request.signal?.removeEventListener("abort", onAbort);
        const fail = (error: unknown): void => {
          if (settled) return;
          settled = true;
          cleanup();
          stream.destroy();
          reject(isRemoteSshError(error) ? error : fileFailure());
        };
        const onAbort = (): void => {
          this.#invalidate();
          fail(abortedError());
        };
        request.signal?.addEventListener("abort", onAbort, { once: true });
        stream.on("data", (chunk: Buffer | string) => {
          const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += value.byteLength;
          if (bytes > maximumBytes) {
            fail(fileFailure());
            return;
          }
          chunks.push(Buffer.from(value));
        });
        stream.once("error", fail);
        stream.once("end", () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(Buffer.concat(chunks, bytes));
        });
      });
    });
  }

  async write(request: RemoteFileWriteRequest): Promise<void> {
    const path = absoluteRemotePath(request.path);
    const maximumBytes = fileTransferLimit(path, request.managedPiExecutable);
    if (!(request.content instanceof Uint8Array) || request.content.byteLength > maximumBytes
      || request.managedPiExecutable === true && (request.atomic !== true || request.createOnly === true)) {
      throw new RemoteSshError("INVALID_ARGUMENT", "Remote file content is invalid.", false);
    }
    const mode = request.mode === undefined ? 0o600 : boundedInteger(request.mode, "file mode", 0, 0o777);
    const content = Buffer.from(request.content);
    try {
      if (request.createParents === true) {
        await this.mkdir(remotePath.dirname(path), { recursive: true, mode: 0o700, signal: request.signal });
      }
      await this.withSftp(request.signal, async (sftp) => {
        if (request.createOnly === true) {
          const parent = remotePath.dirname(path);
          const canonicalParent = () => callbackOperation<string>(request.signal, done => sftp.realpath(parent, done), this.#invalidate);
          if (await canonicalParent() !== parent) throw new RemoteSshError("FILE_TRANSFER_FAILED", "The remote destination changed.", false);
          const handle = await callbackOperation<Buffer>(request.signal, done => sftp.open(path, "wx", { mode }, done), this.#invalidate);
          let accepted = false;
          try {
            const validate = async () => {
              if (await canonicalParent() !== parent || await callbackOperation<string>(request.signal, done => sftp.realpath(path, done), this.#invalidate) !== path) {
                throw new RemoteSshError("FILE_TRANSFER_FAILED", "The remote destination changed.", false);
              }
            };
            await validate();
            await callbackOperation<void>(request.signal, done => sftp.write(handle, content, 0, content.byteLength, 0, done), this.#invalidate);
            await validate(); accepted = true;
          } finally {
            // Keep the exclusive handle until validation finishes. A revoked or
            // moved destination is cleared through that handle, never a path
            // which may now name somebody else's file.
            if (!accepted) await callbackOperation<void>(undefined, done => sftp.fsetstat(handle, { size: 0 }, done), () => undefined).catch(() => undefined);
            await callbackOperation<void>(undefined, done => sftp.close(handle, done), () => undefined);
          }
          return;
        }
        if (request.atomic !== true) {
          await callbackOperation<void>(
            request.signal,
            (done) => sftp.writeFile(path, content, { mode, flag: "w" }, done),
            this.#invalidate
          );
          return;
        }
        const temporaryPath = `${path}.joko-${randomBytes(12).toString("hex")}.tmp`;
        try {
          await callbackOperation<void>(
            request.signal,
            (done) => sftp.writeFile(temporaryPath, content, { mode, flag: "wx" }, done),
            this.#invalidate
          );
          await atomicSftpRename(sftp, temporaryPath, path, request.signal, this.#invalidate);
        } catch (error) {
          await callbackOperation<void>(undefined, (done) => sftp.unlink(temporaryPath, done), () => undefined)
            .catch(() => undefined);
          throw error;
        }
      });
    } finally {
      content.fill(0);
    }
  }

  async mkdir(
    path: string,
    options: { readonly recursive?: boolean; readonly mode?: number; readonly signal?: AbortSignal } = {}
  ): Promise<void> {
    const accepted = absoluteRemotePath(path);
    const mode = options.mode === undefined ? 0o700 : boundedInteger(options.mode, "directory mode", 0, 0o777);
    await this.withSftp(options.signal, async (sftp) => {
      const paths = options.recursive === true ? ancestorPaths(accepted) : [accepted];
      for (const current of paths) {
        try {
          await callbackOperation<void>(
            options.signal,
            (done) => sftp.mkdir(current, { mode }, done),
            this.#invalidate
          );
        } catch {
          if (options.recursive !== true) throw fileFailure();
          const info = await callbackOperation<Stats>(
            options.signal,
            (done) => sftp.lstat(current, done),
            this.#invalidate
          ).catch(() => undefined);
          if (info === undefined || !info.isDirectory()) throw fileFailure();
        }
      }
    });
  }

  async rename(sourcePath: string, destinationPath: string, signal?: AbortSignal): Promise<void> {
    const source = absoluteRemotePath(sourcePath);
    const destination = absoluteRemotePath(destinationPath);
    // A move to a new name uses SFTP's no-overwrite request. Atomic text
    // replacement explicitly selects the OpenSSH extension in write().
    await this.withSftp(signal, (sftp) => callbackOperation<void>(
      signal,
      (done) => sftp.rename(source, destination, done),
      this.#invalidate
    ));
  }

  async remove(
    path: string,
    options: { readonly recursive?: boolean; readonly signal?: AbortSignal } = {}
  ): Promise<void> {
    const accepted = absoluteRemotePath(path);
    if (accepted === "/") throw new RemoteSshError("INVALID_ARGUMENT", "The remote filesystem root cannot be removed.", false);
    await this.withSftp(options.signal, async (sftp) => {
      const counter = { value: 0 };
      await removeEntry(sftp, accepted, options.recursive === true, options.signal, this.#invalidate, 0, counter);
    });
  }

  private async withSftp<T>(
    signal: AbortSignal | undefined,
    operation: (sftp: SFTPWrapper) => Promise<T>
  ): Promise<T> {
    if (signal?.aborted === true) throw abortedError();
    try {
      return await operation(await this.#getSftp(signal));
    } catch (error) {
      if (isRemoteSshError(error)) throw error;
      throw fileFailure();
    }
  }
}

function verifyFileStat(info: Stats, expected: RemoteFileStat): RemoteFileStat {
  const current = statProjection(info);
  if (current.kind !== "file" || current.size < 1 || current.size !== expected.size || current.modifiedAt !== expected.modifiedAt
    || current.mode !== expected.mode || current.version !== expected.version) throw fileFailure();
  return current;
}

async function readVerifiedHandle(sftp: SFTPWrapper, path: string, approved: RemoteFileStat, assertCurrent: () => void,
  signal: AbortSignal | undefined, invalidate: () => void, result: "digest" | "content"): Promise<Buffer> {
  let reading = true, retired = false;
  const retire = () => {
    if (retired) return;
    retired = true;
    invalidate();
  };
  const handle = await callbackOperation<Buffer>(signal, done => sftp.open(path, "r", done), retire);
  const checkHandle = async () => {
    const stats = await callbackOperation<Stats>(signal, done => sftp.fstat(handle, done), retire);
    verifyFileStat(stats, approved);
    assertCurrent();
  };
  try {
    await checkHandle();
    const digest = result === "digest" ? createHash("sha256") : undefined;
    // Hash only complete, ordered windows. Short and delayed replies can fill
    // individual ranges out of order without requiring a second file-sized buffer.
    const content = Buffer.alloc(digest ? Math.min(approved.size, VERIFIED_READ_BYTES * VERIFIED_READ_WINDOW) : approved.size);
    const range = async (position: number, end: number, base: number) => {
      while (reading && position < end) {
        const length = end - position;
        const count = await callbackOperation<number>(signal,
          done => sftp.read(handle, content, position - base, length, position, done), retire);
        if (!Number.isSafeInteger(count) || count < 1 || count > length) throw fileFailure();
        position += count;
        if (position < end) assertCurrent();
      }
    };
    for (let offset = 0; offset < approved.size;) {
      const base = digest ? offset : 0;
      const reads: Promise<void>[] = [];
      while (offset < approved.size && reads.length < VERIFIED_READ_WINDOW) {
        const end = Math.min(approved.size, offset + VERIFIED_READ_BYTES);
        reads.push(range(offset, end, base));
        offset = end;
      }
      await Promise.all(reads);
      assertCurrent();
      digest?.update(content.subarray(0, offset - base));
    }
    // Demand EOF at the approved length even if the handle still reports the old size.
    const extra = await callbackOperation<number>(signal,
      done => sftp.read(handle, Buffer.alloc(1), 0, 1, approved.size, done), retire);
    if (extra !== 0) throw fileFailure();
    await checkHandle();
    return digest?.digest() ?? content;
  } finally {
    reading = false;
    if (signal?.aborted) retire();
    else await callbackOperation<void>(signal, done => sftp.close(handle, done), retire);
  }
}

function fileTransferLimit(path: string, managedPiExecutable: true | undefined): number {
  if (managedPiExecutable !== true) return MAXIMUM_FILE_TRANSFER_BYTES;
  if (!/\/\.joko\/runtime\/[a-f0-9]{32}\/bin\/[a-f0-9]{64}\/pi$/u.test(path)) {
    throw new RemoteSshError("INVALID_ARGUMENT", "Managed Pi executable destination is invalid.", false);
  }
  return MAXIMUM_MANAGED_PI_EXECUTABLE_BYTES;
}

async function removeEntry(
  sftp: SFTPWrapper,
  path: string,
  recursive: boolean,
  signal: AbortSignal | undefined,
  invalidate: () => void,
  depth: number,
  counter: { value: number }
): Promise<void> {
  if (depth > MAXIMUM_DIRECTORY_DEPTH || ++counter.value > MAXIMUM_DIRECTORY_ENTRIES) throw fileFailure();
  const info = await callbackOperation<Stats>(signal, (done) => sftp.lstat(path, done), invalidate);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    await callbackOperation<void>(signal, (done) => sftp.unlink(path, done), invalidate);
    return;
  }
  if (!recursive) {
    await callbackOperation<void>(signal, (done) => sftp.rmdir(path, done), invalidate);
    return;
  }
  const entries = await callbackOperation<FileEntryWithStats[]>(
    signal,
    (done) => sftp.readdir(path, done),
    invalidate
  );
  for (const entry of entries) {
    if (entry.filename === "." || entry.filename === "..") continue;
    await removeEntry(
      sftp,
      remotePath.join(path, directoryName(entry.filename)),
      true,
      signal,
      invalidate,
      depth + 1,
      counter
    );
  }
  await callbackOperation<void>(signal, (done) => sftp.rmdir(path, done), invalidate);
}

async function atomicSftpRename(
  sftp: SFTPWrapper,
  source: string,
  destination: string,
  signal: AbortSignal | undefined,
  invalidate: () => void
): Promise<void> {
  try {
    await callbackOperation<void>(
      signal,
      (done) => sftp.ext_openssh_rename(source, destination, done),
      invalidate
    );
    return;
  } catch (extensionError) {
    // SFTP v3 rename is atomic for a new destination. It has no portable,
    // atomic replacement guarantee, so existing destinations remain closed
    // unless the OpenSSH extension succeeded.
    const destinationExists = await callbackOperation<Stats>(
      signal,
      (done) => sftp.lstat(destination, done),
      invalidate
    ).then(() => true, () => false);
    if (destinationExists) throw extensionError;
  }
  await callbackOperation<void>(
    signal,
    (done) => sftp.rename(source, destination, done),
    invalidate
  );
}

function callbackOperation<T>(
  signal: AbortSignal | undefined,
  start: (done: (error?: Error | null, value?: T) => void) => void,
  invalidate: () => void
): Promise<T> {
  if (signal?.aborted === true) return Promise.reject(abortedError());
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => signal?.removeEventListener("abort", onAbort);
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      invalidate();
      reject(abortedError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      start((error, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(fileFailure(error));
        else resolve(value as T);
      });
    } catch {
      if (!settled) {
        settled = true;
        cleanup();
        reject(fileFailure());
      }
    }
  });
}

function processCommand(request: RemoteProcessStartRequest): string {
  const executable = boundedProcessValue(request.executable, "executable");
  const cwd = absoluteRemotePath(request.cwd);
  if (!Array.isArray(request.args) || request.args.length > 4_096) {
    throw new RemoteSshError("INVALID_ARGUMENT", "Remote process arguments are invalid.", false);
  }
  let argumentBytes = 0;
  const args = request.args.map((argument) => {
    const accepted = boundedProcessValue(argument, "argument", true);
    argumentBytes += Buffer.byteLength(accepted, "utf8");
    return quotePosix(accepted);
  });
  if (argumentBytes > MAXIMUM_PROCESS_ARGUMENT_BYTES) {
    throw new RemoteSshError("INVALID_ARGUMENT", "Remote process arguments are invalid.", false);
  }
  const environment: string[] = [];
  if (request.env !== undefined) {
    const entries = Object.entries(request.env);
    if (entries.length > 1_024) throw new RemoteSshError("INVALID_ARGUMENT", "Remote process environment is invalid.", false);
    for (const [name, value] of entries) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) {
        throw new RemoteSshError("INVALID_ARGUMENT", "Remote process environment is invalid.", false);
      }
      environment.push(quotePosix(`${name}=${boundedProcessValue(value, "environment", true)}`));
    }
  }
  const envPrefix = environment.length === 0 ? "" : `env ${environment.join(" ")} `;
  return `cd -- ${quotePosix(cwd)} && exec ${envPrefix}${quotePosix(executable)}${args.length === 0 ? "" : ` ${args.join(" ")}`}`;
}

function statProjection(stats: Stats): RemoteFileStat {
  if (!Number.isSafeInteger(stats.size) || stats.size < 0 || !Number.isFinite(stats.mtime)) throw fileFailure();
  return Object.freeze({
    kind: statKind(stats),
    size: stats.size,
    modifiedAt: Math.trunc(stats.mtime * 1_000),
    mode: stats.mode & 0o7777
  });
}

function statKind(stats: Stats): RemoteFileStat["kind"] {
  if (stats.isFile()) return "file";
  if (stats.isDirectory()) return "directory";
  if (stats.isSymbolicLink()) return "symbolic_link";
  return "other";
}

function ancestorPaths(path: string): string[] {
  if (path === "/") return [];
  const segments = path.split("/").filter(Boolean);
  const paths: string[] = [];
  let current = "";
  for (const segment of segments) {
    current += `/${segment}`;
    paths.push(current);
  }
  return paths;
}

function absoluteRemotePath(value: string): string {
  const accepted = boundedText(value, "remote path", 16_384, true);
  if (!accepted.startsWith("/") || remotePath.normalize(accepted) !== accepted || accepted.includes("\u0000")) {
    throw new RemoteSshError("INVALID_ARGUMENT", "The remote path is invalid.", false);
  }
  return accepted;
}

function directoryName(value: string): string {
  if (
    typeof value !== "string" || value.length === 0 || value.length > 4_096 ||
    value.includes("/") || value.includes("\u0000")
  ) throw fileFailure();
  return value;
}

function boundedProcessValue(value: string, field: string, allowEmpty = false): string {
  return boundedText(value, field, 256 * 1_024, allowEmpty);
}

function boundedText(value: string, field: string, maximumBytes: number, allowEmpty = false): string {
  if (
    typeof value !== "string" || (!allowEmpty && value.length === 0) ||
    value.includes("\u0000") || Buffer.byteLength(value, "utf8") > maximumBytes
  ) throw new RemoteSshError("INVALID_ARGUMENT", `${field} is invalid.`, false);
  return value;
}

function boundedInteger(value: number, field: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RemoteSshError("INVALID_ARGUMENT", `${field} is invalid.`, false);
  }
  return value;
}

function quotePosix(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function resolveSystemAgentEndpoint(requestEndpoint: string | undefined, configuredEndpoint: string | undefined): string | undefined {
  const endpoint = requestEndpoint ?? configuredEndpoint ?? process.env.SSH_AUTH_SOCK ??
    (process.platform === "win32" ? "\\\\.\\pipe\\openssh-ssh-agent" : undefined);
  if (endpoint === undefined) return undefined;
  return boundedText(endpoint, "agent endpoint", 4_096);
}

function connectorFailure(error: Error & ClientErrorExtensions): AgentAuthConnectorFailure {
  return new AgentAuthConnectorFailure(
    error.level === "client-authentication" ? "AUTHENTICATION_FAILED" : "CONNECTION_FAILED"
  );
}

function safeConnectFailure(error: unknown): Error {
  if (isRemoteSshError(error) || error instanceof AgentAuthConnectorFailure) return error;
  return new AgentAuthConnectorFailure("CONNECTION_FAILED");
}

function abortedError(): RemoteSshError {
  return new RemoteSshError("ABORTED", "The SSH operation was aborted.", true);
}

function fileFailure(sftpError?: Error): RemoteSshError {
  const missing = sftpError !== undefined && "code" in sftpError && sftpError.code === 2;
  return new RemoteSshError("FILE_TRANSFER_FAILED", "The SSH file operation failed safely.", true, missing ? { sftpStatus: 2 } : undefined);
}

function safeProcessError(_error: unknown): RemoteSshError {
  return new RemoteSshError("EXECUTION_FAILED", "The remote process failed safely.", true);
}

function closeChannel(channel: ClientChannel | undefined): void {
  if (channel === undefined) return;
  try { channel.close(); } catch {
    try { channel.destroy(); } catch {}
  }
}

function signalName(signal: NodeJS.Signals | number): string {
  if (typeof signal === "string" && /^SIG[A-Z0-9]+$/u.test(signal)) return signal;
  if (typeof signal === "number") {
    for (const [name, number] of Object.entries(osConstants.signals)) {
      if (number === signal) return name;
    }
  }
  throw new RemoteSshError("INVALID_ARGUMENT", "The remote process signal is invalid.", false);
}

function normalizeSignal(signal: string | undefined): NodeJS.Signals | null {
  if (signal === undefined) return null;
  const normalized = signal.startsWith("SIG") ? signal : `SIG${signal}`;
  return Object.prototype.hasOwnProperty.call(osConstants.signals, normalized)
    ? normalized as NodeJS.Signals
    : null;
}
