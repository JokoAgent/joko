import { createHash, createHmac, randomUUID } from "node:crypto";
import { spawn, spawnSync, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmod, copyFile, link, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { mkdtemp } from "./test-paths.js";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { Readable } from "node:stream";

import { describe, expect, it } from "vitest";

import {
  REMOTE_PI_BROKER_PROTOCOL_VERSION,
  REMOTE_PI_BROKER_SOURCE,
  REMOTE_PI_BROKER_SOURCE_SHA256,
  remotePiLaunchHash
} from "./remote-pi-broker-source.js";

const FRAME_STDIN = 1;
const FRAME_STDOUT = 2;
const FRAME_STDERR = 3;
const FRAME_EXIT = 4;
const FRAME_OUTPUT_ACK = 6;
const FRAME_INPUT_ACK = 7;
const FRAME_AUTHORITY = 8;
const FRAME_AUTHORITY_COMMIT = 9;
const FRAME_AUTHORITY_COMMIT_ACK = 10;
const RUNNER_SOURCE = "setInterval(() => undefined, 1000);\n";

interface BrokerFrame {
  readonly type: number;
  readonly content: Buffer;
}

class FrameReader {
  readonly #iterator: AsyncIterator<Buffer | string>;
  #pending = Buffer.alloc(0);
  #receivedBytes = 0;

  constructor(stream: Readable) {
    this.#iterator = stream[Symbol.asyncIterator]() as AsyncIterator<Buffer | string>;
  }

  get receivedBytes(): number { return this.#receivedBytes; }

  async next(): Promise<BrokerFrame> {
    while (this.#pending.byteLength < 5) await this.#read();
    const length = this.#pending.readUInt32BE(1);
    while (this.#pending.byteLength < length + 5) await this.#read();
    const frame = { type: this.#pending.readUInt8(0), content: this.#pending.subarray(5, length + 5) };
    this.#pending = this.#pending.subarray(length + 5);
    return frame;
  }

  async #read(): Promise<void> {
    const next = await this.#iterator.next();
    if (next.done) throw new Error("Broker frame stream ended unexpectedly.");
    const chunk = typeof next.value === "string" ? Buffer.from(next.value) : next.value;
    this.#receivedBytes += chunk.byteLength;
    this.#pending = Buffer.concat([this.#pending, chunk]);
  }
}

function frame(type: number, content = Buffer.alloc(0)): Buffer {
  const value = Buffer.allocUnsafe(5 + content.byteLength);
  value.writeUInt8(type, 0);
  value.writeUInt32BE(content.byteLength, 1);
  content.copy(value, 5);
  return value;
}

function sequencedFrame(type: number, sequence: number, content = Buffer.alloc(0)): Buffer {
  const prefix = Buffer.allocUnsafe(8);
  prefix.writeBigUInt64BE(BigInt(sequence));
  return frame(type, Buffer.concat([prefix, content]));
}

function sequenced(frameValue: BrokerFrame): { readonly sequence: number; readonly content: Buffer } {
  return {
    sequence: Number(frameValue.content.readBigUInt64BE(0)),
    content: frameValue.content.subarray(8)
  };
}

async function nextFrameOfType(reader: FrameReader, type: number): Promise<BrokerFrame> {
  for (;;) {
    const value = await reader.next();
    if (value.type === type) return value;
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function nativeReservationToken(generation: number): string {
  return createHash("sha256").update(`native-auth-reservation-${generation}`).digest("base64url");
}

interface AuthorityEnvelope extends Record<string, unknown> {
  readonly format: 1;
  readonly identity: string;
  readonly epoch: number;
  readonly childProcessLaunchHash: string;
  readonly attestation: string;
}

interface AuthorityState {
  readonly inputAcknowledged: number;
  readonly outputAcknowledged: number;
  readonly outputSequence: number;
  readonly recoveryOutputHighWater?: number;
  readonly authorityCommitRequired: boolean;
  readonly authorityDigest: string;
}

interface BrokerBootstrap extends Record<string, unknown> {
  readonly identity: string;
  readonly launchHash: string;
  readonly authority: Record<string, unknown>;
}

interface BrokerFixture {
  readonly root: string;
  readonly managedRoot: string;
  readonly runtimeRoot: string;
  readonly descriptorPath: string;
  readonly sourcePath: string;
  readonly sourceHash?: string;
  readonly childPath: string;
  readonly runRoot: string;
  readonly productSessionId: string;
  readonly trustedRunnerScriptSha256: string;
  readonly identity: string;
  readonly recoveryIdentity: string;
  readonly compatibilityHash: string;
  readonly nodeExecutable?: string;
  readonly electronExecutable?: string;
}

async function brokerFixture(source = REMOTE_PI_BROKER_SOURCE): Promise<BrokerFixture> {
  const socketParent = process.platform === "darwin" ? await realpath("/tmp") : tmpdir();
  const root = await mkdtemp(join(socketParent, "joko-broker-"));
  const managedRoot = join(root, ".joko", "pi-broker");
  const identity = digest("durable-broker-identity").slice(0, 32);
  const runtimeRoot = join(root, ".joko", "runtime", identity);
  const descriptorPath = join(runtimeRoot, "mcp.json");
  const sourcePath = join(managedRoot, "broker.mjs");
  const childPath = join(root, "child.mjs");
  const runRoot = join(root, ".joko", "subagent-runs");
  const productSessionId = "product-session-test";
  await mkdir(managedRoot, { recursive: true, mode: 0o700 });
  await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
  await mkdir(runRoot, { recursive: true, mode: 0o700 });
  await writeFile(sourcePath, source, { mode: 0o600 });
  await writeFile(childPath, String.raw`
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { createInterface } from "node:readline";
const descriptorPath = process.env.JOKO_PI_MCP_DESCRIPTOR_FILE;
const stableBearer = process.env.JOKO_PI_MCP_TOKEN;
const stableNativeAuthReservationToken = process.env.JOKO_PI_NATIVE_AUTH_RESERVATION_TOKEN;
const generation = Number(process.env.JOKO_PI_GENERATION);
const nativeProofs = new Map();
const nativeReservations = new Map();
const nativeRunnerPids = new Map();
const isolateCiHttpConnections = process.env.JOKO_TEST_HTTP_CONNECTION_ISOLATION === "1";
const ciHttpRequestOptions = isolateCiHttpConnections ? { agent: false } : {};
function guardCiHttpResponse(incoming, rejectValue) {
  if (!isolateCiHttpConnections) return;
  const rejectIncomplete = () => {
    if (!incoming.complete) rejectValue(new Error("CI HTTP fixture response ended before completion."));
  };
  incoming.once("aborted", rejectIncomplete);
  incoming.once("error", rejectValue);
  incoming.once("close", rejectIncomplete);
}
function guardCiHttpRequest(outgoing) {
  if (!isolateCiHttpConnections) return;
  outgoing.setTimeout(10_000, () => {
    outgoing.destroy(new Error("CI HTTP fixture request timed out."));
  });
}
async function call() {
  const descriptor = JSON.parse(await readFile(descriptorPath, "utf8"));
  const body = Buffer.from(JSON.stringify({ generation, operation: "probe" }));
  const endpoint = new URL(descriptor.endpoint);
  const response = await new Promise((resolveValue, rejectValue) => {
    const outgoing = request(endpoint, {
      method: "POST",
      ...ciHttpRequestOptions,
      headers: {
        authorization: "Bearer " + stableBearer,
        "x-joko-pi-generation": String(generation),
        "content-type": "application/json",
        "content-length": String(body.byteLength)
      }
    }, (incoming) => {
      guardCiHttpResponse(incoming, rejectValue);
      let value = "";
      incoming.setEncoding("utf8");
      incoming.on("data", (chunk) => { value += chunk; });
      incoming.on("end", () => resolveValue(value));
    });
    guardCiHttpRequest(outgoing);
    outgoing.once("error", rejectValue);
    outgoing.end(body);
  });
  process.stdout.write("response:" + response + "\n");
}
async function callNative(action, runId, runnerFence, runnerPid) {
  const descriptor = JSON.parse(await readFile(descriptorPath, "utf8"));
  const fence = runId + ":" + runnerFence;
  const reservation = nativeReservations.get(fence);
  if (!reservation) throw new Error("runner reservation is unavailable");
  const exactRunnerPid = action === "acquire" ? Number(runnerPid) : nativeRunnerPids.get(fence);
  const body = Buffer.from(JSON.stringify({
    action,
    generation: reservation.serviceGeneration,
    runnerProductGeneration: generation,
    sessionId: process.env.JOKO_PI_PRODUCT_SESSION_ID,
    targetId: "target-test",
    providerId: "provider-test",
    catalogGeneration: 1,
    runId,
    runnerFence,
    ...(action === "acquire" ? { recovery: { runnerPid: exactRunnerPid } } : {}),
    ...(action === "acquire" || nativeProofs.get(fence) === undefined
      ? {}
      : { recoveryProof: nativeProofs.get(fence) }),
    runnerProof: {
      format: 1,
      reservationId: reservation.reservationId,
      runnerPid: exactRunnerPid,
      nonce: Buffer.alloc(32, 0x6e).toString("base64url"),
      signature: Buffer.alloc(64, 0x73).toString("base64url")
    }
  }));
  const endpoint = new URL(descriptor.nativeAuthLease.endpoint);
  const result = await new Promise((resolveValue, rejectValue) => {
    const outgoing = request(endpoint, {
      method: "POST",
      ...ciHttpRequestOptions,
      headers: {
        authorization: "Bearer " + stableBearer,
        "x-joko-pi-generation": String(reservation.serviceGeneration),
        "content-type": "application/json",
        "content-length": String(body.byteLength)
      }
    }, (incoming) => {
      guardCiHttpResponse(incoming, rejectValue);
      let content = "";
      incoming.setEncoding("utf8");
      incoming.on("data", (chunk) => { content += chunk; });
      incoming.on("end", () => resolveValue({ status: incoming.statusCode, content }));
    });
    guardCiHttpRequest(outgoing);
    outgoing.once("error", rejectValue);
    outgoing.end(body);
  });
  let response;
  try { response = JSON.parse(result.content); } catch {}
  if (action === "acquire" && typeof response?.recoveryProof === "string") {
    nativeProofs.set(fence, response.recoveryProof);
    nativeRunnerPids.set(fence, exactRunnerPid);
  }
  if (action === "release" && result.status >= 200 && result.status < 300 && response?.active === false) {
    nativeProofs.delete(fence);
    nativeRunnerPids.delete(fence);
  }
  process.stdout.write("native:" + action + ":" + result.status + "\n");
}
async function reserveNative(runId, runnerFence) {
  const descriptor = JSON.parse(await readFile(descriptorPath, "utf8"));
  const fence = runId + ":" + runnerFence;
  const body = Buffer.from(JSON.stringify({
    action: "reserve",
    generation,
    runnerProductGeneration: generation,
    sessionId: process.env.JOKO_PI_PRODUCT_SESSION_ID,
    targetId: "target-test",
    providerId: "provider-test",
    catalogGeneration: 1,
    runId,
    runnerFence,
    runnerRegistration: {
      format: 1,
      publicKey: "MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
    }
  }));
  const endpoint = new URL(descriptor.nativeAuthLease.endpoint);
  const result = await new Promise((resolveValue, rejectValue) => {
    const outgoing = request(endpoint, {
      method: "POST",
      ...ciHttpRequestOptions,
      headers: {
        authorization: "Bearer " + stableBearer,
        "x-joko-pi-generation": String(generation),
        "x-joko-pi-native-auth-reservation": stableNativeAuthReservationToken,
        "content-type": "application/json",
        "content-length": String(body.byteLength)
      }
    }, (incoming) => {
      guardCiHttpResponse(incoming, rejectValue);
      let content = "";
      incoming.setEncoding("utf8");
      incoming.on("data", (chunk) => { content += chunk; });
      incoming.on("end", () => resolveValue({ status: incoming.statusCode, content }));
    });
    guardCiHttpRequest(outgoing);
    outgoing.once("error", rejectValue);
    outgoing.end(body);
  });
  let response;
  try { response = JSON.parse(result.content); } catch {}
  if (result.status >= 200 && result.status < 300 && response?.reserved === true) {
    nativeReservations.set(fence, response);
  }
  process.stdout.write("reserve:" + result.status + "\n");
}
async function callForeground(action, runId, runnerFence) {
  const descriptor = JSON.parse(await readFile(descriptorPath, "utf8"));
  const body = Buffer.from(JSON.stringify({
    action,
    generation,
    runnerProductGeneration: generation,
    sessionId: process.env.JOKO_PI_PRODUCT_SESSION_ID,
    targetId: "target-test",
    providerId: "provider-test",
    catalogGeneration: 1,
    runId,
    runnerFence
  }));
  const endpoint = new URL(descriptor.nativeAuthLease.endpoint);
  const status = await new Promise((resolveValue, rejectValue) => {
    const outgoing = request(endpoint, {
      method: "POST",
      ...ciHttpRequestOptions,
      headers: {
        authorization: "Bearer " + stableBearer,
        "x-joko-pi-generation": String(generation),
        "content-type": "application/json",
        "content-length": String(body.byteLength)
      }
    }, (incoming) => {
      guardCiHttpResponse(incoming, rejectValue);
      incoming.resume();
      incoming.on("end", () => resolveValue(incoming.statusCode));
    });
    guardCiHttpRequest(outgoing);
    outgoing.once("error", rejectValue);
    outgoing.end(body);
  });
  process.stdout.write("foreground:" + action + ":" + status + "\n");
}
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (line === "call") void call();
  else if (line === "node") process.stdout.write("node:" + process.env.JOKO_PI_SUBAGENT_NODE_EXECUTABLE + "\n");
  else if (line === "leak") {
    process.stdout.write(stableBearer.slice(0, 17));
    setImmediate(() => process.stdout.write(stableBearer.slice(17) + "\n"));
  }
  else if (line === "prefix") process.stdout.write('{"type":"stale"');
  else if (line === "suffix") process.stdout.write('}\n{"type":"fresh"}\n');
  else if (line === "flood") {
    for (let index = 0; index < 24; index += 1) process.stdout.write("x".repeat(256 * 1024));
  }
  else if (line === "exit") process.exit(0);
  else if (line.startsWith("native|")) {
    const fields = line.split("|");
    void callNative(fields[1], fields[2], fields[3], fields[4]).catch(() => {
      process.stdout.write("native:" + fields[1] + ":error\n");
    });
  } else if (line.startsWith("reserve|")) {
    const fields = line.split("|");
    void reserveNative(fields[1], fields[2]).catch(() => {
      process.stdout.write("reserve:error\n");
    });
  } else if (line.startsWith("foreground|")) {
    const fields = line.split("|");
    void callForeground(fields[1], fields[2], fields[3]).catch(() => {
      process.stdout.write("foreground:" + fields[1] + ":error\n");
    });
  }
});
`, { mode: 0o600 });
  return {
    root,
    managedRoot,
    runtimeRoot,
    descriptorPath,
    sourcePath,
    childPath,
    runRoot,
    productSessionId,
    trustedRunnerScriptSha256: digest(RUNNER_SOURCE),
    identity,
    recoveryIdentity: digest("durable-recovery-identity"),
    compatibilityHash: digest("compatible-static-launch")
  };
}

function bootstrap(
  fixture: BrokerFixture,
  generation: number,
  currentBearer: string,
  relayPort: number,
  recovery?: AuthorityEnvelope,
  outputCursor = 0
): BrokerBootstrap {
  const spawnIdentity = digest(`spawn-${generation}`);
  const currentNativeAuthReservationToken = nativeReservationToken(generation);
  const env = {
    JOKO_PI_MCP_TOKEN: currentBearer,
    JOKO_PI_GENERATION: String(generation),
    JOKO_PI_SPAWN_IDENTITY: spawnIdentity,
    JOKO_PI_MCP_DESCRIPTOR_FILE: fixture.descriptorPath,
    JOKO_PI_PRODUCT_SESSION_ID: fixture.productSessionId,
    JOKO_PI_SUBAGENT_RUN_ROOT: fixture.runRoot,
    JOKO_PI_SUBAGENT_NODE_EXECUTABLE: "<joko-broker-node-executable>",
    JOKO_PI_NATIVE_AUTH_RESERVATION_TOKEN: "<joko-broker-native-auth-reservation>",
    ...(process.env.GITHUB_ACTIONS === "true"
      ? { JOKO_TEST_HTTP_CONNECTION_ISOLATION: "1" }
      : {})
  };
  const shape = {
    command: fixture.electronExecutable === undefined ? fixture.nodeExecutable ?? process.execPath : "node",
    args: [fixture.childPath],
    cwd: fixture.root,
    env
  };
  const candidateProcessLaunchHash = remotePiLaunchHash({
    ...shape,
    env: {
      ...env,
      JOKO_PI_MCP_TOKEN: "<joko-broker-managed-bearer>",
      JOKO_PI_GENERATION: "<joko-broker-runtime-generation>",
      JOKO_PI_SPAWN_IDENTITY: "<joko-broker-spawn-identity>",
      JOKO_PI_SUBAGENT_NODE_EXECUTABLE: "<joko-broker-node-executable>",
      JOKO_PI_NATIVE_AUTH_RESERVATION_TOKEN: "<joko-broker-native-auth-reservation>"
    }
  });
  return {
    action: "ensure",
    version: REMOTE_PI_BROKER_PROTOCOL_VERSION,
    identity: fixture.identity,
    launchHash: remotePiLaunchHash(shape),
    executable: shape.command,
    args: shape.args,
    cwd: shape.cwd,
    env,
    runtimeRoot: fixture.runtimeRoot,
    currentNativeAuthReservationToken,
    outputCursor,
    authority: {
      format: 1,
      targetId: "target-test",
      routeIdentity: "host-test",
      recoveryIdentity: fixture.recoveryIdentity,
      spawnIdentity,
      runtimeGeneration: generation,
      compatibilityHash: fixture.compatibilityHash,
      trustedRunnerScriptSha256: fixture.trustedRunnerScriptSha256,
      candidateProcessLaunchHash,
      ...(recovery === undefined ? {} : { recovery })
    },
    relay: {
      port: relayPort,
      descriptorPath: fixture.descriptorPath,
      descriptor: {
        endpoint: `http://127.0.0.1:${relayPort}/internal/mcp`,
        generation,
        sessionId: "session-test",
        targetId: "target-test",
        tools: [],
        nativeAuthLease: {
          endpoint: `http://127.0.0.1:${relayPort}/internal/pi-native-auth`,
          catalogGeneration: 1,
          providerIds: ["provider-test"],
          authenticatedProviderIds: ["provider-test"]
        }
      }
    }
  };
}

function nonManagedBootstrap(
  fixture: BrokerFixture,
  generation: number,
  currentBearer: string,
  relayPort: number
): BrokerBootstrap {
  const value = bootstrap(fixture, generation, currentBearer, relayPort);
  const env = { ...(value["env"] as Record<string, string>) };
  delete env.JOKO_PI_SUBAGENT_RUN_ROOT;
  delete env.JOKO_PI_PRODUCT_SESSION_ID;
  delete env.JOKO_PI_SUBAGENT_NODE_EXECUTABLE;
  delete env.JOKO_PI_NATIVE_AUTH_RESERVATION_TOKEN;
  const shape = {
    command: String(value["executable"]),
    args: [fixture.childPath],
    cwd: fixture.root,
    env
  };
  const normalizedEnvironment = {
    ...env,
    JOKO_PI_MCP_TOKEN: "<joko-broker-managed-bearer>",
    JOKO_PI_GENERATION: "<joko-broker-runtime-generation>",
    JOKO_PI_SPAWN_IDENTITY: "<joko-broker-spawn-identity>"
  };
  const authority = value.authority as Record<string, unknown>;
  return {
    ...value,
    launchHash: remotePiLaunchHash(shape),
    env,
    currentNativeAuthReservationToken: undefined,
    authority: {
      ...authority,
      trustedRunnerScriptSha256: "0".repeat(64),
      candidateProcessLaunchHash: remotePiLaunchHash({ ...shape, env: normalizedEnvironment })
    }
  };
}

async function startBridge(
  fixture: BrokerFixture,
  value: BrokerBootstrap,
  commitAuthority = true,
  observeStartup = false
): Promise<{
  readonly process: ChildProcessWithoutNullStreams;
  readonly reader: FrameReader;
  readonly authority: AuthorityEnvelope;
  readonly state: AuthorityState;
}> {
  const startedAt = performance.now();
  const child = spawn(fixture.electronExecutable ?? fixture.nodeExecutable ?? process.execPath, [
    fixture.sourcePath,
    "bridge",
    fixture.managedRoot,
    fixture.identity,
    value.launchHash,
    randomUUID()
  ], {
    env: {
      ...process.env,
      ...(fixture.electronExecutable === undefined ? {} : { ELECTRON_RUN_AS_NODE: "1" }),
      JOKO_REMOTE_BROKER_SOURCE_HASH: fixture.sourceHash ?? REMOTE_PI_BROKER_SOURCE_SHA256
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let diagnostics = "";
  let stderrBytes = 0;
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.byteLength;
    if (diagnostics.length < 16_384) diagnostics += chunk.toString("utf8");
  });
  child.stdin.write(`${JSON.stringify(value)}\n`);
  const reader = new FrameReader(child.stdout);
  const startupProgress = observeStartup && process.platform === "win32"
    ? observeBridgeStartupProgress(fixture, startedAt) : undefined;
  const control = await nextFrameOfType(reader, FRAME_AUTHORITY).catch(async (error: unknown) => {
    startupProgress?.stop();
    await reportBridgeStartupBoundary(fixture, child, reader, "authority-frame", startedAt, stderrBytes, startupProgress?.snapshot());
    throw new Error(`${error instanceof Error ? error.message : "Broker startup failed."}${diagnostics === "" ? "" : `\n${diagnostics}`}`);
  }).finally(() => startupProgress?.stop());
  const declaredEnvironment = value["env"] as Record<string, string> | undefined;
  const currentBearer = declaredEnvironment?.["JOKO_PI_MCP_TOKEN"];
  if (currentBearer !== undefined) expect(control.content.toString("utf8")).not.toContain(currentBearer);
  const currentNativeAuthReservationToken = value["currentNativeAuthReservationToken"];
  if (typeof currentNativeAuthReservationToken === "string") {
    expect(control.content.toString("utf8")).not.toContain(currentNativeAuthReservationToken);
  }
  const parsed = JSON.parse(control.content.toString("utf8")) as {
    readonly ok: boolean;
    readonly authority: AuthorityEnvelope;
    readonly state: AuthorityState;
  };
  expect(parsed.ok).toBe(true);
  expect(parsed.state.authorityDigest).toBe(digest(JSON.stringify(parsed.authority)));
  if (parsed.state.authorityCommitRequired && commitAuthority) {
    child.stdin.write(frame(FRAME_AUTHORITY_COMMIT, Buffer.from(JSON.stringify({
      format: 1,
      identity: parsed.authority.identity,
      epoch: parsed.authority.epoch,
      authorityDigest: parsed.state.authorityDigest,
      attestation: parsed.authority.attestation
    }))));
    const committedFrame = await nextFrameOfType(reader, FRAME_AUTHORITY_COMMIT_ACK).catch(async (error: unknown) => {
      await reportBridgeStartupBoundary(fixture, child, reader, "commit-ack", startedAt, stderrBytes, startupProgress?.snapshot());
      throw new Error(`${error instanceof Error ? error.message : "Broker commit failed."}${diagnostics === "" ? "" : `\n${diagnostics}`}`);
    });
    const committed = JSON.parse(committedFrame.content.toString("utf8")) as {
      readonly ok: boolean;
      readonly epoch: number;
      readonly authorityDigest: string;
    };
    expect(committed).toEqual({
      ok: true,
      epoch: parsed.authority.epoch,
      authorityDigest: parsed.state.authorityDigest
    });
  }
  return { process: child, reader, authority: parsed.authority, state: parsed.state };
}

interface BridgeStartupProgress {
  readonly samples: number;
  readonly observationErrors: number;
  readonly sessionRootSeen: boolean;
  readonly bootstrapSeenAtMs: number | null;
  readonly ownerFingerprintSeenAtMs: number | null;
  readonly childFingerprintSeenAtMs: number | null;
  readonly ownerMetadataSeenAtMs: number | null;
}

function observeBridgeStartupProgress(fixture: BrokerFixture, startedAt: number): {
  readonly snapshot: () => BridgeStartupProgress;
  readonly stop: () => void;
} {
  const sessionRoot = join(fixture.managedRoot, "sessions", fixture.identity);
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const progress = {
    samples: 0,
    observationErrors: 0,
    sessionRootSeen: false,
    bootstrapSeenAtMs: null as number | null,
    ownerFingerprintSeenAtMs: null as number | null,
    childFingerprintSeenAtMs: null as number | null,
    ownerMetadataSeenAtMs: null as number | null
  };
  const observe = async (): Promise<void> => {
    try {
      const [directory, bootstrap, metadata] = await Promise.all([
        lstat(sessionRoot).catch(() => undefined),
        (async () => {
          const file = join(sessionRoot, "bootstrap.json");
          const info = await lstat(file).catch(() => undefined);
          if (info === undefined) return undefined;
          if (!info.isFile() || info.isSymbolicLink() || info.size > 16 * 1024) throw new Error("Invalid fixture marker.");
          const handle = await open(file, "r");
          try {
            const current = await handle.stat();
            if (!current.isFile() || current.size > 16 * 1024) throw new Error("Invalid fixture marker.");
            const buffer = Buffer.alloc(16 * 1024 + 1);
            const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0);
            if (bytesRead > 16 * 1024) throw new Error("Invalid fixture marker.");
            return JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")) as { readonly owner?: unknown; readonly child?: unknown };
          } finally {
            await handle.close();
          }
        })(),
        lstat(join(sessionRoot, "owner.json")).catch(() => undefined)
      ]);
      if (!active) return;
      progress.samples += 1;
      const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
      if (directory?.isDirectory() && !directory.isSymbolicLink()) progress.sessionRootSeen = true;
      if (bootstrap !== undefined) {
        progress.bootstrapSeenAtMs ??= elapsedMs;
        if (bootstrap.owner !== undefined) progress.ownerFingerprintSeenAtMs ??= elapsedMs;
        if (bootstrap.child !== undefined) progress.childFingerprintSeenAtMs ??= elapsedMs;
      }
      if (metadata?.isFile() && !metadata.isSymbolicLink()) progress.ownerMetadataSeenAtMs ??= elapsedMs;
    } catch {
      if (active) progress.observationErrors += 1;
    } finally {
      // Observe owned fixture metadata only; never keep startup alive or change its deadline.
      if (active && performance.now() - startedAt < 15_000) {
        timer = setTimeout(() => { void observe(); }, 50);
        timer.unref?.();
      }
    }
  };
  void observe();
  return {
    snapshot: () => ({ ...progress }),
    stop: () => {
      active = false;
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

async function reportBridgeStartupBoundary(
  fixture: BrokerFixture,
  child: ChildProcess,
  reader: FrameReader,
  phase: "authority-frame" | "commit-ack",
  startedAt: number,
  stderrBytes: number,
  progress?: BridgeStartupProgress
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const sessionRoot = join(fixture.managedRoot, "sessions", fixture.identity);
    const markers = [
      ["startLockOwner", join(fixture.managedRoot, "start.lock", "owner.json")],
      ["daemonLockOwner", join(fixture.managedRoot, "daemon.lock", "owner.json")],
      ["daemonMetadata", join(fixture.managedRoot, "broker.json")],
      ["sessionBootstrap", join(sessionRoot, "bootstrap.json")],
      ["sessionOwner", join(sessionRoot, "owner.json")],
      ["sessionReaped", join(sessionRoot, "reaped.json")],
      ["sessionTombstone", join(fixture.managedRoot, "sessions", `${fixture.identity}.tombstone.json`)]
    ] as const;
    const observations = await Promise.race([
      Promise.all(markers.map(async ([name, path]) => {
        const present = await lstat(path).then(info => info.isFile() && !info.isSymbolicLink(),
          (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null);
        return [name, present] as const;
      })),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Fixture observation deadline.")), 250);
      })
    ]);
    const signal = child.signalCode === null ? null
      : ["SIGTERM", "SIGKILL", "SIGABRT", "SIGSEGV", "SIGINT"].includes(child.signalCode) ? child.signalCode : "other";
    console.error("[remote-pi-broker-startup-boundary]", JSON.stringify({
      phase, elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
      exitCode: child.exitCode, signal, stdoutBytes: reader.receivedBytes, stderrBytes,
      markers: Object.fromEntries(observations), progress
    }));
  } catch {
    try {
      console.error("[remote-pi-broker-startup-boundary]", JSON.stringify({ phase, receiptUnavailable: true }));
    } catch { /* Observations must not replace the original protocol failure. */ }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function startRejectedBridge(
  fixture: BrokerFixture,
  value: BrokerBootstrap
): Promise<{ readonly authorityVerified: boolean; readonly reason: string }> {
  const child = spawn(process.execPath, [
    fixture.sourcePath,
    "bridge",
    fixture.managedRoot,
    fixture.identity,
    value.launchHash,
    randomUUID()
  ], {
    env: { ...process.env, JOKO_REMOTE_BROKER_SOURCE_HASH: fixture.sourceHash ?? REMOTE_PI_BROKER_SOURCE_SHA256 },
    stdio: ["pipe", "pipe", "pipe"]
  });
  child.stdin.end(`${JSON.stringify(value)}\n`);
  const control = await nextFrameOfType(new FrameReader(child.stdout), FRAME_AUTHORITY);
  const parsed = JSON.parse(control.content.toString("utf8")) as {
    readonly ok: boolean;
    readonly authorityVerified: boolean;
    readonly reason: string;
  };
  expect(parsed.ok).toBe(false);
  child.stderr.resume();
  expect(await processExit(child)).toBe(76);
  return parsed;
}

async function processExit(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
  return new Promise((resolveExit) => child.once("exit", (code) => resolveExit(code)));
}

async function processExitWithin(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
  return new Promise((resolveExit, rejectExit) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectExit(new Error("Broker process did not exit after a fatal bootstrap rejection."));
    }, timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolveExit(code);
    });
  });
}

async function exactKill(pid: number, mode: "daemon" | "owner", sourcePath: string): Promise<void> {
  if (process.platform === "win32") {
    process.kill(pid, "SIGKILL");
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
    return;
  }
  if (process.platform === "darwin") {
    const observation = spawnSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 4_000 });
    expect(observation.status).toBe(0);
    expect(observation.stdout).toContain(` ${sourcePath} ${mode} `);
    process.kill(pid, "SIGKILL");
    await waitUntil(() => {
      try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    });
    return;
  }
  const fields = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0");
  expect(fields).toContain(sourcePath);
  expect(fields).toContain(mode);
  process.kill(pid, "SIGKILL");
  await waitUntil(async () => {
    try { await readFile(`/proc/${pid}/stat`); return false; } catch { return true; }
  });
}

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  throw new Error("Timed out waiting for broker fault recovery.");
}

async function upstream(): Promise<{
  readonly server: Server;
  readonly port: number;
  readonly request: Promise<{ readonly authorization: string; readonly generation: string; readonly body: Record<string, unknown> }>;
}> {
  let resolveRequest!: (value: { readonly authorization: string; readonly generation: string; readonly body: Record<string, unknown> }) => void;
  const captured = new Promise<{ readonly authorization: string; readonly generation: string; readonly body: Record<string, unknown> }>((resolveValue) => {
    resolveRequest = resolveValue;
  });
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      resolveRequest({
        authorization: String(request.headers.authorization ?? ""),
        generation: String(request.headers["x-joko-pi-generation"] ?? ""),
        body: JSON.parse(body) as Record<string, unknown>
      });
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Test upstream did not bind TCP.");
  return { server, port: address.port, request: captured };
}

interface NativeCapture {
  readonly authorization: string;
  readonly generation: string;
  readonly nativeAuthReservation: string;
  readonly body: Record<string, unknown>;
}

async function nativeUpstream(plans: readonly ({
  readonly status: number;
  readonly body?: Record<string, unknown>;
  readonly drop?: boolean;
})[]): Promise<{
  readonly server: Server;
  readonly port: number;
  readonly captures: NativeCapture[];
}> {
  const captures: NativeCapture[] = [];
  const queue = [...plans];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      captures.push({
        authorization: String(request.headers.authorization ?? ""),
        generation: String(request.headers["x-joko-pi-generation"] ?? ""),
        nativeAuthReservation: String(request.headers["x-joko-pi-native-auth-reservation"] ?? ""),
        body: JSON.parse(body) as Record<string, unknown>
      });
      const plan = queue.shift() ?? { status: 500, body: { active: false } };
      if (plan.drop === true) {
        return process.env.GITHUB_ACTIONS === "true"
          ? request.socket.resetAndDestroy()
          : request.socket.destroy();
      }
      const content = Buffer.from(JSON.stringify(plan.body ?? { active: false }));
      response.statusCode = plan.status;
      response.setHeader("content-type", "application/json");
      response.setHeader("content-length", String(content.byteLength));
      response.setHeader("connection", "close");
      response.end(content);
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Test native upstream did not bind TCP.");
  return { server, port: address.port, captures };
}

async function capturedNative(
  target: { readonly captures: readonly NativeCapture[] },
  index: number
): Promise<NativeCapture> {
  await waitUntil(() => target.captures.length > index);
  return target.captures[index]!;
}

async function remoteRunnerFixture(
  fixture: BrokerFixture,
  productGeneration: number,
  nativeAuthRequired = true
): Promise<{
  readonly process: ChildProcessWithoutNullStreams;
  readonly runId: string;
  readonly runnerFence: string;
  readonly launchToken: string;
  readonly runDirectory: string;
}> {
  const runId = randomUUID();
  const runnerFence = randomUUID();
  const launchToken = randomUUID();
  const nativeAuthReservationId = randomUUID();
  const runnerPublicKey = "MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const runnerPublicKeyDigest = digest(runnerPublicKey);
  const taskId = "remote-runner-task";
  const childId = "remote-child-id";
  const sessionRoot = join(fixture.runRoot, digest(fixture.productSessionId).slice(0, 40));
  const runDirectory = join(sessionRoot, runId);
  const runnerScript = join(runDirectory, "joko-managed-subagent-runner.cjs");
  const configPath = join(runDirectory, "config.json");
  const nativeSessionId = randomUUID();
  const nativeSessionDirectory = join(runDirectory, "sessions");
  const nativeSessionPath = join(nativeSessionDirectory, `${nativeSessionId}.jsonl`);
  const runtimeControlPath = join(runDirectory, "runtime", "control.json");
  await mkdir(runDirectory, { recursive: true, mode: 0o700 });
  await mkdir(nativeSessionDirectory, { mode: 0o700 });
  await mkdir(join(runDirectory, "runtime"), { mode: 0o700 });
  await chmod(sessionRoot, 0o700);
  await chmod(runDirectory, 0o700);
  await writeFile(runnerScript, RUNNER_SOURCE, { mode: 0o600 });
  await writeFile(configPath, `${JSON.stringify({
    format: 1,
    runId,
    launchToken,
    runDir: runDirectory,
    runnerScript,
    runnerScriptSha256: fixture.trustedRunnerScriptSha256,
    runnerInstanceId: runnerFence,
    runtimeControlPath,
    ...(nativeAuthRequired ? {
      nativeAuthReservationId,
      nativeAuthServiceGeneration: productGeneration,
      runnerPublicKey,
      runnerPublicKeyDigest
    } : {}),
    productSessionId: fixture.productSessionId,
    productGeneration,
    taskId,
    childId,
    nativeSessionId,
    nativeAuthRequired,
    route: { provider: "provider-test" }
  })}\n`, { mode: 0o600 });
  const nodeExecutable = await realpath(process.execPath);
  const child = spawn(nodeExecutable, [runnerScript, configPath], { stdio: ["pipe", "pipe", "pipe"] });
  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    child.once("spawn", resolveSpawn);
    child.once("error", rejectSpawn);
  });
  const runnerPid = child.pid;
  if (runnerPid === undefined) throw new Error("Test runner did not expose a PID.");
  const common = {
    format: 1,
    runId,
    launchToken,
    productSessionId: fixture.productSessionId,
    taskId,
    childId,
    runnerScript,
    runnerScriptSha256: fixture.trustedRunnerScriptSha256,
    ...(nativeAuthRequired ? { nativeAuthReservationId, runnerPublicKeyDigest } : {}),
    state: "running",
    heartbeatAt: Date.now(),
    pendingApproval: {
      id: "approval-test",
      childId,
      method: "confirm",
      requestedAt: Date.now()
    },
    nativeSessionId,
    nativeSessionPath,
    runnerPid,
    runnerInstanceId: runnerFence
  };
  await Promise.all([
    writeFile(join(runDirectory, "status.json"), `${JSON.stringify(common)}\n`, { mode: 0o600 }),
    writeFile(join(runDirectory, "owner.json"), `${JSON.stringify(common)}\n`, { mode: 0o600 }),
    writeFile(join(runDirectory, "runner.claim.json"), `${JSON.stringify({
      format: 1,
      runId,
      launchToken,
      runnerPid,
      runnerInstanceId: runnerFence,
      runnerScriptSha256: fixture.trustedRunnerScriptSha256,
      ...(nativeAuthRequired ? { nativeAuthReservationId, runnerPublicKeyDigest } : {})
    })}\n`, { mode: 0o600 })
  ]);
  await Promise.all([
    writeFile(join(runDirectory, "transcript.jsonl"), '{"type":"runner-ready"}\n', { mode: 0o600 }),
    writeFile(nativeSessionPath, '{"type":"session"}\n', { mode: 0o600 }),
    writeFile(runtimeControlPath, JSON.stringify({ generation: productGeneration, policyGeneration: 0,
      permissionMode: "bypassPermissions", planMode: false, fastMode: false, runtimePolicy: "standard",
      approvedRoots: [], writtenAt: new Date().toISOString() }), { mode: 0o600 })
  ]);
  await waitUntil(async () => {
    try {
      const fields = (await readFile(`/proc/${runnerPid}/cmdline`))
        .toString("utf8")
        .split("\0")
        .filter((entry) => entry !== "");
      return fields.length === 3
        && fields[0] === nodeExecutable
        && fields[1] === runnerScript
        && fields[2] === configPath;
    } catch {
      return false;
    }
  });
  return { process: child, runId, runnerFence, launchToken, runDirectory };
}

async function closeServer(server: Server): Promise<void> {
  const closed = new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  server.closeAllConnections();
  await closed;
}

async function brokerMetadata(fixture: BrokerFixture): Promise<{
  readonly sourceHash: string;
  readonly owner: { readonly pid: number };
  readonly child: { readonly pid: number };
  readonly janitor: { readonly pid: number };
}> {
  return JSON.parse(await readFile(
    join(fixture.managedRoot, "sessions", fixture.identity, "owner.json"),
    "utf8"
  )) as {
    readonly sourceHash: string;
    readonly owner: { readonly pid: number };
    readonly child: { readonly pid: number };
    readonly janitor: { readonly pid: number };
  };
}

async function managerMetadata(fixture: BrokerFixture): Promise<{ readonly pid: number; readonly sourceHash: string }> {
  return JSON.parse(await readFile(join(fixture.managedRoot, "broker.json"), "utf8")) as {
    readonly pid: number;
    readonly sourceHash: string;
  };
}

async function managerPid(fixture: BrokerFixture): Promise<number> {
  return (await managerMetadata(fixture)).pid;
}

async function processHasArgument(argument: string): Promise<boolean> {
  for (const entry of await readdir("/proc")) {
    if (!/^[0-9]+$/u.test(entry)) continue;
    try {
      const fields = (await readFile(`/proc/${entry}/cmdline`, "utf8")).split("\0");
      if (fields.includes(argument)) return true;
    } catch {
      // The process may exit while /proc is enumerated.
    }
  }
  return false;
}

async function authorityKill(fixture: BrokerFixture, authority: AuthorityEnvelope): Promise<void> {
  const child = spawn(fixture.electronExecutable ?? process.execPath, [fixture.sourcePath, "kill", fixture.managedRoot], {
    env: {
      ...process.env,
      ...(fixture.electronExecutable === undefined ? {} : { ELECTRON_RUN_AS_NODE: "1" }),
      JOKO_REMOTE_BROKER_SOURCE_HASH: fixture.sourceHash ?? REMOTE_PI_BROKER_SOURCE_SHA256
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  child.stdin.end(`${JSON.stringify({
    action: "kill",
    version: REMOTE_PI_BROKER_PROTOCOL_VERSION,
    identity: fixture.identity,
    signal: "SIGTERM",
    authority
  })}\n`);
  child.stdout.resume();
  child.stderr.resume();
  expect(await processExit(child)).toBe(0);
}

async function managedStoreRequest(
  fixture: BrokerFixture,
  authority: AuthorityEnvelope,
  operation: Readonly<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  const child = spawn(process.execPath, [fixture.sourcePath, "store", fixture.managedRoot], {
    env: { ...process.env, JOKO_REMOTE_BROKER_SOURCE_HASH: REMOTE_PI_BROKER_SOURCE_SHA256 },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { output += chunk; });
  child.stderr.resume();
  const closed = once(child, "close");
  child.stdin.end(`${JSON.stringify({
    action: "managed-store",
    version: REMOTE_PI_BROKER_PROTOCOL_VERSION,
    format: 1,
    identity: fixture.identity,
    authority,
    ...operation
  })}\n`);
  expect((await closed)[0]).toBe(0);
  return JSON.parse(output) as Record<string, unknown>;
}

async function managedStoreRejected(
  fixture: BrokerFixture,
  authority: AuthorityEnvelope,
  operation: Readonly<Record<string, unknown>>
): Promise<void> {
  const child = spawn(process.execPath, [fixture.sourcePath, "store", fixture.managedRoot], {
    env: { ...process.env, JOKO_REMOTE_BROKER_SOURCE_HASH: REMOTE_PI_BROKER_SOURCE_SHA256 },
    stdio: ["pipe", "pipe", "pipe"]
  });
  child.stdin.end(`${JSON.stringify({
    action: "managed-store",
    version: REMOTE_PI_BROKER_PROTOCOL_VERSION,
    format: 1,
    identity: fixture.identity,
    authority,
    ...operation
  })}\n`);
  child.stdout.resume();
  child.stderr.resume();
  expect(await processExit(child)).not.toBe(0);
}

describe("remote Pi broker source", () => {
  it("is versioned, hash-addressed, and valid standalone ESM", () => {
    expect(REMOTE_PI_BROKER_PROTOCOL_VERSION).toBe(1);
    expect(createHash("sha256").update(REMOTE_PI_BROKER_SOURCE).digest("hex"))
      .toBe(REMOTE_PI_BROKER_SOURCE_SHA256);
    const syntax = spawnSync(process.execPath, ["--check", "--input-type=module"], {
      input: REMOTE_PI_BROKER_SOURCE,
      encoding: "utf8"
    });
    expect(syntax.status, syntax.stderr).toBe(0);
  });

  it("exits a fatal bootstrap rejection while controller stdin remains open", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-broker-fatal-bootstrap-"));
    const sourcePath = join(root, "broker.mjs");
    await writeFile(sourcePath, REMOTE_PI_BROKER_SOURCE, { mode: 0o600 });
    const child = spawn(process.execPath, [
      sourcePath,
      "bridge",
      root,
      "0".repeat(32),
      "0".repeat(64),
      randomUUID()
    ], {
      env: { ...process.env, JOKO_REMOTE_BROKER_SOURCE_HASH: "invalid" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    child.stdout.resume();
    child.stderr.resume();
    try {
      expect(await processExitWithin(child, 2_000)).toBe(1);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      child.stdin.destroy();
      await rm(root, { recursive: true, force: true });
    }
  }, 5_000);

  it("hashes the complete launch shape canonically without exposing it", () => {
    const base = {
      command: "node",
      args: ["/managed/entry.mjs", "--mode", "rpc"],
      cwd: "/workspace",
      env: { Z_VALUE: "last", A_SECRET: "opaque-runtime-value" }
    } as const;
    const expected = remotePiLaunchHash(base);
    expect(remotePiLaunchHash({ ...base, env: { A_SECRET: "opaque-runtime-value", Z_VALUE: "last" } })).toBe(expected);
    expect(remotePiLaunchHash({ ...base, command: "nodejs" })).not.toBe(expected);
    expect(remotePiLaunchHash({ ...base, args: [...base.args, "extra"] })).not.toBe(expected);
    expect(remotePiLaunchHash({ ...base, cwd: "/other" })).not.toBe(expected);
    expect(remotePiLaunchHash({ ...base, env: { ...base.env, A_SECRET: "rotated" } })).not.toBe(expected);
    expect(expected).toMatch(/^[a-f0-9]{64}$/u);
    expect(expected).not.toContain("opaque-runtime-value");
  });

  it.each(process.platform === "linux" ? ["127.0.0.1", "::1"] : ["127.0.0.1"])("relays bounded home model requests through %s with current authority", async (host) => {
    const root = await mkdtemp(join(tmpdir(), "joko-home-relay-")), source = join(root, "relay.mjs");
    const harness = REMOTE_PI_BROKER_SOURCE.replace("main().catch(() => process.exit(1));", String.raw`
const path = "/internal/partner-home-inference/session/provider/responses";
const body = Buffer.from(JSON.stringify({model:"configured",input:"x".repeat(2*1024*1024)}));
const header = (generation, endpoint=path) => "POST "+endpoint+" HTTP/1.1\r\ncontent-type: application/json\r\nauthorization: Bearer runtime-capability\r\nx-joko-pi-generation: "+generation+"\r\ncontent-length: "+body.length;
const session = {stableBearer:"runtime-capability", childGeneration:2};
const authority = {generation:9,bearer:"current-authority"};
const output = await rewrittenRelayRequest(parseRelayRequest(header(2)),body,session,authority);
const request = output.request.toString("utf8"), boundary = request.indexOf("\r\n\r\n");
let stale=false, route=false, reservation=false;
try { await rewrittenRelayRequest(parseRelayRequest(header(1)),body,session,authority); } catch { stale=true; }
try { parseRelayRequest(header(2,"/internal/partner-home-inference/session/provider/admin")); } catch { route=true; }
try { await rewrittenRelayRequest(parseRelayRequest(header(2)+"\r\nx-joko-pi-native-auth-reservation: "+Buffer.alloc(32).toString("base64url")),body,session,authority); } catch { reservation=true; }
let forwarded;
const target = createServer({allowHalfOpen:true}, socket => {
  const chunks=[]; socket.on("data",chunk=>chunks.push(Buffer.from(chunk)));
  socket.on("end",()=>{forwarded=Buffer.concat(chunks).toString("utf8");socket.end("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: 11\r\nconnection: close\r\n\r\ndata: done\n");});
});
const host = process.argv[2];
await new Promise((resolve,reject)=>target.listen(0,host,resolve).once("error",reject));
const live = {...session,authorityEpoch:1,authority:{runtimeGeneration:9},currentBearer:authority.bearer,rotating:false,terminal:false};
const connections=new Set(), relay=createServer(socket=>relayConnection(live,socket,connections));
await new Promise(resolve=>relay.listen(0,"127.0.0.1",resolve));
live.relayPort=relay.address().port;
const targetPort=target.address().port, hostForUrl=host==="::1"?"[::1]":host;
const forwardedBase="http://"+hostForUrl+":"+targetPort;
live.relayTarget=await prepareRelay(live,{port:targetPort,descriptorPath:join(dirname(process.argv[1]),"descriptor.json"),descriptor:{
  endpoint:forwardedBase+"/internal/mcp",nativeAuthLease:{endpoint:forwardedBase+"/internal/pi-native-auth"}
}});
const http=await import("node:http");
const streamed=await new Promise((resolve,reject)=>{
  const outgoing=http.request({host:"127.0.0.1",port:relay.address().port,path,method:"POST",headers:{"content-type":"application/json",authorization:"Bearer runtime-capability","x-joko-pi-generation":"2","content-length":body.length}},incoming=>{
    const chunks=[];incoming.on("data",chunk=>chunks.push(Buffer.from(chunk)));incoming.on("end",()=>resolve(Buffer.concat(chunks).toString("utf8")));incoming.on("error",reject);
  });outgoing.on("error",reject);outgoing.end(body);
});
await new Promise(resolve=>relay.close(resolve)); await new Promise(resolve=>target.close(resolve));
process.stdout.write(JSON.stringify({stale,route,reservation,headers:request.slice(0,boundary),bodyBytes:output.request.length-boundary-4,expectedBytes:body.length,streamed,forwardedHeaders:forwarded.slice(0,forwarded.indexOf("\r\n\r\n"))}));
`);
    await writeFile(source, harness);
    try {
      const result = spawnSync(process.execPath, [source, host], { encoding: "utf8", timeout: 10_000, windowsHide: true, maxBuffer: 16 * 1024 });
      expect(result.error).toBeUndefined(); expect(result.status, result.stderr).toBe(0);
      const value = JSON.parse(result.stdout); expect(value).toMatchObject({ stale: true, route: true, reservation: true });
      expect(value.headers).toContain("authorization: Bearer current-authority"); expect(value.headers).toContain("x-joko-pi-generation: 9");
      expect(value.headers).not.toContain("runtime-capability"); expect(value.bodyBytes).toBe(value.expectedBytes);
      expect(value.streamed).toBe("data: done\n"); expect(value.forwardedHeaders).toContain("authorization: Bearer current-authority");
      expect(value.forwardedHeaders).toContain("x-joko-pi-generation: 9"); expect(value.forwardedHeaders).not.toContain("runtime-capability");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("restores the original Pi relay descriptor if its owner metadata cannot be published", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-relay-publication-")), source = join(root, "publication.mjs");
    const harness = REMOTE_PI_BROKER_SOURCE.replace("main().catch(() => process.exit(1));", String.raw`
const working = await realpath(dirname(process.argv[1]));
const descriptorPath = join(working, "relay.json");
const metadataPath = join(working, "metadata.json");
const session = { childGeneration: 1, relayPort: 9000 };
const relay = (port, name) => ({ port, descriptorPath, descriptor: { endpoint: "http://127.0.0.1:" + port + "/internal/mcp", name } });
session.relayTarget = await prepareRelay(session, relay(9001, "original"));
const original = await privateRegularFile(descriptorPath, 4096);
await mkdir(metadataPath, { mode: 0o700 });
let rejected = false;
try {
  await configureRelay(session, relay(9002, "replacement"), async target => {
    await atomicJson(metadataPath, { port: target.port });
    session.relayTarget = target;
  });
} catch { rejected = true; }
const restored = (await privateRegularFile(descriptorPath, 4096)).equals(original);
const originalTarget = session.relayTarget?.port;
await configureRelay(session, relay(9002, "replacement"), async target => {
  await atomicJson(join(working, "new-metadata.json"), { port: target.port });
  session.relayTarget = target;
});
const remainingFiles = await readdir(working);
process.stdout.write(JSON.stringify({ rejected, restored, originalTarget, currentTarget: session.relayTarget?.port,
  leakedTemporary: remainingFiles.some(name => name.endsWith(".tmp")) }));
`);
    try {
      await writeFile(source, harness, { mode: 0o600 });
      const result = spawnSync(process.execPath, [source], { encoding: "utf8", timeout: 10_000, windowsHide: true });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ rejected: true, restored: true, originalTarget: 9001, currentTarget: 9002, leakedTemporary: false });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.runIf(process.platform === "win32")("queries exact Windows identities without module auto-loading", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-broker-query-"));
    const sourcePath = join(root, "query.mjs");
    const prelude = "'$ErrorActionPreference = \"Stop\"',";
    const harness = REMOTE_PI_BROKER_SOURCE
      .replace(prelude, `${prelude}\n    '$PSModuleAutoLoadingPreference = "None"',`)
      .replace("main().catch(() => process.exit(1));", String.raw`
windowsProcessFingerprint(process.pid).then(async (value) => {
  if (value === undefined) return process.stdout.write(JSON.stringify({ found: false }));
  const expectedExecutable = await realpath(process.execPath);
  process.stdout.write(JSON.stringify({
    found: true,
    executableMatches: sameNativePath(value.executable, expectedExecutable),
    exactArguments: exactProcessArguments(value.args, [process.execPath, process.argv[1]]),
    startIdentity: /^[0-9]+$/.test(value.startTicks),
    commandHashMatches: value.commandHash === digestBytes(Buffer.from(value.args.join("\0") + "\0")),
    executableHashMatches: value.executableHash === digestBytes(Buffer.from(value.executable))
  }));
}).catch(() => process.exit(1));
`);
    expect(harness).not.toBe(REMOTE_PI_BROKER_SOURCE);
    await writeFile(sourcePath, harness, { mode: 0o600 });
    try {
      const environment: Record<string, string> = { JOKO_REMOTE_BROKER_SOURCE_HASH: REMOTE_PI_BROKER_SOURCE_SHA256 };
      for (const name of ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TMP", "TEMP", "SystemRoot", "WINDIR"]) {
        const value = process.env[name];
        if (value !== undefined) environment[name] = value;
      }
      const result = spawnSync(process.execPath, [sourcePath], {
        env: environment, encoding: "utf8", windowsHide: true, timeout: 8_000
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        found: true, executableMatches: true, exactArguments: true,
        startIdentity: true, commandHashMatches: true, executableHashMatches: true
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 10_000);

  it.runIf(process.platform === "linux")(
    "rejects a regular file changed or replaced while its bytes are being read",
    async () => {
      const fixtureRoot = await mkdtemp(join(tmpdir(), "joko-broker-read-race-"));
      const harnessPath = join(fixtureRoot, "read-race.mjs");
      const targetPath = join(fixtureRoot, "metadata.json");
      const pausePoint = "    const content = await handle.readFile();";
      const harnessSource = REMOTE_PI_BROKER_SOURCE
        .replace(pausePoint, `${pausePoint}\n    process.send?.("ready");\n    await new Promise((resume) => process.once("message", resume));\n    process.disconnect?.();`)
        .replace(
          "main().catch(() => process.exit(1));",
          "privateRegularFile(process.argv[2], 4096).then(() => { process.exitCode = 0; }, () => { process.exitCode = 91; });"
        );
      expect(harnessSource).not.toBe(REMOTE_PI_BROKER_SOURCE);
      await writeFile(harnessPath, harnessSource, { mode: 0o600 });

      const runMutation = async (mutate: () => Promise<void>): Promise<void> => {
        await writeFile(targetPath, "a".repeat(2048), { mode: 0o600 });
        const child = spawn(process.execPath, [harnessPath, targetPath], {
          stdio: ["ignore", "ignore", "pipe", "ipc"]
        });
        child.stderr?.resume();
        const ready = await Promise.race([
          once(child, "message"),
          processExit(child).then((code) => { throw new Error(`read-race harness exited before pause: ${code}`); })
        ]);
        expect(ready[0]).toBe("ready");
        await mutate();
        child.send("continue");
        expect(await processExit(child)).toBe(91);
      };

      try {
        await runMutation(async () => {
          await writeFile(targetPath, "b".repeat(2048), { mode: 0o600 });
        });
        await runMutation(async () => {
          const displacedPath = `${targetPath}.displaced`;
          await rename(targetPath, displacedPath);
          await writeFile(targetPath, "a".repeat(2048), { mode: 0o600 });
          await rm(displacedPath);
        });
      } finally {
        await rm(fixtureRoot, { recursive: true, force: true });
      }
    },
    15_000
  );

  it.runIf(process.platform === "linux")("waits for the exact Linux process when its first post-signal identity read is inconclusive", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-broker-exit-transition-"));
    const harnessPath = join(directory, "exit-transition.mjs");
    const harness = REMOTE_PI_BROKER_SOURCE.replace("main().catch(() => process.exit(1));", String.raw`
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
const exited = new Promise((resolveExit, rejectExit) => {
  child.once("exit", (_code, signal) => resolveExit(signal));
  child.once("error", rejectExit);
});
try {
  const fingerprint = await waitForFingerprint(child.pid);
  const observe = recordedProcessFingerprint;
  let observations = 0;
  recordedProcessFingerprint = async (expected) => {
    if (++observations === 2) throw new ProcessIdentityUnconfirmed("fixture exit transition");
    return observe(expected);
  };
  const stopped = await stopExactProcess(fingerprint);
  const signal = await exited;
  process.stdout.write(JSON.stringify({ stopped, observations, signal }));
} finally {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}
`);
    try {
      expect(harness).not.toBe(REMOTE_PI_BROKER_SOURCE);
      await writeFile(harnessPath, harness, { mode: 0o600 });
      const result = spawnSync(process.execPath, [harnessPath], { encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      const output = JSON.parse(result.stdout);
      expect(output).toMatchObject({ stopped: true, signal: "SIGTERM" });
      expect(output.observations).toBeGreaterThanOrEqual(3);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it("waits through an inconclusive bootstrap exit but rejects a replacement or an unconfirmed child", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-bootstrap-exit-"));
    const harnessPath = join(directory, "bootstrap-exit.mjs");
    const harness = REMOTE_PI_BROKER_SOURCE.replace("main().catch(() => process.exit(1));", String.raw`
if (process.argv[2] === "bootstrap-reaper") process.exit(0);
const record = { identity: "session", launchHash: "launch", ownerIdentity: "owner" };
const child = { pid: process.pid, startTicks: "1", commandHash: "command", executableHash: "executable" };
async function observe(scenario) {
  let reads = 0;
  let time = 0;
  Date.now = () => time;
  recordedProcessFingerprint = async () => {
    reads++;
    if (reads === 1) return child;
    if (reads === 2) {
      if (scenario === "timeout") time += START_TIMEOUT_MS;
      throw new ProcessIdentityUnconfirmed("fixture exit transition");
    }
    return scenario === "replaced" ? { ...child, startTicks: "2" } : undefined;
  };
  try {
    await spawnBootstrapReaper(dirname(process.argv[1]), record, child);
    return { confirmed: true, reads };
  } catch {
    return { confirmed: false, reads };
  }
}
process.stdout.write(JSON.stringify([await observe("exit"), await observe("replaced"), await observe("timeout")]));
`);
    try {
      await writeFile(harnessPath, harness, { mode: 0o600 });
      const result = spawnSync(process.execPath, [harnessPath], { encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual([
        { confirmed: true, reads: 3 }, { confirmed: false, reads: 3 }, { confirmed: false, reads: 2 }
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it.runIf(process.platform === "darwin")("proves the stock macOS process birth, unjoined argv and bootstrap identity", async () => {
    const directory = await mkdtemp(join(await realpath("/tmp"), "joko-darwin-owner-"));
    const harnessPath = join(directory, "process-identity.mjs");
    const harness = REMOTE_PI_BROKER_SOURCE.replace("main().catch(() => process.exit(1));", String.raw`
const executable = await realpath(process.execPath);
const cwd = await realpath(dirname(process.argv[1]));
const args = ["-e", "setInterval(() => {}, 1000)", "--", "two words", ""];
const spawnIdentity = "a".repeat(64);
const child = spawn(executable, args, { cwd, env: { JOKO_PI_SPAWN_IDENTITY: spawnIdentity }, stdio: "ignore" });
const exited = new Promise((resolveExit, rejectExit) => {
  child.once("exit", (_code, signal) => resolveExit(signal));
  child.once("error", rejectExit);
});
try {
  const fingerprint = await waitForFingerprint(child.pid);
  const current = await recordedProcessFingerprint(fingerprint);
  const childIdentity = { spawnIdentity, childCommandHash: fingerprint.commandHash, childExecutableHash: fingerprint.executableHash,
    childCwdHash: digestBytes(Buffer.from(cwd)) };
  const confirmed = await bootstrapChildMatches(fingerprint, childIdentity);
  const wrongSpawn = await bootstrapChildMatches(fingerprint, { ...childIdentity, spawnIdentity: "b".repeat(64) });
  const stopped = await stopExactProcess(fingerprint);
  process.stdout.write(JSON.stringify({ exactArguments: exactProcessArguments(fingerprint.args, [executable, ...args]),
    sameObservation: fingerprintsMatch(current, fingerprint), confirmed, wrongSpawn, stopped, signal: await exited }));
} finally {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}
`);
    try {
      expect(harness).not.toBe(REMOTE_PI_BROKER_SOURCE);
      await writeFile(harnessPath, harness, { mode: 0o600 });
      const result = spawnSync(process.execPath, [harnessPath], { encoding: "utf8", timeout: 24_000, maxBuffer: 16 * 1024 });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        exactArguments: true, sameObservation: true, confirmed: true, wrongSpawn: false, stopped: true, signal: "SIGTERM"
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it.runIf(["linux", "win32", "darwin"].includes(process.platform)).each(
    process.platform === "win32" ? ["Node", "Electron"] : ["Node"]
  )(
    "keeps the exact child and replay alive across manager crash, then rotates relay authority (%s)",
    async (runtime) => {
      const electronExecutable = runtime === "Electron"
        ? await realpath(createRequire(new URL("../../desktop/package.json", import.meta.url))("electron") as string)
        : undefined;
      const fixture: BrokerFixture = { ...await brokerFixture(), ...(electronExecutable === undefined ? {} : { electronExecutable }) };
      const firstUpstream = await upstream();
      const currentBearerOne = "orchestrator-current-bearer-one-000000000000";
      const currentBearerTwo = "orchestrator-current-bearer-two-000000000000";
      let firstBridge: Awaited<ReturnType<typeof startBridge>> | undefined;
      let secondBridge: Awaited<ReturnType<typeof startBridge>> | undefined;
      let secondUpstream: Awaited<ReturnType<typeof upstream>> | undefined;
      let finalAuthority: AuthorityEnvelope | undefined;
      try {
        const firstBootstrap = bootstrap(fixture, 1, currentBearerOne, firstUpstream.port);
        firstBridge = await startBridge(fixture, firstBootstrap, true, true);
        finalAuthority = firstBridge.authority;
        firstBridge.process.stdin.write(sequencedFrame(FRAME_STDIN, 1, Buffer.from("call\n")));
        const firstOutput = sequenced(await nextFrameOfType(firstBridge.reader, FRAME_STDOUT));
        expect(firstOutput.content.toString("utf8")).toContain("response:");
        expect(await firstUpstream.request).toEqual({
          authorization: `Bearer ${currentBearerOne}`,
          generation: "1",
          body: { generation: 1, operation: "probe" }
        });
        firstBridge.process.stdin.write(sequencedFrame(FRAME_OUTPUT_ACK, firstOutput.sequence));
        firstBridge.process.stdin.write(sequencedFrame(FRAME_STDIN, 2, Buffer.from("node\n")));
        const nodeOutput = sequenced(await nextFrameOfType(firstBridge.reader, FRAME_STDOUT));
        expect(nodeOutput.content.toString("utf8")).toBe(`node:${electronExecutable ?? await realpath(process.execPath)}\n`);
        firstBridge.process.stdin.write(sequencedFrame(FRAME_OUTPUT_ACK, nodeOutput.sequence));
        firstBridge.process.stdin.write(sequencedFrame(FRAME_STDIN, 3, Buffer.from("leak\n")));
        const redactedOutput = sequenced(await nextFrameOfType(firstBridge.reader, FRAME_STDOUT));
        expect(redactedOutput.content.toString("utf8")).toBe("[redacted]\n");
        firstBridge.process.stdin.write(sequencedFrame(FRAME_OUTPUT_ACK, redactedOutput.sequence));
        firstBridge.process.stdin.write(sequencedFrame(FRAME_STDIN, 4, Buffer.from("prefix\n")));
        const prefixOutput = sequenced(await nextFrameOfType(firstBridge.reader, FRAME_STDOUT));
        expect(prefixOutput.content.toString("utf8")).toBe('{"type":"stale"');
        firstBridge.process.stdin.write(sequencedFrame(FRAME_OUTPUT_ACK, prefixOutput.sequence));
        firstBridge.process.kill("SIGKILL");
        await processExit(firstBridge.process);

        const oldManager = await managerPid(fixture);
        await exactKill(oldManager, "daemon", fixture.sourcePath);
        secondUpstream = await upstream();
        const secondBootstrap = bootstrap(
          fixture,
          2,
          currentBearerTwo,
          secondUpstream.port,
          firstBridge.authority,
          prefixOutput.sequence
        );
        secondBridge = await startBridge(fixture, secondBootstrap, true, true);
        finalAuthority = secondBridge.authority;
        expect(secondBridge.authority.epoch).toBe(firstBridge.authority.epoch + 1);
        expect(secondBridge.authority.childProcessLaunchHash).toBe(firstBridge.authority.childProcessLaunchHash);
        expect(secondBridge.state.recoveryOutputHighWater).toBeGreaterThanOrEqual(prefixOutput.sequence);
        const nextInput = secondBridge.state.inputAcknowledged + 1;
        secondBridge.process.stdin.write(sequencedFrame(FRAME_STDIN, nextInput, Buffer.from("suffix\n")));
        const recoveredRecord = sequenced(await nextFrameOfType(secondBridge.reader, FRAME_STDOUT));
        expect(recoveredRecord.content.toString("utf8")).toBe('{"type":"fresh"}\n');
        secondBridge.process.stdin.write(sequencedFrame(FRAME_STDIN, nextInput + 1, Buffer.from("call\n")));
        const secondOutput = sequenced(await nextFrameOfType(secondBridge.reader, FRAME_STDOUT));
        expect(secondOutput.sequence).toBeGreaterThan(recoveredRecord.sequence);
        expect(await secondUpstream.request).toEqual({
          authorization: `Bearer ${currentBearerTwo}`,
          generation: "2",
          body: { generation: 2, operation: "probe" }
        });

        const sessionRoot = join(fixture.managedRoot, "sessions", fixture.identity);
        for (const path of [
          join(sessionRoot, "owner.json"),
          join(fixture.managedRoot, "broker.json"),
          fixture.descriptorPath
        ]) {
          const content = await readFile(path, "utf8");
          expect(content).not.toContain(currentBearerOne);
          expect(content).not.toContain(currentBearerTwo);
          expect(content).not.toContain(nativeReservationToken(1));
          expect(content).not.toContain(nativeReservationToken(2));
        }
        expect((JSON.parse(await readFile(fixture.descriptorPath, "utf8")) as { generation: number }).generation).toBe(1);
        await authorityKill(fixture, secondBridge.authority);
        await waitUntil(async () => {
          try { await lstat(sessionRoot); return false; } catch { return true; }
        });
        finalAuthority = undefined;
      } finally {
        if (finalAuthority !== undefined) await authorityKill(fixture, finalAuthority).catch(() => undefined);
        if (firstBridge?.process.exitCode === null) firstBridge.process.kill("SIGKILL");
        if (secondBridge?.process.exitCode === null) secondBridge.process.kill("SIGKILL");
        await closeServer(firstUpstream.server);
        if (secondUpstream !== undefined) await closeServer(secondUpstream.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      }
    },
    process.platform === "linux" ? 30_000 : 120_000
  );

  it.runIf(process.platform === "linux" || process.platform === "win32")(
    "rejects a conflicting manager record before retirement and reports only the startup stage",
    async () => {
      const fixture = await brokerFixture();
      const source = REMOTE_PI_BROKER_SOURCE + "\n// Running manager artifact.\n";
      const hash = digest(source);
      const path = join(fixture.managedRoot, `broker-${hash}.mjs`);
      await writeFile(path, source, { mode: 0o600 });
      const manager = spawn(process.execPath, [path, "daemon", fixture.managedRoot], {
        env: { ...process.env, JOKO_REMOTE_BROKER_SOURCE_HASH: hash }, stdio: ["ignore", "ignore", "ignore", "ipc"]
      });
      const published = once(manager, "message");
      const target = await upstream();
      try {
        expect((await published)[0]).toEqual({ pid: manager.pid, sourceHash: hash });
        expect(await managerPid(fixture)).toBe(manager.pid);
        const record = await managerMetadata(fixture);
        await writeFile(join(fixture.managedRoot, "broker.json"), JSON.stringify({ ...record, pid: 0 }));
        const request = bootstrap(fixture, 1, "private-manager-rejection-bearer-0000", target.port);
        const child = spawn(process.execPath, [fixture.sourcePath, "bridge", fixture.managedRoot, fixture.identity,
          request.launchHash, randomUUID()], {
          env: { ...process.env, JOKO_REMOTE_BROKER_SOURCE_HASH: REMOTE_PI_BROKER_SOURCE_SHA256 },
          stdio: ["pipe", "pipe", "pipe"]
        });
        const stdout: Buffer[] = [], stderr: Buffer[] = [];
        child.stdout.on("data", chunk => stdout.push(chunk));
        child.stderr.on("data", chunk => stderr.push(chunk));
        const closed = once(child, "close");
        child.stdin.end(JSON.stringify(request) + "\n");
        expect((await closed)[0]).toBe(1);
        expect(Buffer.concat(stdout)).toHaveLength(0);
        expect(Buffer.concat(stderr).toString()).toBe("Remote Pi manager failed at verify-record.\n");
        expect(manager.exitCode).toBeNull();
        expect(manager.signalCode).toBeNull();
        expect(await managerPid(fixture)).toBe(0);
      } finally {
        if (manager.exitCode === null && manager.signalCode === null) manager.kill("SIGKILL");
        await processExit(manager);
        await closeServer(target.server);
        await rm(fixture.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      }
    }, 30_000
  );

  it.runIf(process.platform === "linux" || process.platform === "win32")(
    "uses the staged broker for new sessions and reconnects the original owner after a source change",
    { timeout: process.platform === "win32" ? 120_000 : 30_000, repeats: process.platform === "linux" ? 3 : 0 },
    async () => {
      const fixture = await brokerFixture();
      const previousSource = `${REMOTE_PI_BROKER_SOURCE}\n// Previous staged artifact.\n`;
      const previousHash = digest(previousSource);
      const previous = {
        ...fixture,
        sourcePath: join(fixture.managedRoot, `broker-${previousHash}.mjs`),
        sourceHash: previousHash
      };
      const freshIdentity = digest("broker-upgrade-new-session").slice(0, 32);
      const freshRuntime = join(fixture.root, ".joko", "runtime", freshIdentity);
      const fresh = {
        ...fixture,
        identity: freshIdentity,
        runtimeRoot: freshRuntime,
        descriptorPath: join(freshRuntime, "mcp.json"),
        productSessionId: "broker-upgrade-new-session",
        recoveryIdentity: digest("broker-upgrade-new-recovery")
      };
      const target = await upstream();
      let initial: Awaited<ReturnType<typeof startBridge>> | undefined;
      let created: Awaited<ReturnType<typeof startBridge>> | undefined;
      let resumed: Awaited<ReturnType<typeof startBridge>> | undefined;
      try {
        await writeFile(previous.sourcePath, previousSource, { mode: 0o600 });
        await mkdir(freshRuntime, { mode: 0o700 });
        initial = await startBridge(previous, bootstrap(previous, 1, "upgrade-previous-bearer-0000000000", target.port));
        const originalManager = await managerMetadata(fixture);
        const originalOwner = await brokerMetadata(fixture);
        expect(originalManager.sourceHash).toBe(previousHash);
        expect(originalOwner.sourceHash).toBe(previousHash);

        await mkdir(join(fixture.managedRoot, "sessions", freshIdentity), { mode: 0o700 });
        created = await startBridge(fresh, bootstrap(fresh, 1, "upgrade-fresh-session-bearer-0000", target.port));
        const currentManager = await managerMetadata(fixture);
        expect(currentManager.sourceHash).toBe(REMOTE_PI_BROKER_SOURCE_SHA256);
        expect(currentManager.pid).not.toBe(originalManager.pid);
        await waitUntil(() => {
          try { process.kill(originalManager.pid, 0); return false; }
          catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
        });
        expect((await brokerMetadata(fresh)).sourceHash).toBe(REMOTE_PI_BROKER_SOURCE_SHA256);
        expect(await brokerMetadata(fixture)).toMatchObject(originalOwner);

        initial.process.stdin.write(sequencedFrame(FRAME_STDIN, 1, Buffer.from("prefix\n")));
        const prefix = sequenced(await nextFrameOfType(initial.reader, FRAME_STDOUT));
        expect(prefix.content.toString("utf8")).toBe('{"type":"stale"');
        initial.process.stdin.write(sequencedFrame(FRAME_OUTPUT_ACK, prefix.sequence));
        initial.process.kill("SIGKILL");
        await processExit(initial.process);

        resumed = await startBridge(fixture, bootstrap(
          fixture, 2, "upgrade-resumed-bearer-00000000000", target.port, initial.authority, prefix.sequence
        ));
        expect(resumed.authority.epoch).toBe(initial.authority.epoch + 1);
        expect(resumed.authority.childProcessLaunchHash).toBe(initial.authority.childProcessLaunchHash);
        expect(await brokerMetadata(fixture)).toMatchObject({
          sourceHash: previousHash, owner: originalOwner.owner, child: originalOwner.child, janitor: originalOwner.janitor
        });
        expect(await managerMetadata(fixture)).toEqual(currentManager);
        resumed.process.stdin.write(sequencedFrame(FRAME_STDIN, resumed.state.inputAcknowledged + 1, Buffer.from("suffix\n")));
        const output = sequenced(await nextFrameOfType(resumed.reader, FRAME_STDOUT));
        expect(output.content.toString("utf8")).toBe('{"type":"fresh"}\n');

        await authorityKill(fresh, created.authority);
        await authorityKill(fixture, resumed.authority);
      } finally {
        const manager = await managerMetadata(fixture).catch(() => undefined);
        const controller = manager?.sourceHash === previousHash ? previous : fixture;
        if (created !== undefined) await authorityKill(fresh, created.authority).catch(() => undefined);
        const recovered = resumed ?? initial;
        if (recovered !== undefined) await authorityKill(controller, recovered.authority).catch(() => undefined);
        for (const bridge of [initial, created, resumed]) {
          if (bridge?.process.exitCode === null) bridge.process.kill("SIGKILL");
        }
        await closeServer(target.server);
        if (manager !== undefined) await exactKill(manager.pid, "daemon", controller.sourcePath).catch(() => undefined);
        await rm(fixture.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      }
    }
  );

  it.runIf(process.platform === "linux")(
    "replays only sequence-preserving non-stdout placeholders after a partial-line overflow",
    async () => {
      const fixture = await brokerFixture();
      const target = await upstream();
      let first: Awaited<ReturnType<typeof startBridge>> | undefined;
      let second: Awaited<ReturnType<typeof startBridge>> | undefined;
      let finalAuthority: AuthorityEnvelope | undefined;
      try {
        const value = bootstrap(fixture, 1, "replay-overflow-bearer-00000000000", target.port);
        first = await startBridge(fixture, value);
        first.process.stdin.write(sequencedFrame(FRAME_STDIN, 1, Buffer.from("flood\n")));
        const truncation = sequenced(await nextFrameOfType(first.reader, FRAME_STDERR));
        expect(truncation.content.toString("utf8")).toBe("[joko remote replay truncated]\n");
        first.process.kill("SIGKILL");
        await processExit(first.process);
        await waitUntil(async () => {
          const metadata = await brokerMetadata(fixture);
          try { await readFile(`/proc/${metadata.child.pid}/stat`); return false; } catch { return true; }
        });
        second = await startBridge(fixture, {
          ...value,
          authority: { ...value.authority, recovery: first.authority }
        });
        finalAuthority = second.authority;
        let expectedSequence = 1;
        for (;;) {
          const output = await second.reader.next();
          if (![FRAME_STDERR, FRAME_EXIT].includes(output.type)) continue;
          const decoded = sequenced(output);
          expect(decoded.sequence).toBe(expectedSequence);
          expectedSequence += 1;
          if (output.type === FRAME_STDERR) {
            expect(decoded.content.toString("utf8")).not.toContain("x");
          } else {
            break;
          }
        }
        await authorityKill(fixture, second.authority);
        finalAuthority = undefined;
      } finally {
        if (finalAuthority !== undefined) await authorityKill(fixture, finalAuthority).catch(() => undefined);
        first?.process.kill("SIGKILL");
        second?.process.kill("SIGKILL");
        await closeServer(target.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true });
      }
    },
    45_000
  );

  it.runIf(process.platform === "linux")(
    "starts and retires a profile without managed-subagent runtime fields",
    async () => {
      const fixture = await brokerFixture();
      const target = await upstream();
      let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
      try {
        bridge = await startBridge(fixture, nonManagedBootstrap(
          fixture,
          1,
          "non-managed-profile-bearer-0000000000",
          target.port
        ));
        expect((await brokerMetadata(fixture)).child.pid).toBeGreaterThan(0);
        await authorityKill(fixture, bridge.authority);
        bridge = undefined;
      } finally {
        if (bridge !== undefined) await authorityKill(fixture, bridge.authority).catch(() => undefined);
        bridge?.process.kill("SIGKILL");
        await closeServer(target.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true });
      }
    },
    20_000
  );

  it.runIf(process.platform === "linux")(
    "retires a fresh child when the first provisional authority is not committed",
    async () => {
      const fixture = await brokerFixture();
      const target = await upstream();
      let provisional: Awaited<ReturnType<typeof startBridge>> | undefined;
      let replacement: Awaited<ReturnType<typeof startBridge>> | undefined;
      try {
        const value = bootstrap(fixture, 1, "first-provisional-bearer-000000000", target.port);
        provisional = await startBridge(fixture, value, false);
        const initial = await brokerMetadata(fixture);
        provisional.process.kill("SIGKILL");
        expect(await processExit(provisional.process)).not.toBe(0);
        await waitUntil(async () => {
          try { await lstat(join(fixture.managedRoot, "sessions", fixture.identity)); return false; }
          catch { return true; }
        }, 20_000);
        await expect(readFile(`/proc/${initial.child.pid}/stat`)).rejects.toThrow();

        replacement = await startBridge(fixture, value);
        expect((await brokerMetadata(fixture)).child.pid).not.toBe(initial.child.pid);
        await authorityKill(fixture, replacement.authority);
        replacement = undefined;
      } finally {
        provisional?.process.kill("SIGKILL");
        if (replacement !== undefined) await authorityKill(fixture, replacement.authority).catch(() => undefined);
        replacement?.process.kill("SIGKILL");
        await closeServer(target.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true });
      }
    },
    30_000
  );

  it.runIf(process.platform === "linux").each(["before owner metadata", "before host persistence"])(
    "reaps the original Pi child if the relay rotation owner exits %s",
    async boundary => {
      const publishMetadata = "await atomicJson(paths.metadataPath, ownerMetadata(session, nextEnvelope, nextCommittedAuthority));";
      const source = boundary === "before owner metadata"
        ? REMOTE_PI_BROKER_SOURCE.replace(publishMetadata,
            'await atomicJson(join(session.runtimeRoot, "rotation-checkpoint.json"), { epoch: nextEnvelope.epoch });\n'
            + 'await new Promise(() => {});\n' + publishMetadata)
        : REMOTE_PI_BROKER_SOURCE;
      if (boundary === "before owner metadata") expect(source).not.toBe(REMOTE_PI_BROKER_SOURCE);
      const fixture = { ...await brokerFixture(source), sourceHash: digest(source) };
      const firstTarget = await upstream();
      const secondTarget = await upstream();
      let first: Awaited<ReturnType<typeof startBridge>> | undefined;
      let provisional: ChildProcess | undefined;
      let ownerPid: number | undefined;
      try {
        const firstValue = bootstrap(fixture, 1, "rotation-committed-bearer-0000000", firstTarget.port);
        first = await startBridge(fixture, firstValue);
        ownerPid = (await brokerMetadata(fixture)).owner.pid;
        first.process.kill("SIGKILL");
        await processExit(first.process);
        const secondValue = bootstrap(
          fixture,
          2,
          "rotation-provisional-bearer-000000",
          secondTarget.port,
          first.authority
        );
        if (boundary === "before owner metadata") {
          const before = await brokerMetadata(fixture);
          const relay = secondValue.relay as { descriptor: { nativeAuthLease: { catalogGeneration: number } } };
          relay.descriptor.nativeAuthLease.catalogGeneration = 2;
          provisional = spawn(process.execPath, [
            fixture.sourcePath, "bridge", fixture.managedRoot, fixture.identity, secondValue.launchHash, randomUUID()
          ], { env: { ...process.env, JOKO_REMOTE_BROKER_SOURCE_HASH: fixture.sourceHash }, stdio: ["pipe", "ignore", "ignore"] });
          provisional.stdin!.end(`${JSON.stringify(secondValue)}\n`);
          const checkpoint = join(fixture.runtimeRoot, "rotation-checkpoint.json");
          await waitUntil(() => lstat(checkpoint).then(info => info.isFile(), (error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return false;
          }));
          expect(JSON.parse(await readFile(checkpoint, "utf8"))).toEqual({ epoch: first.authority.epoch + 1 });
          expect(JSON.parse(await readFile(fixture.descriptorPath, "utf8"))).toMatchObject({ nativeAuthLease: { catalogGeneration: 2 } });
          expect(await brokerMetadata(fixture)).toEqual(before);
        } else {
          provisional = (await startBridge(fixture, secondValue, false)).process;
        }
        const metadata = await brokerMetadata(fixture);
        provisional.kill("SIGKILL");
        await processExit(provisional);
        await exactKill(metadata.owner.pid, "owner", fixture.sourcePath);
        ownerPid = undefined;
        await waitUntil(async () => {
          try { await readFile(`/proc/${metadata.child.pid}/stat`); return false; } catch { return true; }
        });
        // Child exit can precede the janitor's durable cleanup receipt.
        const reapedPath = join(fixture.managedRoot, "sessions", fixture.identity, "reaped.json");
        await waitUntil(() => lstat(reapedPath).then(stat => stat.isFile(), (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        }));
        const result = await startRejectedBridge(fixture, secondValue);
        expect(result).toEqual({
          ok: false,
          recoveryRejected: true,
          authorityVerified: true,
          reason: "child_absent"
        });
        await expect(lstat(join(fixture.managedRoot, "sessions", fixture.identity))).rejects.toThrow();
      } finally {
        first?.process.kill("SIGKILL");
        provisional?.kill("SIGKILL");
        if (ownerPid !== undefined) await exactKill(ownerPid, "owner", fixture.sourcePath).catch(() => undefined);
        await closeServer(firstTarget.server);
        await closeServer(secondTarget.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true });
      }
    },
    40_000
  );

  it.runIf(process.platform === "linux")(
    "keeps the attested owner and child attached after their Linux Node image is replaced",
    async () => {
      const base = await brokerFixture();
      const nodeExecutable = join(base.root, "node");
      const replacement = join(base.root, "node-replacement");
      const moved = join(base.root, "node-held");
      const fixture = { ...base, nodeExecutable };
      const target = await upstream();
      let original: Awaited<ReturnType<typeof brokerMetadata>> | undefined;
      let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
      let reattached: Awaited<ReturnType<typeof startBridge>> | undefined;
      let retired = false;
      try {
        await copyFile(process.execPath, nodeExecutable);
        await copyFile(process.execPath, replacement);
        await chmod(nodeExecutable, 0o700);
        await chmod(replacement, 0o700);
        const value = nonManagedBootstrap(fixture, 1, "replaced-node-bearer-00000000000000", target.port);
        bridge = await startBridge(fixture, value);
        original = await brokerMetadata(fixture);
        bridge.process.kill("SIGKILL");
        await processExit(bridge.process);
        const recovery = { ...value, authority: { ...value.authority, recovery: bridge.authority } };
        const reapedPath = join(fixture.managedRoot, "sessions", fixture.identity, "reaped.json");

        await rename(nodeExecutable, moved);
        await rename(replacement, nodeExecutable);
        expect(await readlink(`/proc/${original.child.pid}/exe`)).toBe(moved);
        await expect(startBridge(fixture, recovery)).rejects.toThrow();
        expect(await brokerMetadata(fixture)).toMatchObject({ owner: original.owner, child: original.child });
        await expect(lstat(reapedPath)).rejects.toMatchObject({ code: "ENOENT" });
        await rename(nodeExecutable, replacement);
        await rename(moved, nodeExecutable);

        await rename(replacement, nodeExecutable);
        const deletedImage = `${nodeExecutable} (deleted)`;
        expect(await readlink(`/proc/${original.owner.pid}/exe`)).toBe(deletedImage);
        expect(await readlink(`/proc/${original.child.pid}/exe`)).toBe(deletedImage);

        reattached = await startBridge(fixture, recovery);
        expect(reattached.authority).toEqual(bridge.authority);
        expect(await brokerMetadata(fixture)).toMatchObject({ owner: original.owner, child: original.child, janitor: original.janitor });
        await expect(lstat(reapedPath)).rejects.toMatchObject({ code: "ENOENT" });
        reattached.process.stdin.write(sequencedFrame(FRAME_STDIN, 1, Buffer.from("suffix\n")));
        const output = sequenced(await nextFrameOfType(reattached.reader, FRAME_STDOUT));
        expect(output.content.toString()).toContain('"fresh"');
        reattached.process.stdin.write(sequencedFrame(FRAME_OUTPUT_ACK, output.sequence));

        // A regular file at the displayed pathname still does not own the running image.
        await writeFile(deletedImage, "decoy", { mode: 0o600 });
        await authorityKill(fixture, reattached.authority);
        const childPid = original.child.pid;
        await waitUntil(async () => {
          try { await lstat(`/proc/${childPid}`); return false; } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
            throw error;
          }
        });
        retired = true;
      } finally {
        const authority = reattached?.authority ?? bridge?.authority;
        if (!retired && authority !== undefined) await authorityKill(fixture, authority).catch(() => undefined);
        bridge?.process.kill("SIGKILL");
        reattached?.process.kill("SIGKILL");
        if (original !== undefined) {
          const argv = await readFile(`/proc/${original.child.pid}/cmdline`, "utf8").catch(() => "");
          if (argv.split("\0").includes(fixture.childPath)) {
            try { process.kill(original.child.pid, "SIGKILL"); } catch { /* already stopped */ }
          }
          await exactKill(original.owner.pid, "owner", fixture.sourcePath).catch(() => undefined);
        }
        await closeServer(target.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true });
      }
    },
    40_000
  );

  it.runIf(process.platform === "linux")(
    "uses the independent janitor to stop the exact child after owner SIGKILL",
    async () => {
      const fixture = await brokerFixture();
      const target = await upstream();
      let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
      let replacement: Awaited<ReturnType<typeof startBridge>> | undefined;
      let durableRunner: Awaited<ReturnType<typeof remoteRunnerFixture>> | undefined;
      let finalAuthority: AuthorityEnvelope | undefined;
      try {
        const value = bootstrap(fixture, 1, "owner-crash-bearer-0000000000000000", target.port);
        bridge = await startBridge(fixture, value);
        finalAuthority = bridge.authority;
        durableRunner = await remoteRunnerFixture(fixture, 1);
        const metadata = await brokerMetadata(fixture);
        bridge.process.kill("SIGKILL");
        await processExit(bridge.process);
        await exactKill(metadata.owner.pid, "owner", fixture.sourcePath);
        await waitUntil(async () => {
          try { await readFile(`/proc/${metadata.child.pid}/stat`); return false; } catch { return true; }
        });
        await waitUntil(async () => {
          try { await readFile(`/proc/${durableRunner!.process.pid!}/stat`); return false; } catch { return true; }
        });
        await waitUntil(async () => {
          try {
            await readFile(join(fixture.managedRoot, "sessions", fixture.identity, "reaped.json"));
            return true;
          } catch {
            return false;
          }
        });

        const staleAuthority = await startRejectedBridge(fixture, {
          ...value,
          authority: { ...value.authority, recovery: bridge.authority }
        });
        expect(staleAuthority).toEqual({
          ok: false,
          recoveryRejected: true,
          authorityVerified: true,
          reason: "child_absent"
        });
        await expect(lstat(join(fixture.managedRoot, "sessions", fixture.identity))).rejects.toThrow();

        replacement = await startBridge(fixture, value);
        finalAuthority = replacement.authority;
        const replacementMetadata = await brokerMetadata(fixture);
        expect(replacementMetadata.child.pid).not.toBe(metadata.child.pid);
        const removed = await managedStoreRequest(fixture, replacement.authority, {
          operation: "stop-remove-session",
          sessionId: fixture.productSessionId,
          sessionKey: digest(fixture.productSessionId).slice(0, 40),
          timeoutMs: 100
        });
        expect(removed).toMatchObject({ removed: true, terminalRunIds: [durableRunner.runId] });
        await authorityKill(fixture, replacement.authority);
        finalAuthority = undefined;
      } finally {
        if (finalAuthority !== undefined) await authorityKill(fixture, finalAuthority).catch(() => undefined);
        if (bridge?.process.exitCode === null) bridge.process.kill("SIGKILL");
        if (replacement?.process.exitCode === null) replacement.process.kill("SIGKILL");
        if (durableRunner?.process.exitCode === null) durableRunner.process.kill("SIGKILL");
        await closeServer(target.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true });
      }
    },
    30_000
  );

  it.runIf(process.platform === "linux")(
    "stops a verified incompatible child and immediately spawns one replacement",
    async () => {
      const fixture = await brokerFixture();
      const firstTarget = await upstream();
      const secondTarget = await upstream();
      let first: Awaited<ReturnType<typeof startBridge>> | undefined;
      let replacement: Awaited<ReturnType<typeof startBridge>> | undefined;
      try {
        const initial = bootstrap(fixture, 1, "incompatible-old-bearer-0000000000", firstTarget.port);
        first = await startBridge(fixture, initial);
        const oldMetadata = await brokerMetadata(fixture);
        first.process.kill("SIGKILL");
        await processExit(first.process);
        const incompatibleHash = digest("incompatible-static-launch");
        const candidate = bootstrap(fixture, 2, "incompatible-new-bearer-0000000000", secondTarget.port);
        const rejected = await startRejectedBridge(fixture, {
          ...candidate,
          authority: {
            ...candidate.authority,
            compatibilityHash: incompatibleHash,
            recovery: first.authority
          }
        });
        expect(rejected).toEqual({
          ok: false,
          recoveryRejected: true,
          authorityVerified: true,
          reason: "launch_mismatch"
        });
        await authorityKill(fixture, first.authority);
        replacement = await startBridge(fixture, {
          ...candidate,
          authority: { ...candidate.authority, compatibilityHash: incompatibleHash }
        });
        const newMetadata = await brokerMetadata(fixture);
        expect(newMetadata.child.pid).not.toBe(oldMetadata.child.pid);
        await authorityKill(fixture, replacement.authority);
        replacement = undefined;
      } finally {
        if (replacement !== undefined) await authorityKill(fixture, replacement.authority).catch(() => undefined);
        if (first?.process.exitCode === null) first.process.kill("SIGKILL");
        if (replacement?.process.exitCode === null) replacement.process.kill("SIGKILL");
        await closeServer(firstTarget.server);
        await closeServer(secondTarget.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true });
      }
    },
    30_000
  );

  it.runIf(process.platform === "linux")(
    "keeps terminal-owner store authority until non-native durable runs are explicitly removed",
    async () => {
      const shortRetentionSource = REMOTE_PI_BROKER_SOURCE.replace(
        "const TERMINAL_RETENTION_MS = 5 * 60_000;",
        "const TERMINAL_RETENTION_MS = 200;"
      );
      expect(shortRetentionSource).not.toBe(REMOTE_PI_BROKER_SOURCE);
      const fixture = await brokerFixture(shortRetentionSource);
      const target = await upstream();
      const currentBearer = "store-current-bearer-000000000000000";
      let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
      let runner: Awaited<ReturnType<typeof remoteRunnerFixture>> | undefined;
      try {
        bridge = await startBridge(fixture, bootstrap(fixture, 1, currentBearer, target.port));
        runner = await remoteRunnerFixture(fixture, 1, false);
        bridge.process.stdin.write(sequencedFrame(
          FRAME_STDIN,
          bridge.state.inputAcknowledged + 1,
          Buffer.from("exit\n")
        ));
        const terminal = sequenced(await nextFrameOfType(bridge.reader, FRAME_EXIT));
        bridge.process.stdin.write(sequencedFrame(FRAME_OUTPUT_ACK, terminal.sequence));
        await processExit(bridge.process);
        await new Promise((resolveWait) => setTimeout(resolveWait, 600));
        expect((await brokerMetadata(fixture)).owner.pid).toBeGreaterThan(0);
        const transcriptText = '{"type":"runner-ready"}\n'
          + '{"type":"chunk","value":"' + "x".repeat(300_000) + '"}\n';
        await writeFile(join(runner.runDirectory, "transcript.jsonl"), transcriptText, { mode: 0o600 });

        const sessionKey = digest(fixture.productSessionId).slice(0, 40);
        const scanned = await managedStoreRequest(fixture, bridge.authority, {
          operation: "scan",
          sessionId: fixture.productSessionId,
          sessionKey,
          limitBytes: 1024 * 1024
        });
        expect(scanned["ok"]).toBe(true);
        expect(scanned["authorityVerified"]).toBe(true);
        expect(scanned["unchanged"]).toBe(false);
        expect(scanned["retryAfterMs"]).toBe(1_000);
        const runs = scanned["runs"] as Array<Record<string, unknown>>;
        expect(runs).toHaveLength(1);
        expect(runs[0]?.["runId"]).toBe(runner.runId);
        expect(runs[0]?.["resumeSafe"]).toBe(true);
        expect(runs[0]?.["controlSafe"]).toBe(true);
        expect(runs[0]?.["runnerScriptSha256"]).toBe(fixture.trustedRunnerScriptSha256);
        for (const manifest of ["config", "status", "owner"]) {
          expect(runs[0]?.[manifest]).toMatchObject({ runnerScriptSha256: fixture.trustedRunnerScriptSha256 });
          expect(runs[0]?.[manifest]).not.toHaveProperty("runnerScript");
          expect(runs[0]?.[manifest]).not.toHaveProperty("transcriptPath");
          expect(runs[0]?.[manifest]).not.toHaveProperty("runtimeControlPath");
        }
        expect(JSON.stringify(scanned)).not.toContain(currentBearer);
        expect(JSON.stringify(scanned)).not.toContain("joko-broker-stable-bearer");

        const runtimeControl = {
          generation: 1, policyGeneration: 1, permissionMode: "ask", planMode: false,
          fastMode: false, runtimePolicy: "standard", approvedRoots: []
        };
        const runtimeControlRequest = {
          operation: "write-runtime-control", sessionId: fixture.productSessionId,
          runId: runner.runId, runnerInstanceId: runner.runnerFence, launchToken: runner.launchToken,
          runnerScriptSha256: fixture.trustedRunnerScriptSha256, control: runtimeControl
        };
        await managedStoreRejected(fixture, bridge.authority, { ...runtimeControlRequest, launchToken: randomUUID() });
        expect(await managedStoreRequest(fixture, bridge.authority, runtimeControlRequest)).toMatchObject({ updated: true });
        expect(await managedStoreRequest(fixture, bridge.authority, runtimeControlRequest)).toMatchObject({ updated: true });
        await managedStoreRejected(fixture, bridge.authority, { ...runtimeControlRequest,
          control: { ...runtimeControl, policyGeneration: 0, permissionMode: "bypassPermissions" } });
        expect(JSON.parse(await readFile(join(runner.runDirectory, "runtime", "control.json"), "utf8"))).toMatchObject(runtimeControl);

        const transcriptRevision = String(runs[0]?.["transcriptRevision"]);
        const controlRevision = String(runs[0]?.["controlRevision"]);
        let offset = 0;
        let downloaded = Buffer.alloc(0);
        for (let chunkIndex = 0; ; chunkIndex += 1) {
          const tail = await managedStoreRequest(fixture, bridge.authority, {
            operation: "read-tail",
            sessionId: fixture.productSessionId,
            runId: runner.runId,
            runnerInstanceId: runner.runnerFence,
            artifactRevision: transcriptRevision,
            pathKind: "transcript",
            offset,
            maxBytes: 64 * 1024
          });
          const content = Buffer.from(String(tail["content"]), "base64");
          downloaded = Buffer.concat([downloaded, content]);
          offset = Number(tail["nextOffset"]);
          if (chunkIndex === 0) {
            const statusPath = join(runner.runDirectory, "status.json");
            const status = JSON.parse(await readFile(statusPath, "utf8")) as Record<string, unknown>;
            await writeFile(statusPath, `${JSON.stringify({ ...status, heartbeatAt: Date.now() })}\n`, { mode: 0o600 });
            await writeFile(
              join(runner.runDirectory, "transcript.jsonl"),
              '{"type":"appended-after-snapshot"}\n',
              { flag: "a" }
            );
          }
          if (tail["eof"] === true) break;
        }
        expect(downloaded.toString("utf8")).toBe(transcriptText);
        const transcriptPath = join(runner.runDirectory, "transcript.jsonl");
        const transcriptBeforeRewrite = await lstat(transcriptPath);
        const transcriptHandle = await open(transcriptPath, "r+");
        try {
          await transcriptHandle.truncate(0);
          await transcriptHandle.writeFile(Buffer.alloc(Buffer.byteLength(transcriptText), 0x7a));
        } finally {
          await transcriptHandle.close();
        }
        expect((await lstat(transcriptPath)).ino).toBe(transcriptBeforeRewrite.ino);
        await managedStoreRejected(fixture, bridge.authority, {
          operation: "read-tail",
          sessionId: fixture.productSessionId,
          runId: runner.runId,
          runnerInstanceId: runner.runnerFence,
          artifactRevision: transcriptRevision,
          pathKind: "transcript",
          offset: 0,
          maxBytes: 64 * 1024
        });

        const controlled = await managedStoreRequest(fixture, bridge.authority, {
          operation: "write-control",
          sessionId: fixture.productSessionId,
          runId: runner.runId,
          runnerInstanceId: runner.runnerFence,
          launchToken: runner.launchToken,
          runnerScriptSha256: fixture.trustedRunnerScriptSha256,
          expectedControlRevision: controlRevision,
          kind: "control",
          value: {
            format: 1,
            requestId: randomUUID(),
            runId: runner.runId,
            launchToken: runner.launchToken,
            productSessionId: fixture.productSessionId,
            productGeneration: 1,
            taskId: "remote-runner-task",
            action: "steer",
            message: "continue safely",
            requestedAt: Date.now()
          }
        });
        expect(controlled["receipt"]).toMatch(/^[a-f0-9]{64}$/u);
        expect(controlled["controlRevision"]).not.toBe(controlRevision);
        const firstControl = JSON.parse(await readFile(join(runner.runDirectory, "control.json"), "utf8")) as {
          seq: number;
        };
        const controlledAgain = await managedStoreRequest(fixture, bridge.authority, {
          operation: "write-control",
          sessionId: fixture.productSessionId,
          runId: runner.runId,
          runnerInstanceId: runner.runnerFence,
          launchToken: runner.launchToken,
          runnerScriptSha256: fixture.trustedRunnerScriptSha256,
          expectedControlRevision: controlled["controlRevision"],
          kind: "control",
          value: {
            format: 1,
            requestId: randomUUID(),
            runId: runner.runId,
            launchToken: runner.launchToken,
            productSessionId: fixture.productSessionId,
            productGeneration: 1,
            taskId: "remote-runner-task",
            action: "follow_up",
            message: "second control",
            requestedAt: Date.now()
          }
        });
        const secondControl = JSON.parse(await readFile(join(runner.runDirectory, "control.json"), "utf8")) as {
          seq: number;
        };
        expect(secondControl.seq).toBeGreaterThan(firstControl.seq);
        const approvalRequest = {
          operation: "write-control",
          sessionId: fixture.productSessionId,
          runId: runner.runId,
          runnerInstanceId: runner.runnerFence,
          launchToken: runner.launchToken,
          runnerScriptSha256: fixture.trustedRunnerScriptSha256,
          expectedControlRevision: controlledAgain["controlRevision"],
          kind: "approval",
          value: {
            format: 1,
            requestId: randomUUID(),
            runId: runner.runId,
            launchToken: runner.launchToken,
            productSessionId: fixture.productSessionId,
            productGeneration: 1,
            taskId: "remote-runner-task",
            childId: "remote-child-id",
            action: "approval",
            approvalId: "approval-test",
            requestedAt: Date.now()
          }
        };
        const approved = await managedStoreRequest(fixture, bridge.authority, {
          ...approvalRequest,
          value: { ...approvalRequest.value, confirmed: true }
        });
        expect(approved["controlRevision"]).not.toBe(controlledAgain["controlRevision"]);
        const approvalPath = join(runner.runDirectory, "approval-control.json");
        expect(JSON.parse(await readFile(approvalPath, "utf8"))).toMatchObject({ action: "approval", approvalId: "approval-test" });
        const value = JSON.stringify({ decision: "default", ownerUserInstructions: [`主人😀${"\u0001".repeat(15_996)}`] });
        await managedStoreRejected(fixture, bridge.authority, {
          ...approvalRequest, expectedControlRevision: approved["controlRevision"], value: { ...approvalRequest.value, value }
        });
        const staleStatusPath = join(runner.runDirectory, "status.json");
        const freshStatus = JSON.parse(await readFile(staleStatusPath, "utf8")) as Record<string, unknown>;
        const approvalId = "policy-approval-test";
        const title = `joko:policy-decision/v1/${Buffer.from(JSON.stringify({
          format: 1, policyGeneration: 1, subjectKind: "command", risk: "medium", toolName: "bash"
        })).toString("base64url")}`;
        const policyStatus = {
          ...freshStatus, heartbeatAt: Date.now(), pendingApproval: { id: approvalId, childId: "remote-child-id", method: "input", title }
        };
        await writeFile(staleStatusPath, JSON.stringify(policyStatus), { mode: 0o600 });
        const pendingPolicy = await managedStoreRequest(fixture, bridge.authority, {
          operation: "scan", sessionId: fixture.productSessionId, sessionKey, limitBytes: 1024 * 1024
        });
        const pendingRuns = pendingPolicy["runs"] as Array<Record<string, unknown>>;
        const policyRequest = {
          ...approvalRequest, expectedControlRevision: pendingRuns[0]?.["controlRevision"],
          value: { ...approvalRequest.value, requestId: randomUUID(), approvalId, value }
        };
        const policyApproved = await managedStoreRequest(fixture, bridge.authority, policyRequest);
        const firstPolicyContent = await readFile(approvalPath, "utf8");
        expect(Buffer.byteLength(firstPolicyContent)).toBeGreaterThan(64 * 1024);
        const firstPolicyControl = JSON.parse(firstPolicyContent) as { seq: number };
        expect(firstPolicyControl).toMatchObject(policyRequest.value);
        const retried = await managedStoreRequest(fixture, bridge.authority, {
          ...policyRequest, expectedControlRevision: policyApproved["controlRevision"]
        });
        const replayed = JSON.parse(await readFile(approvalPath, "utf8")) as { seq: number };
        expect(replayed).toMatchObject(policyRequest.value);
        expect(replayed.seq).toBeGreaterThan(firstPolicyControl.seq);
        await writeFile(staleStatusPath, `${JSON.stringify({
          ...policyStatus,
          heartbeatAt: Date.now() - 60_000
        })}\n`, { mode: 0o600 });
        await managedStoreRejected(fixture, bridge.authority, {
          operation: "write-control",
          sessionId: fixture.productSessionId,
          runId: runner.runId,
          runnerInstanceId: runner.runnerFence,
          launchToken: runner.launchToken,
          runnerScriptSha256: fixture.trustedRunnerScriptSha256,
          expectedControlRevision: retried["controlRevision"],
          kind: "control",
          value: {
            format: 1,
            requestId: randomUUID(),
            runId: runner.runId,
            launchToken: runner.launchToken,
            productSessionId: fixture.productSessionId,
            productGeneration: 1,
            taskId: "remote-runner-task",
            action: "stop",
            requestedAt: Date.now()
          }
        });
        await writeFile(staleStatusPath, `${JSON.stringify({
          ...policyStatus,
          heartbeatAt: Date.now()
        })}\n`, { mode: 0o600 });

        const removed = await managedStoreRequest(fixture, bridge.authority, {
          operation: "stop-remove-session",
          sessionId: fixture.productSessionId,
          sessionKey,
          timeoutMs: 100
        });
        expect(removed).toMatchObject({ ok: true, authorityVerified: true, removed: true });
        expect(removed["terminalRunIds"]).toEqual([runner.runId]);
        expect(removed["deletionReceipt"]).toMatch(/^[a-f0-9]{64}$/u);
        await waitUntil(async () => {
          try { await lstat(join(fixture.managedRoot, "sessions", fixture.identity)); return false; }
          catch { return true; }
        });
        await waitUntil(async () => {
          try { await readFile(`/proc/${runner!.process.pid!}/stat`); return false; }
          catch { return true; }
        });
        const repeated = await managedStoreRequest(fixture, bridge.authority, {
          operation: "stop-remove-session",
          sessionId: fixture.productSessionId,
          sessionKey,
          timeoutMs: 100
        });
        expect(repeated["deletionReceipt"]).toBe(removed["deletionReceipt"]);
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const finalized = await managedStoreRequest(fixture, bridge.authority, {
            operation: "finalize-deletion",
            sessionId: fixture.productSessionId,
            sessionKey,
            deletionReceipt: removed["deletionReceipt"]
          });
          expect(finalized).toMatchObject({
            ok: true,
            authorityVerified: true,
            finalized: true,
            deletionReceipt: removed["deletionReceipt"]
          });
        }
      } finally {
        if (bridge?.process.exitCode === null) bridge.process.kill("SIGKILL");
        if (runner?.process.exitCode === null) runner.process.kill("SIGKILL");
        await closeServer(target.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true });
      }
    },
    30_000
  );

  it.runIf(process.platform === "linux")(
    "pages a large managed history at one revision and still controls one live task",
    async () => {
      const fixture = await brokerFixture();
      const target = await upstream();
      const sessionKey = digest(fixture.productSessionId).slice(0, 40);
      const sessionRoot = join(fixture.runRoot, sessionKey);
      const scope = { sessionId: fixture.productSessionId, sessionKey };
      let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
      let runner: Awaited<ReturnType<typeof remoteRunnerFixture>> | undefined;
      try {
        bridge = await startBridge(fixture, bootstrap(fixture, 1, "store-paged-bearer-00000000000000000", target.port));
        runner = await remoteRunnerFixture(fixture, 1, false);
        const runnerStatusPath = join(runner.runDirectory, "status.json");
        const runnerStatus = JSON.parse(await readFile(runnerStatusPath, "utf8")) as Record<string, unknown>;
        await writeFile(runnerStatusPath, JSON.stringify({ ...runnerStatus, heartbeatAt: Date.now() - 60_000,
          observedThinking: "private-invalid-level" }));
        const history: string[] = [];
        for (let index = 1; index <= 110; index += 1) {
          const runId = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
          const runDir = join(sessionRoot, runId);
          const runnerScript = join(runDir, "joko-managed-subagent-runner.cjs");
          const taskId = `history:${index}`;
          const task = index % 2 === 0 ? "x".repeat(5_000) : "审计".repeat(834);
          const common = {
            format: 1, runId, launchToken: randomUUID(), runnerInstanceId: randomUUID(),
            runnerScript, runnerScriptSha256: fixture.trustedRunnerScriptSha256,
            productSessionId: fixture.productSessionId, taskId, childId: `${taskId}:child`
          };
          const status = { ...common, task, state: "completed", runnerPid: 0, summary: "original" };
          await mkdir(runDir, { mode: 0o700 });
          await Promise.all([
            writeFile(runnerScript, RUNNER_SOURCE, { mode: 0o600 }),
            writeFile(join(runDir, "config.json"), JSON.stringify({ ...common, runDir, productGeneration: 1, task }), { mode: 0o600 }),
            writeFile(join(runDir, "owner.json"), JSON.stringify({ ...common, state: "reserved" }), { mode: 0o600 }),
            writeFile(join(runDir, "status.json"), JSON.stringify(status), { mode: 0o600 })
          ]);
          history.push(runId);
        }
        const authority = bridge.authority;
        const scan = { operation: "scan", ...scope, limitBytes: 1024 * 1024 };
        const collect = async (first: Record<string, unknown>): Promise<Record<string, unknown>[]> => {
          const runs: Record<string, unknown>[] = [];
          let page = first;
          for (let index = 0; index <= history.length; index += 1) {
            expect(page["revision"]).toBe(first["revision"]);
            expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(scan.limitBytes);
            runs.push(...page["runs"] as Record<string, unknown>[]);
            if (page["nextPage"] === undefined) return runs;
            page = await managedStoreRequest(fixture, authority, { ...scan, page: page["nextPage"] });
          }
          throw new Error("The managed history scan did not reach its last page.");
        };
        const last = history.at(-1)!;
        const transcriptPath = join(sessionRoot, last, "transcript.jsonl");
        await writeFile(transcriptPath, '{"type":"history","version":"A"}\n', { mode: 0o600 });
        const first = await managedStoreRequest(fixture, authority, scan);
        expect(first["nextPage"]).toMatchObject({ index: 1 });
        expect((first["runs"] as Record<string, unknown>[]).some((run) => run["runId"] === last)).toBe(false);
        const changedTranscript = '{"type":"history","version":"B"}\n';
        await writeFile(transcriptPath, changedTranscript);
        await managedStoreRejected(fixture, authority, {
          ...scan, taskId: "remote-runner-task", page: first["nextPage"]
        });
        const frozen = await collect(first);
        expect(frozen.map((run) => run["runId"])).toEqual([...history, runner.runId].sort());
        expect(frozen.find((run) => run["runId"] === runner?.runId)?.["status"]).toMatchObject({ observedThinking: null });
        expect(JSON.stringify(frozen)).not.toContain("private-invalid-level");
        expect(first["revision"]).toBe(digest(JSON.stringify([
          fixture.productSessionId, ...frozen.map((run) => [run["runId"], run["revision"]])
        ])));
        const old = frozen.find((run) => run["runId"] === last)!;
        const changed = await managedStoreRequest(fixture, authority, { ...scan, afterRevision: first["revision"] });
        expect(changed["revision"]).not.toBe(first["revision"]);
        const replacement = (await collect(changed)).find((run) => run["runId"] === last)!;
        expect(replacement["transcriptBytes"]).toBe(old["transcriptBytes"]);
        expect(replacement["transcriptRevision"]).not.toBe(old["transcriptRevision"]);
        const tail = await managedStoreRequest(fixture, authority, {
          operation: "read-tail", sessionId: scope.sessionId, runId: last, runnerInstanceId: replacement["runnerInstanceId"],
          artifactRevision: replacement["transcriptRevision"], pathKind: "transcript", offset: 0, maxBytes: 1_024
        });
        expect(Buffer.from(String(tail["content"]), "base64").toString("utf8")).toBe(changedTranscript);
        expect(await managedStoreRequest(fixture, authority, { ...scan, afterRevision: changed["revision"] }))
          .toMatchObject({ revision: changed["revision"], unchanged: true, runs: [] });

        await writeFile(runnerStatusPath, JSON.stringify({ ...runnerStatus, heartbeatAt: Date.now(), observedThinking: "minimal" }));
        const targetScan = await managedStoreRequest(fixture, authority, { ...scan, taskId: "remote-runner-task", limitBytes: 8192 });
        const runs = targetScan["runs"] as Record<string, unknown>[];
        expect(runs).toEqual([expect.objectContaining({ runId: runner.runId, controlSafe: true })]);
        expect(runs[0]?.["status"]).toMatchObject({ observedThinking: "minimal" });
        const control = {
          format: 1, requestId: randomUUID(), runId: runner.runId, launchToken: runner.launchToken,
          productSessionId: fixture.productSessionId, productGeneration: 1,
          taskId: "remote-runner-task", action: "stop", requestedAt: Date.now()
        };
        expect(await managedStoreRequest(fixture, authority, {
          operation: "write-control", sessionId: scope.sessionId, runId: runner.runId, runnerInstanceId: runner.runnerFence,
          launchToken: runner.launchToken, runnerScriptSha256: fixture.trustedRunnerScriptSha256,
          expectedControlRevision: runs[0]?.["controlRevision"], kind: "control", value: control
        })).toMatchObject({ receipt: expect.stringMatching(/^[0-9a-f]{64}$/u) });
        expect(JSON.parse(await readFile(join(runner.runDirectory, "control.json"), "utf8"))).toMatchObject(control);
      } finally {
        if (bridge !== undefined) {
          await managedStoreRequest(fixture, bridge.authority, { operation: "stop-remove-session", ...scope, timeoutMs: 100 })
            .catch(() => undefined);
          bridge.process.kill("SIGKILL");
        }
        runner?.process.kill("SIGKILL");
        await closeServer(target.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true });
      }
    },
    60_000
  );

  it.runIf(process.platform === "linux")(
    "relaunches a terminal main child without dropping an active durable runner",
    async () => {
      const fixture = await brokerFixture();
      const firstTarget = await upstream();
      const secondTarget = await upstream();
      let first: Awaited<ReturnType<typeof startBridge>> | undefined;
      let second: Awaited<ReturnType<typeof startBridge>> | undefined;
      let runner: Awaited<ReturnType<typeof remoteRunnerFixture>> | undefined;
      try {
        first = await startBridge(
          fixture,
          bootstrap(fixture, 1, "terminal-handoff-old-bearer-00000000", firstTarget.port)
        );
        runner = await remoteRunnerFixture(fixture, 1, false);
        const originalMetadata = await brokerMetadata(fixture);
        first.process.stdin.write(sequencedFrame(
          FRAME_STDIN,
          first.state.inputAcknowledged + 1,
          Buffer.from("exit\n")
        ));
        const firstExit = sequenced(await nextFrameOfType(first.reader, FRAME_EXIT));
        first.process.stdin.write(sequencedFrame(FRAME_OUTPUT_ACK, firstExit.sequence));
        await processExit(first.process);

        second = await startBridge(fixture, bootstrap(
          fixture,
          2,
          "terminal-handoff-new-bearer-00000000",
          secondTarget.port,
          first.authority,
          firstExit.sequence
        ));
        const replacementMetadata = await brokerMetadata(fixture);
        expect(replacementMetadata.owner.pid).toBe(originalMetadata.owner.pid);
        expect(replacementMetadata.child.pid).not.toBe(originalMetadata.child.pid);
        expect(second.authority["pid"]).toBe(replacementMetadata.child.pid);
        expect(second.state.recoveryOutputHighWater).toBeGreaterThanOrEqual(firstExit.sequence);

        second.process.stdin.write(sequencedFrame(
          FRAME_STDIN,
          second.state.inputAcknowledged + 1,
          Buffer.from("call\n")
        ));
        const response = sequenced(await nextFrameOfType(second.reader, FRAME_STDOUT));
        expect(response.content.toString("utf8")).toContain("response:");
        expect(await secondTarget.request).toMatchObject({
          authorization: "Bearer terminal-handoff-new-bearer-00000000",
          generation: "2",
          body: { generation: 2, operation: "probe" }
        });
        second.process.stdin.write(sequencedFrame(FRAME_OUTPUT_ACK, response.sequence));

        const sessionKey = digest(fixture.productSessionId).slice(0, 40);
        const scan = await managedStoreRequest(fixture, second.authority, {
          operation: "scan",
          sessionId: fixture.productSessionId,
          sessionKey,
          limitBytes: 1024 * 1024
        });
        expect((scan["runs"] as Array<Record<string, unknown>>).map((run) => run["runId"]))
          .toEqual([runner.runId]);

        second.process.stdin.write(sequencedFrame(
          FRAME_STDIN,
          second.state.inputAcknowledged + 2,
          Buffer.from("exit\n")
        ));
        const secondExit = sequenced(await nextFrameOfType(second.reader, FRAME_EXIT));
        second.process.stdin.write(sequencedFrame(FRAME_OUTPUT_ACK, secondExit.sequence));
        await processExit(second.process);
        const removed = await managedStoreRequest(fixture, second.authority, {
          operation: "stop-remove-session",
          sessionId: fixture.productSessionId,
          sessionKey,
          timeoutMs: 100
        });
        expect(removed).toMatchObject({
          ok: true,
          authorityVerified: true,
          removed: true,
          terminalRunIds: [runner.runId]
        });
        await waitUntil(async () => {
          try { await lstat(join(fixture.managedRoot, "sessions", fixture.identity)); return false; }
          catch { return true; }
        });
      } finally {
        if (first?.process.exitCode === null) first.process.kill("SIGKILL");
        if (second?.process.exitCode === null) second.process.kill("SIGKILL");
        if (runner?.process.exitCode === null) runner.process.kill("SIGKILL");
        await closeServer(firstTarget.server);
        await closeServer(secondTarget.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true });
      }
    },
    30_000
  );

  it.runIf(process.platform === "linux")(
    "keeps an unfinalized deletion receipt usable across authority rotation and terminal handoff",
    async () => {
      const fixture = await brokerFixture();
      const target = await upstream();
      let first: Awaited<ReturnType<typeof startBridge>> | undefined;
      let second: Awaited<ReturnType<typeof startBridge>> | undefined;
      let third: Awaited<ReturnType<typeof startBridge>> | undefined;
      let runner: Awaited<ReturnType<typeof remoteRunnerFixture>> | undefined;
      try {
        first = await startBridge(
          fixture,
          bootstrap(fixture, 1, "removal-handoff-first-bearer-000000", target.port)
        );
        runner = await remoteRunnerFixture(fixture, 1, false);
        const sessionKey = digest(fixture.productSessionId).slice(0, 40);
        const initialRemoval = await managedStoreRequest(fixture, first.authority, {
          operation: "stop-remove-session",
          sessionId: fixture.productSessionId,
          sessionKey,
          timeoutMs: 100
        });
        const deletionReceipt = String(initialRemoval["deletionReceipt"]);
        expect(deletionReceipt).toMatch(/^[a-f0-9]{64}$/u);

        second = await startBridge(fixture, bootstrap(
          fixture,
          2,
          "removal-handoff-second-bearer-00000",
          target.port,
          first.authority
        ));
        const retriedAfterRotation = await managedStoreRequest(fixture, first.authority, {
          operation: "stop-remove-session",
          sessionId: fixture.productSessionId,
          sessionKey,
          timeoutMs: 100
        });
        expect(retriedAfterRotation["deletionReceipt"]).toBe(deletionReceipt);

        second.process.stdin.write(sequencedFrame(
          FRAME_STDIN,
          second.state.inputAcknowledged + 1,
          Buffer.from("exit\n")
        ));
        const terminal = sequenced(await nextFrameOfType(second.reader, FRAME_EXIT));
        second.process.stdin.write(sequencedFrame(FRAME_OUTPUT_ACK, terminal.sequence));
        await processExit(second.process);
        third = await startBridge(fixture, bootstrap(
          fixture,
          3,
          "removal-handoff-third-bearer-000000",
          target.port,
          second.authority,
          terminal.sequence
        ));
        const retriedAfterHandoff = await managedStoreRequest(fixture, first.authority, {
          operation: "stop-remove-session",
          sessionId: fixture.productSessionId,
          sessionKey,
          timeoutMs: 100
        });
        expect(retriedAfterHandoff["deletionReceipt"]).toBe(deletionReceipt);
        const finalized = await managedStoreRequest(fixture, first.authority, {
          operation: "finalize-deletion",
          sessionId: fixture.productSessionId,
          sessionKey,
          deletionReceipt
        });
        expect(finalized).toMatchObject({
          ok: true,
          authorityVerified: true,
          finalized: true,
          deletionReceipt
        });
        await authorityKill(fixture, third.authority);
        third = undefined;
      } finally {
        if (third !== undefined) await authorityKill(fixture, third.authority).catch(() => undefined);
        if (first?.process.exitCode === null) first.process.kill("SIGKILL");
        if (second?.process.exitCode === null) second.process.kill("SIGKILL");
        if (third?.process.exitCode === null) third.process.kill("SIGKILL");
        if (runner?.process.exitCode === null) runner.process.kill("SIGKILL");
        await closeServer(target.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true });
      }
    },
    40_000
  );

  it.runIf(process.platform === "linux")(
    "attests remote runners and preserves native-auth acquire generations across rotation and retries",
    async () => {
      const fixture = await brokerFixture();
      const firstRecoveryProof = Buffer.alloc(32, 0x70).toString("base64url");
      const secondRecoveryProof = Buffer.alloc(32, 0x71).toString("base64url");
      const firstTarget = await nativeUpstream([
        {
          status: 200,
          body: { reserved: true, reservationId: randomUUID(), serviceGeneration: 1, validForMs: 15_000 }
        },
        {
          status: 200,
          body: { active: true, validForMs: 15_000, recoveryProof: firstRecoveryProof }
        }
      ]);
      const secondTarget = await nativeUpstream([
        { status: 200, body: { active: true, validForMs: 15_000 } },
        { status: 500, body: { active: true, validForMs: 15_000 } },
        { status: 200, body: { active: false } },
        {
          status: 200,
          body: { reserved: true, reservationId: randomUUID(), serviceGeneration: 2, validForMs: 15_000 }
        },
        { status: 503, drop: true },
        {
          status: 200,
          body: { active: true, validForMs: 15_000, recoveryProof: secondRecoveryProof }
        },
        { status: 200, body: { active: true, validForMs: 15_000 } },
        { status: 200, body: { active: true, validForMs: 15_000, credential: { token: "opaque" } } },
        { status: 200, body: { active: true, validForMs: 15_000 } },
        { status: 200, body: { active: false } },
        { status: 200, body: { active: false } }
      ]);
      const firstRunner = await remoteRunnerFixture(fixture, 1);
      const secondRunner = await remoteRunnerFixture(fixture, 1);
      const bearerOne = "native-current-bearer-one-000000000";
      const bearerTwo = "native-current-bearer-two-000000000";
      let first: Awaited<ReturnType<typeof startBridge>> | undefined;
      let second: Awaited<ReturnType<typeof startBridge>> | undefined;
      let finalAuthority: AuthorityEnvelope | undefined;
      try {
        first = await startBridge(fixture, bootstrap(fixture, 1, bearerOne, firstTarget.port));
        let inputSequence = first.state.inputAcknowledged;
        let outputHighWater = first.state.outputSequence;
        const acknowledgeOutput = async (
          bridge: Awaited<ReturnType<typeof startBridge>>,
          sequence: number
        ): Promise<void> => {
          await new Promise<void>((resolveWrite, rejectWrite) => {
            bridge.process.stdin.write(
              sequencedFrame(FRAME_OUTPUT_ACK, sequence),
              (error) => error ? rejectWrite(error) : resolveWrite()
            );
          });
        };
        const readStdout = async (
          bridge: Awaited<ReturnType<typeof startBridge>>
        ): Promise<{ readonly sequence: number; readonly content: Buffer }> => {
          for (;;) {
            const output = sequenced(await nextFrameOfType(bridge.reader, FRAME_STDOUT));
            await acknowledgeOutput(bridge, output.sequence);
            if (output.sequence <= outputHighWater) continue;
            outputHighWater = output.sequence;
            return output;
          }
        };
        const invoke = async (
          bridge: Awaited<ReturnType<typeof startBridge>>,
          action: string,
          runner: Awaited<ReturnType<typeof remoteRunnerFixture>>,
          pid = runner.process.pid
        ): Promise<string> => {
          inputSequence += 1;
          bridge.process.stdin.write(sequencedFrame(
            FRAME_STDIN,
            inputSequence,
            Buffer.from(`native|${action}|${runner.runId}|${runner.runnerFence}|${pid}\n`)
          ));
          return (await readStdout(bridge)).content.toString("utf8");
        };
        const reserve = async (
          bridge: Awaited<ReturnType<typeof startBridge>>,
          runner: Awaited<ReturnType<typeof remoteRunnerFixture>>
        ): Promise<string> => {
          inputSequence += 1;
          bridge.process.stdin.write(sequencedFrame(
            FRAME_STDIN,
            inputSequence,
            Buffer.from(`reserve|${runner.runId}|${runner.runnerFence}\n`)
          ));
          return (await readStdout(bridge)).content.toString("utf8");
        };
        expect(await reserve(first, firstRunner)).toContain("reserve:200");
        expect(await invoke(first, "acquire", firstRunner)).toContain("native:acquire:200");
        const reserved = await capturedNative(firstTarget, 0);
        expect(reserved.body["generation"]).toBe(1);
        expect(reserved.body["currentRouteGeneration"]).toBe(1);
        expect(reserved.body["remoteRunnerAttestation"]).toBeUndefined();
        expect(reserved.nativeAuthReservation).toBe(nativeReservationToken(1));
        const acquired = await capturedNative(firstTarget, 1);
        expect(acquired.authorization).toBe(`Bearer ${bearerOne}`);
        expect(acquired.generation).toBe("1");
        expect(acquired.body["generation"]).toBe(1);
        expect(acquired.body["runnerProductGeneration"]).toBe(1);
        expect(acquired.nativeAuthReservation).toBe("");
        const firstAttestation = acquired.body["remoteRunnerAttestation"] as Record<string, unknown>;
        expect(firstAttestation["action"]).toBe("acquire");
        const bindingMessage = JSON.stringify([
          "joko.pi-native-auth.remote-runner.attestation.v1",
          "acquire",
          acquired.body["sessionId"],
          acquired.body["targetId"],
          acquired.body["providerId"],
          acquired.body["catalogGeneration"],
          acquired.body["generation"],
          acquired.body["runnerProductGeneration"],
          acquired.body["runId"],
          acquired.body["runnerFence"],
          firstAttestation["bindingDigest"],
          firstAttestation["runnerPid"],
          firstAttestation["processIdentity"],
          firstAttestation["runRootDigest"],
          firstAttestation["runnerScriptDigest"],
          firstAttestation["configDigest"],
          firstAttestation["statusDigest"],
          firstAttestation["ownerDigest"],
          firstAttestation["claimDigest"],
          firstAttestation["issuedAt"],
          firstAttestation["nonce"]
        ]);
        expect(firstAttestation["mac"]).toBe(
          createHmac("sha256", bearerOne).update(bindingMessage).digest("base64url")
        );

        expect(await invoke(first, "acquire", firstRunner, process.pid)).toContain("native:acquire:error");
        expect(firstTarget.captures).toHaveLength(2);
        first.process.kill("SIGKILL");
        await processExit(first.process);

        second = await startBridge(
          fixture,
          bootstrap(fixture, 2, bearerTwo, secondTarget.port, first.authority)
        );
        finalAuthority = second.authority;
        inputSequence = second.state.inputAcknowledged;
        outputHighWater = second.state.outputSequence;
        expect(await invoke(second, "validate", firstRunner)).toContain("native:validate:200");
        expect(await invoke(second, "release", firstRunner)).toContain("native:release:500");
        expect(await invoke(second, "release", firstRunner)).toContain("native:release:200");
        expect(await reserve(second, secondRunner)).toContain("reserve:200");
        expect(await invoke(second, "acquire", secondRunner)).toContain("native:acquire:error");
        expect(await invoke(second, "acquire", secondRunner)).toContain("native:acquire:200");
        expect(await invoke(second, "validate", secondRunner)).toContain("native:validate:200");
        const foregroundRunId = randomUUID();
        const foregroundFence = randomUUID();
        for (const action of ["acquire", "validate", "release"] as const) {
          inputSequence += 1;
          second.process.stdin.write(sequencedFrame(
            FRAME_STDIN,
            inputSequence,
            Buffer.from(`foreground|${action}|${foregroundRunId}|${foregroundFence}\n`)
          ));
          expect((await readStdout(second)).content.toString("utf8"))
            .toContain(`foreground:${action}:200`);
        }

        for (const index of [0, 1, 2]) {
          const capture = await capturedNative(secondTarget, index);
          expect(capture.authorization).toBe(`Bearer ${bearerTwo}`);
          expect(capture.generation).toBe("1");
          expect(capture.body["generation"]).toBe(1);
          expect(capture.body["runnerProductGeneration"]).toBe(1);
          expect((capture.body["remoteRunnerAttestation"] as Record<string, unknown>)["runnerPid"])
            .toBe(firstRunner.process.pid);
        }
        const secondReservation = await capturedNative(secondTarget, 3);
        expect(secondReservation.generation).toBe("2");
        expect(secondReservation.body["generation"]).toBe(1);
        expect(secondReservation.body["currentRouteGeneration"]).toBe(2);
        expect(secondReservation.body["remoteRunnerAttestation"]).toBeUndefined();
        expect(secondReservation.nativeAuthReservation).toBe(nativeReservationToken(2));
        for (const index of [4, 5, 6]) {
          const capture = await capturedNative(secondTarget, index);
          expect(capture.authorization).toBe(`Bearer ${bearerTwo}`);
          expect(capture.generation).toBe("2");
          expect(capture.body["generation"]).toBe(2);
          expect(capture.body["runnerProductGeneration"]).toBe(1);
          expect(capture.nativeAuthReservation).toBe("");
          expect((capture.body["remoteRunnerAttestation"] as Record<string, unknown>)["runnerPid"])
            .toBe(secondRunner.process.pid);
        }
        for (const index of [7, 8, 9]) {
          const capture = await capturedNative(secondTarget, index);
          expect(capture.authorization).toBe(`Bearer ${bearerTwo}`);
          expect(capture.generation).toBe("2");
          expect(capture.body["generation"]).toBe(2);
          expect(capture.body["runnerProductGeneration"]).toBe(1);
          expect(capture.body["remoteRunnerAttestation"]).toBeUndefined();
          expect(capture.body["recovery"]).toBeUndefined();
          expect(capture.body["recoveryProof"]).toBeUndefined();
        }
        expect(await invoke(second, "release", secondRunner)).toContain("native:release:200");
        const releasedSecond = await capturedNative(secondTarget, 10);
        expect(releasedSecond.generation).toBe("2");
        expect(releasedSecond.body["generation"]).toBe(2);
        expect(releasedSecond.body["remoteRunnerAttestation"]).toBeDefined();
        const removed = await managedStoreRequest(fixture, second.authority, {
          operation: "stop-remove-session",
          sessionId: fixture.productSessionId,
          sessionKey: digest(fixture.productSessionId).slice(0, 40),
          timeoutMs: 100
        });
        expect(removed).toMatchObject({ removed: true });
        await authorityKill(fixture, second.authority);
        finalAuthority = undefined;
      } finally {
        if (finalAuthority !== undefined) await authorityKill(fixture, finalAuthority).catch(() => undefined);
        first?.process.kill("SIGKILL");
        second?.process.kill("SIGKILL");
        firstRunner.process.kill("SIGKILL");
        secondRunner.process.kill("SIGKILL");
        await closeServer(firstTarget.server);
        await closeServer(secondTarget.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true });
      }
    },
    60_000
  );

  it.runIf(process.platform === "linux")(
    "keeps exact queued reservations remotely controllable without trusting a client sequence",
    async () => {
      const fixture = await brokerFixture();
      const target = await upstream();
      let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
      let runner: Awaited<ReturnType<typeof remoteRunnerFixture>> | undefined;
      try {
        bridge = await startBridge(
          fixture,
          bootstrap(fixture, 1, "queued-control-bearer-0000000000000", target.port)
        );
        runner = await remoteRunnerFixture(fixture, 1, false);
        runner.process.kill("SIGKILL");
        await processExit(runner.process);
        const statusPath = join(runner.runDirectory, "status.json");
        const ownerPath = join(runner.runDirectory, "owner.json");
        const status = JSON.parse(await readFile(statusPath, "utf8")) as Record<string, unknown>;
        const owner = JSON.parse(await readFile(ownerPath, "utf8")) as Record<string, unknown>;
        await writeFile(statusPath, `${JSON.stringify({
          ...status,
          state: "queued",
          runnerPid: 0,
          heartbeatAt: Date.now()
        })}\n`, { mode: 0o600 });
        await writeFile(ownerPath, `${JSON.stringify({
          ...owner,
          state: "reserved",
          runnerPid: 0
        })}\n`, { mode: 0o600 });
        await rm(join(runner.runDirectory, "runner.claim.json"));

        const sessionKey = digest(fixture.productSessionId).slice(0, 40);
        const scanned = await managedStoreRequest(fixture, bridge.authority, {
          operation: "scan",
          sessionId: fixture.productSessionId,
          sessionKey,
          limitBytes: 1024 * 1024
        });
        const runs = scanned["runs"] as Array<Record<string, unknown>>;
        expect(runs[0]?.["controlSafe"]).toBe(true);
        await managedStoreRequest(fixture, bridge.authority, {
          operation: "write-control",
          sessionId: fixture.productSessionId,
          runId: runner.runId,
          runnerInstanceId: runner.runnerFence,
          launchToken: runner.launchToken,
          runnerScriptSha256: fixture.trustedRunnerScriptSha256,
          expectedControlRevision: runs[0]?.["controlRevision"],
          kind: "control",
          value: {
            format: 1,
            requestId: randomUUID(),
            runId: runner.runId,
            launchToken: runner.launchToken,
            productSessionId: fixture.productSessionId,
            productGeneration: 1,
            taskId: "remote-runner-task",
            action: "stop",
            requestedAt: Date.now()
          }
        });
        const written = JSON.parse(await readFile(join(runner.runDirectory, "control.json"), "utf8")) as {
          seq: number;
        };
        expect(written.seq).toBeGreaterThan(0);
        await rm(join(fixture.runRoot, sessionKey), { recursive: true });
        await authorityKill(fixture, bridge.authority);
        bridge = undefined;
      } finally {
        if (bridge !== undefined) await authorityKill(fixture, bridge.authority).catch(() => undefined);
        if (bridge?.process.exitCode === null) bridge.process.kill("SIGKILL");
        if (runner?.process.exitCode === null) runner.process.kill("SIGKILL");
        await closeServer(target.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true });
      }
    },
    30_000
  );

  it.runIf(process.platform === "linux")(
    "reclaims an exact manager bootstrap marker left before owner spawn",
    async () => {
      const fixture = await brokerFixture();
      const target = await upstream();
      let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
      let orphan: ChildProcessWithoutNullStreams | undefined;
      try {
        const value = bootstrap(fixture, 1, "manager-bootstrap-bearer-0000000000", target.port);
        const declared = value["env"] as Record<string, string>;
        const processEnvironment = {
          ...declared,
          JOKO_PI_MCP_TOKEN: "<joko-broker-managed-bearer>",
          JOKO_PI_GENERATION: "<joko-broker-runtime-generation>",
          JOKO_PI_SPAWN_IDENTITY: "<joko-broker-spawn-identity>",
          JOKO_PI_SUBAGENT_NODE_EXECUTABLE: "<joko-broker-node-executable>"
        };
        const environment = Object.entries(processEnvironment)
          .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
        const executable = String(value["executable"]);
        const args = value["args"] as readonly string[];
        const cwd = String(value["cwd"]);
        orphan = spawn(process.execPath, args, {
          cwd,
          env: {
            ...process.env,
            JOKO_PI_SPAWN_IDENTITY: String((value.authority as Record<string, unknown>)["spawnIdentity"])
          },
          stdio: ["pipe", "pipe", "pipe"]
        });
        await new Promise<void>((resolveSpawn, rejectSpawn) => {
          orphan!.once("spawn", resolveSpawn);
          orphan!.once("error", rejectSpawn);
        });
        const orphanPid = orphan.pid;
        const effectiveLaunchHash = digest(JSON.stringify({
          hostLaunchHash: value.launchHash,
          executable,
          args,
          cwd,
          environment
        }));
        const sessionRoot = join(fixture.managedRoot, "sessions", fixture.identity);
        await mkdir(sessionRoot, { recursive: true, mode: 0o700 });
        await writeFile(join(sessionRoot, "bootstrap.json"), JSON.stringify({
          version: REMOTE_PI_BROKER_PROTOCOL_VERSION,
          sourceHash: REMOTE_PI_BROKER_SOURCE_SHA256,
          identity: fixture.identity,
          launchHash: effectiveLaunchHash,
          ownerIdentity: digest(randomUUID()),
          spawnIdentity: (value.authority as Record<string, unknown>)["spawnIdentity"],
          childCommandHash: digest([await realpath(process.execPath), ...args].join("\0") + "\0"),
          childExecutableHash: digest(await realpath(process.execPath)),
          childCwdHash: digest(await realpath(cwd)),
          createdAt: Date.now()
        }), { mode: 0o600 });

        bridge = await startBridge(fixture, value);
        const metadata = await brokerMetadata(fixture);
        expect(await processExit(orphan)).not.toBe(0);
        expect(metadata.child.pid).not.toBe(orphanPid);
        expect(() => process.kill(metadata.child.pid, 0)).not.toThrow();
        await expect(lstat(join(sessionRoot, "bootstrap.json"))).rejects.toThrow();
        await authorityKill(fixture, bridge.authority);
        bridge = undefined;
      } finally {
        if (bridge !== undefined) await authorityKill(fixture, bridge.authority).catch(() => undefined);
        bridge?.process.kill("SIGKILL");
        orphan?.kill("SIGKILL");
        await closeServer(target.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true });
      }
    },
    30_000
  );

  it.runIf(process.platform === "linux")(
    "rolls back the exact child when owner bootstrap fails before metadata commit",
    async () => {
      const fixture = await brokerFixture();
      const target = await upstream();
      const nonce = `joko-bootstrap-fault-${randomUUID()}`;
      let bridge: ChildProcessWithoutNullStreams | undefined;
      try {
        const base = bootstrap(fixture, 1, "bootstrap-fault-bearer-000000000000", target.port);
        const env = base["env"] as Record<string, string>;
        const args = [fixture.childPath, nonce];
        const shape = { command: process.execPath, args, cwd: fixture.root, env };
        const candidateProcessLaunchHash = remotePiLaunchHash({
          ...shape,
          env: {
            ...env,
            JOKO_PI_MCP_TOKEN: "<joko-broker-managed-bearer>",
            JOKO_PI_GENERATION: "<joko-broker-runtime-generation>",
            JOKO_PI_SPAWN_IDENTITY: "<joko-broker-spawn-identity>",
            JOKO_PI_SUBAGENT_NODE_EXECUTABLE: "<joko-broker-node-executable>"
          }
        });
        const relay = base["relay"] as { readonly descriptor: Record<string, unknown> };
        const value: BrokerBootstrap = {
          ...base,
          args,
          launchHash: remotePiLaunchHash(shape),
          authority: { ...base.authority, candidateProcessLaunchHash },
          relay: {
            ...relay,
            descriptor: {
              ...relay.descriptor,
              endpoint: `https://127.0.0.1:${target.port}/internal/mcp`
            }
          }
        };
        bridge = spawn(process.execPath, [
          fixture.sourcePath,
          "bridge",
          fixture.managedRoot,
          fixture.identity,
          value.launchHash,
          randomUUID()
        ], {
          env: { ...process.env, JOKO_REMOTE_BROKER_SOURCE_HASH: REMOTE_PI_BROKER_SOURCE_SHA256 },
          stdio: ["pipe", "pipe", "pipe"]
        });
        bridge.stdin.end(`${JSON.stringify(value)}\n`);
        bridge.stdout.resume();
        bridge.stderr.resume();
        expect(await processExit(bridge)).not.toBe(0);
        await waitUntil(async () => !(await processHasArgument(nonce)));
        await expect(lstat(join(fixture.managedRoot, "sessions", fixture.identity))).rejects.toThrow();
      } finally {
        if (bridge?.exitCode === null) bridge.kill("SIGKILL");
        await closeServer(target.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true });
      }
    },
    30_000
  );

  it.runIf(process.platform === "linux")(
    "fails closed on permissions, symlinks, forged metadata, and PID reuse",
    async () => {
      const fixture = await brokerFixture();
      const target = await upstream();
      let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
      const metadataPath = join(fixture.managedRoot, "sessions", fixture.identity, "owner.json");
      let original = "";
      try {
        const value = bootstrap(fixture, 1, "metadata-canary-bearer-000000000000", target.port);
        bridge = await startBridge(fixture, value);
        original = await readFile(metadataPath, "utf8");
        const attemptRejected = async (): Promise<void> => {
          const candidate = spawn(process.execPath, [
            fixture.sourcePath,
            "bridge",
            fixture.managedRoot,
            fixture.identity,
            value.launchHash,
            randomUUID()
          ], {
            env: { ...process.env, JOKO_REMOTE_BROKER_SOURCE_HASH: REMOTE_PI_BROKER_SOURCE_SHA256 },
            stdio: ["pipe", "pipe", "pipe"]
          });
          candidate.stdin.end(`${JSON.stringify({ ...value, authority: { ...value.authority, recovery: bridge!.authority } })}\n`);
          candidate.stdout.resume();
          candidate.stderr.resume();
          expect(await processExit(candidate)).not.toBe(0);
        };

        await chmod(metadataPath, 0o644);
        await attemptRejected();
        await chmod(metadataPath, 0o600);

        const hardlinkPath = `${metadataPath}.hardlink`;
        await link(metadataPath, hardlinkPath);
        await attemptRejected();
        await rm(hardlinkPath);

        const backup = `${metadataPath}.safe`;
        await rename(metadataPath, backup);
        await symlink(backup, metadataPath);
        await attemptRejected();
        await rm(metadataPath);
        await rename(backup, metadataPath);

        const forged = JSON.parse(original) as { child: { pid: number } };
        forged.child.pid = process.pid;
        await writeFile(metadataPath, JSON.stringify(forged), { mode: 0o600 });
        await attemptRejected();
        expect(() => process.kill(process.pid, 0)).not.toThrow();
        await writeFile(metadataPath, original, { mode: 0o600 });
        const live = await brokerMetadata(fixture);
        expect(() => process.kill(live.child.pid, 0)).not.toThrow();

        const linkedRoot = join(fixture.root, "linked-broker-root");
        await symlink(fixture.managedRoot, linkedRoot, "dir");
        const linked = spawn(process.execPath, [
          fixture.sourcePath,
          "bridge",
          linkedRoot,
          fixture.identity,
          value.launchHash,
          randomUUID()
        ], {
          env: { ...process.env, JOKO_REMOTE_BROKER_SOURCE_HASH: REMOTE_PI_BROKER_SOURCE_SHA256 },
          stdio: ["pipe", "pipe", "pipe"]
        });
        linked.stdin.end(`${JSON.stringify({
          ...value,
          authority: { ...value.authority, recovery: bridge.authority }
        })}\n`);
        linked.stdout.resume();
        linked.stderr.resume();
        expect(await processExit(linked)).not.toBe(0);
        await rm(linkedRoot);
        expect(() => process.kill(live.child.pid, 0)).not.toThrow();
        await authorityKill(fixture, bridge.authority);
      } finally {
        if (original !== "") {
          await rm(metadataPath, { force: true }).catch(() => undefined);
          await writeFile(metadataPath, original, { mode: 0o600 }).catch(() => undefined);
        }
        if (bridge !== undefined) await authorityKill(fixture, bridge.authority).catch(() => undefined);
        if (bridge?.process.exitCode === null) bridge.process.kill("SIGKILL");
        await closeServer(target.server);
        try { await exactKill(await managerPid(fixture), "daemon", fixture.sourcePath); } catch { /* already stopped */ }
        await rm(fixture.root, { recursive: true, force: true });
      }
    },
    30_000
  );
});
