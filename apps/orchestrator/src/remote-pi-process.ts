import { constants as fsConstants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { watch, type FSWatcher, type Stats } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  readdir,
  rename,
  rm,
  writeFile
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix as remotePath, relative, resolve, sep, win32, type PlatformPath } from "node:path";
import { PassThrough, Transform, type Readable, type TransformCallback, type Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";

import {
  MANAGED_SUBAGENT_NODE_ENV,
  MANAGED_SUBAGENT_POLICY_APPROVAL_LIMITS,
  MANAGED_SUBAGENT_PRODUCT_SESSION_ENV,
  MANAGED_SUBAGENT_RUNNER_FILE_NAME,
  PUBLISHED_PI_LOCAL_CLI,
  PUBLISHED_PI_PACKAGE_NAME,
  PUBLISHED_PI_PACKAGE_ROOT,
  type PiManagedDurableRunSnapshot,
  type PiManagedDurableStore,
  type PiManagedDurableStoreRegistry,
  type PiRemoteNavigationOwner,
  resolvePublishedPiBundleRoot,
  spawnPiProcess,
  type PiProcessFactory,
  type PiProcessHandle,
  type PiProcessSpec
} from "@joko/adapter-pi";
import type { AdapterContext, NativeSessionBinding, NativeSessionDerivationLifecycle, RemoteWorkspaceBinding } from "@joko/core";
import { DEVICE_PEER_RUNTIME_EXECUTABLES } from "@joko/device-peer";
import {
  MAXIMUM_MANAGED_PI_EXECUTABLE_BYTES,
  type RemoteFileTransportPort,
  type RemoteForwardingTransportPort,
  type RemoteProcessHandle,
  type RemoteProcessTransportPort,
  type RemoteReverseForwardHandle
} from "@joko/remote-ssh";
import { isTargetDeleted, type OperationalStore } from "@joko/store";

import type { RemoteExecutionRouter, RemoteWorkspaceAuthority } from "./remote-execution-router.js";
import {
  REMOTE_PI_BROKER_PROTOCOL_VERSION,
  REMOTE_PI_BROKER_SOURCE,
  REMOTE_PI_BROKER_SOURCE_SHA256,
  REMOTE_PI_MANAGED_SCAN_LIMIT_BYTES,
  remotePiLaunchHash
} from "./remote-pi-broker-source.js";
import { REMOTE_PI_SESSION_SOURCE, REMOTE_PI_SESSION_SOURCE_SHA256 } from "./remote-pi-session-source.js";

const MAXIMUM_SYNC_FILES = 20_000;
const MAXIMUM_SYNC_BYTES = 128 * 1024 * 1024;
const MAXIMUM_SYNC_FILE_BYTES = 64 * 1024 * 1024;
const PI_RELEASE_STARTUP_MEMBERS: Readonly<Record<string, readonly string[]>> = {
  "": ["package.json", "pi", "theme"],
  theme: ["dark.json", "light.json"]
};
const PI_PUBLISHED_ENTRY = `node_modules/${PUBLISHED_PI_PACKAGE_NAME}/joko-rpc-launch.mjs`;
const PI_AI_PACKAGE = "@earendil-works/pi-ai";
const PI_TELEMETRY_PACKAGE = "@earendil-works/pi-telemetry";
const PI_MANAGED_BRIDGE_PACKAGES = {
  [PI_AI_PACKAGE]: [
    "package.json", "README.md", "dist/models.js", "dist/models-store.js", "dist/telemetry.js",
    "dist/api/lazy.js", "dist/api/simple-options.js",
    "dist/auth/context.js", "dist/auth/credential-store.js", "dist/auth/resolve.js",
    "dist/utils/abort.js", "dist/utils/diagnostics.js", "dist/utils/estimate.js", "dist/utils/event-stream.js",
    "dist/utils/identity.js", "dist/utils/model-operations.js", "dist/utils/models-error.js",
    "dist/utils/text.js", "dist/utils/transcript.js", "dist/utils/version.js"
  ],
  [PI_TELEMETRY_PACKAGE]: ["package.json", "README.md", "dist"]
} as const;
const PI_PUBLISHED_RUNTIME_FILES = {
  [PUBLISHED_PI_PACKAGE_NAME]: ["package.json", "dist/bundle", "dist/modes/interactive/theme", "dist/modes/interactive/assets",
    "dist/core/export-html", "docs", "examples", "README.md", "CHANGELOG.md"],
  ...PI_MANAGED_BRIDGE_PACKAGES,
  jiti: ["package.json", "lib", "dist", "LICENSE"],
  typebox: ["package.json", "build", "license"],
  undici: ["package.json", "index.js", "index-fetch.js", "lib", "LICENSE"],
  "@silvia-odwyer/photon-node": ["package.json", "photon_rs.js", "photon_rs_bg.js", "photon_rs_bg.wasm", "LICENSE.md"]
} as const;
const PI_PUBLISHED_TITLE_SETUP = `// Retain the OS argv that the broker uses to identify and retire this process.
const initialTitle = process.title;
delete process.title;
Object.defineProperty(process, "title", { value: initialTitle, writable: true, configurable: true });
`;
const PI_PUBLISHED_LAUNCHER = `${PI_PUBLISHED_TITLE_SETUP}await import("./dist/bundle/cli.js");\n`;
const REMOTE_PI_PATH_PROBE = String.raw`
import { constants } from "node:fs";
import { access, lstat, readFile, realpath } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
if (process.platform !== "linux") process.exit(1);
for (const directory of (process.env.PATH ?? "").split(delimiter).slice(0, 128)) {
  if (!isAbsolute(directory)) continue;
  const candidate = join(directory, "pi");
  try { await access(candidate, constants.X_OK); }
  catch (error) { if (["ENOENT", "ENOTDIR", "EACCES"].includes(error?.code)) continue; throw error; }
  const entry = await realpath(candidate);
  if (!(await lstat(entry)).isFile()) continue;
  const packageRoot = dirname(dirname(dirname(entry)));
  if (!entry.endsWith("/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js")) process.exit(1);
  const manifest = join(packageRoot, "package.json");
  const info = await lstat(manifest);
  if (!info.isFile() || info.size > 65536) process.exit(1);
  const value = JSON.parse(await readFile(manifest, "utf8"));
  if (value.name !== "@earendil-works/pi-coding-agent" || value.version !== process.argv[1] || value.bin?.pi !== "dist/bundle/cli.js") process.exit(1);
  process.stdout.write(JSON.stringify(entry));
  process.exitCode = 0;
  break;
}
if (process.exitCode === undefined) process.exitCode = 1;
`;
const MAXIMUM_BROKER_BOOTSTRAP_BYTES = 1024 * 1024;
const MAXIMUM_AUTHORITY_BYTES = 64 * 1024;
const AUTHORITY_CONTROL_TIMEOUT_MS = 10_000;
const BROKER_KILL_TIMEOUT_MS = 10_000;
const BROKER_RECONNECT_TIMEOUT_MS = 30_000;
const DELETION_TOMBSTONE_RETENTION_MS = 24 * 60 * 60 * 1_000;
const MAXIMUM_RELIABLE_INPUT_BYTES = 64 * 1024 * 1024;
const MAXIMUM_REMOTE_FRAME_BYTES = 64 * 1024 * 1024;
const REMOTE_FRAME_STDIN = 1;
const REMOTE_FRAME_STDOUT = 2;
const REMOTE_FRAME_STDERR = 3;
const REMOTE_FRAME_EXIT = 4;
const REMOTE_FRAME_KILL = 5;
const REMOTE_FRAME_OUTPUT_ACK = 6;
const REMOTE_FRAME_INPUT_ACK = 7;
const REMOTE_FRAME_AUTHORITY = 8;
const REMOTE_FRAME_AUTHORITY_COMMIT = 9;
const REMOTE_FRAME_AUTHORITY_COMMIT_ACK = 10;
const MANAGED_BEARER_LAUNCH_MARKER = "<joko-broker-managed-bearer>";
const MANAGED_GENERATION_LAUNCH_MARKER = "<joko-broker-runtime-generation>";
const MANAGED_SPAWN_IDENTITY_LAUNCH_MARKER = "<joko-broker-spawn-identity>";
const MANAGED_NODE_EXECUTABLE_LAUNCH_MARKER = "<joko-broker-node-executable>";
const NATIVE_AUTH_RESERVATION_TOKEN_ENV = "JOKO_PI_NATIVE_AUTH_RESERVATION_TOKEN";
const NATIVE_AUTH_RESERVATION_LAUNCH_MARKER = "<joko-broker-native-auth-reservation>";

export interface RemotePiProcessFactoryOptions {
  readonly remoteExecution: Pick<RemoteExecutionRouter, "workspace">;
  readonly store: Pick<OperationalStore, "getTarget">;
  readonly localFactory?: PiProcessFactory;
  readonly authorityRoot: string;
}

interface RemoteAuthorityScope {
  readonly targetId: string;
  readonly routeIdentity: string;
  readonly recoveryIdentity: string;
}

interface RemoteManagedStoreScope extends RemoteAuthorityScope {
  readonly binding: RemoteWorkspaceBinding;
  readonly sessionId: string;
  readonly identity: string;
}

interface RemoteAuthorityRequest extends RemoteAuthorityScope {
  readonly format: 1;
  readonly spawnIdentity: string;
  readonly runtimeGeneration: number;
  readonly compatibilityHash: string;
  readonly candidateProcessLaunchHash: string;
  readonly trustedRunnerScriptSha256: string;
  readonly recovery?: RemoteAuthorityEnvelope;
}

interface RemoteAuthorityEnvelope extends RemoteAuthorityScope {
  readonly format: 1;
  readonly spawnIdentity: string;
  readonly runtimeGeneration: number;
  readonly compatibilityHash: string;
  readonly childProcessLaunchHash: string;
  readonly trustedRunnerScriptSha256: string;
  readonly identity: string;
  readonly launchHash: string;
  readonly pid: number;
  readonly processStartIdentity: string;
  readonly startedAt: number;
  readonly epoch: number;
  readonly issuedAt: number;
  readonly attestation: string;
}

interface RemoteAuthorityState {
  readonly inputAcknowledged: number;
  readonly outputAcknowledged: number;
  readonly outputSequence: number;
  readonly authorityCommitRequired: boolean;
  readonly authorityDigest: string;
  readonly recoveryOutputHighWater?: number;
}

interface RemoteAuthorityCommitAcknowledgement {
  readonly ok: true;
  readonly epoch: number;
  readonly authorityDigest: string;
}

interface RemoteAuthorityRecord {
  readonly format: 1;
  readonly authority: RemoteAuthorityEnvelope;
  readonly outputCursor: number;
  readonly updatedAt: number;
  readonly deletion?: {
    readonly format: 1;
    readonly receipt: string;
    readonly finalizedAt: number;
  };
}

interface RemoteNavigationRecord {
  readonly format: 1;
  readonly operationId: string;
  readonly targetId: string;
  readonly sourceSessionId: string;
  readonly sourceBinding: NativeSessionBinding;
  readonly binding: NativeSessionBinding;
  readonly shadowSessionId: string;
  readonly localSessionsRoot: string;
  readonly remoteWorkspace: RemoteWorkspaceBinding;
  readonly executionIdentity: string;
  readonly remoteSessionsRoot: string;
  readonly remoteSessionPath: string;
  readonly shadowStarted: boolean;
  readonly state: "prepared" | "adopted" | "cleaned";
}

type RemoteAuthorityControl = {
  readonly ok: true;
  readonly authority: RemoteAuthorityEnvelope;
  readonly state: RemoteAuthorityState;
} | {
  readonly ok: false;
  readonly recoveryRejected: true;
  readonly authorityVerified: boolean;
  readonly reason: string;
};

/**
 * Routes only explicitly bound Pi runtimes through an authenticated Remote
 * Process transport. Runtime resources are staged into an isolated remote
 * directory and removed after the process exits; credential references never
 * cross this boundary.
 */
export class RemotePiProcessFactory implements PiManagedDurableStoreRegistry {
  readonly #remoteExecution: Pick<RemoteExecutionRouter, "workspace">;
  readonly #store: Pick<OperationalStore, "getTarget">;
  readonly #localFactory: PiProcessFactory;
  readonly #authorityStore: RemotePiAuthorityStore;
  readonly #navigationRoot: string;

  constructor(options: RemotePiProcessFactoryOptions) {
    this.#remoteExecution = options.remoteExecution;
    this.#store = options.store;
    this.#localFactory = options.localFactory ?? spawnPiProcess;
    this.#authorityStore = new RemotePiAuthorityStore(options.authorityRoot);
    this.#navigationRoot = join(options.authorityRoot, "navigation");
  }

  readonly create: PiProcessFactory = async ({ assertStartupCurrent, ...spec }) => {
    if (spec.remoteWorkspace === undefined) return this.#localFactory(spec);
    return this.#createRemote(spec, assertStartupCurrent);
  };

  readonly navigationOwner: PiRemoteNavigationOwner = {
    prepare: async (input) => this.#prepareNavigation(input),
    beginShadow: async (context) => {
      const record = await this.#readNavigation(exactBoundedText(context.operationId, 512, "navigation operation identity"));
      if (record === undefined || record.state !== "prepared" || record.shadowStarted) throw new Error("Remote Pi navigation shadow cannot be replayed.");
      context.signal.throwIfAborted();
      this.#assertNavigationTarget(record.targetId, record.remoteWorkspace);
      await this.#writeNavigation({ ...record, shadowStarted: true });
    },
    adopt: async (lifecycle, signal) => this.#finishNavigation(lifecycle, signal, "adopted"),
    cleanup: async (lifecycle, signal) => this.#finishNavigation(lifecycle, signal, "cleaned")
  };

  async #prepareNavigation(input: {
    readonly context: AdapterContext;
    readonly binding: NativeSessionBinding;
    readonly sourceBinding: NativeSessionBinding;
    readonly shadowSessionId: string;
    readonly localSessionsRoot: string;
  }): Promise<void> {
    const context = input.context;
    const operationId = exactBoundedText(context.operationId, 512, "navigation operation identity");
    const binding = context.target.remoteWorkspace;
    if (binding === undefined || input.binding.nativeSessionId === undefined
      || input.binding.opaqueRef === input.sourceBinding.opaqueRef
      || input.binding.nativeSessionId === input.sourceBinding.nativeSessionId
      || input.binding.generation <= input.sourceBinding.generation) throw new Error("Remote Pi navigation identity is invalid.");
    this.#assertNavigationTarget(context.target.id, binding);
    const authority = await this.#remoteExecution.workspace(binding, context.signal);
    const paths = remotePlatformPaths(authority.pathStyle);
    const canonicalWorkspace = await authority.files.realpath(binding.workspaceRoot, context.signal);
    if (canonicalWorkspace !== binding.workspaceRoot || (await authority.files.stat(canonicalWorkspace, context.signal)).kind !== "directory") {
      throw new Error("Remote Pi navigation workspace is not canonical.");
    }
    const home = await authority.files.realpath(".", context.signal);
    const remoteSessionsRoot = paths.join(home, ".joko", "sessions", stableIdentity(context.target.id, remoteRouteIdentity(binding)));
    const child = relative(input.localSessionsRoot, input.binding.opaqueRef);
    if (!child || child.startsWith("..") || isAbsolute(child)) throw new Error("Remote Pi navigation path escaped its mirror root.");
    const remoteSessionPath = paths.join(remoteSessionsRoot, ...child.split(sep));
    authority.assertCurrent();
    const record: RemoteNavigationRecord = {
      format: 1, operationId, targetId: context.target.id, sourceSessionId: context.sessionId,
      sourceBinding: input.sourceBinding, binding: input.binding, shadowSessionId: input.shadowSessionId,
      localSessionsRoot: input.localSessionsRoot, remoteWorkspace: binding, executionIdentity: authority.executionIdentity,
      remoteSessionsRoot, remoteSessionPath, shadowStarted: false, state: "prepared"
    };
    const existing = await this.#readNavigation(operationId);
    if (existing !== undefined) throw new Error("Remote Pi navigation creation cannot be replayed.");
    await this.#writeNavigation(record);
    context.signal.throwIfAborted();
    this.#assertNavigationTarget(context.target.id, binding);
    authority.assertCurrent();
    await ensureRemotePrivateDirectory(authority.files, remoteSessionsRoot, authority.pathStyle);
    const content = Buffer.from(`${JSON.stringify({ type: "session", version: 3, id: input.binding.nativeSessionId,
      timestamp: new Date().toISOString(), cwd: canonicalWorkspace })}\n`, "utf8");
    await remoteSessionRequest(authority, binding, {
      action: "materialize", root: remoteSessionsRoot, path: remoteSessionPath,
      cwd: canonicalWorkspace, nativeSessionId: input.binding.nativeSessionId, content: content.toString("base64")
    }, context.signal);
    authority.assertCurrent();
    this.#assertNavigationTarget(context.target.id, binding);
  }

  async #finishNavigation(
    lifecycle: NativeSessionDerivationLifecycle, signal: AbortSignal, outcome: "adopted" | "cleaned"
  ): Promise<void> {
    if (lifecycle.kind !== "navigate" || lifecycle.target.remoteWorkspace === undefined) throw new Error("Remote Pi navigation lifecycle is invalid.");
    const record = await this.#readNavigation(lifecycle.operationId);
    // Persistence precedes every remote effect. A crash before that write has
    // no native owner to clean; adoption always requires the exact record.
    if (record === undefined) {
      if (outcome === "cleaned") return;
      throw new Error("Remote Pi navigation receipt is unavailable.");
    }
    if (record.targetId !== lifecycle.target.id || record.sourceSessionId !== lifecycle.sourceSessionId
      || !sameRemoteBinding(record.remoteWorkspace, lifecycle.target.remoteWorkspace)
      || JSON.stringify(record.sourceBinding) !== JSON.stringify(lifecycle.sourceBinding)
      || lifecycle.binding !== undefined && JSON.stringify(record.binding) !== JSON.stringify(lifecycle.binding)
      || lifecycle.sessionId !== record.sourceSessionId) throw new Error("Remote Pi navigation receipt crossed its lifecycle fence.");
    if (record.state === outcome) return;
    if (record.state !== "prepared") throw new Error("Remote Pi navigation already settled under a different owner.");
    if (outcome === "adopted" && !record.shadowStarted) throw new Error("Remote Pi navigation never established a shadow owner.");
    this.#assertNavigationTarget(record.targetId, record.remoteWorkspace);
    const authority = await this.#remoteExecution.workspace(record.remoteWorkspace, signal);
    if (authority.executionIdentity !== record.executionIdentity) throw new Error("Remote Pi navigation execution owner changed.");
    const paths = remotePlatformPaths(authority.pathStyle);
    const home = await authority.files.realpath(".", signal);
    const expectedRoot = paths.join(home, ".joko", "sessions", stableIdentity(record.targetId, remoteRouteIdentity(record.remoteWorkspace)));
    if (expectedRoot !== record.remoteSessionsRoot) throw new Error("Remote Pi navigation storage owner changed.");
    const child = relative(record.localSessionsRoot, record.binding.opaqueRef);
    if (!isAbsolute(record.localSessionsRoot) || resolve(record.localSessionsRoot) !== record.localSessionsRoot
      || !child || child.startsWith("..") || isAbsolute(child)
      || paths.join(expectedRoot, ...child.split(sep)) !== record.remoteSessionPath
      || record.shadowSessionId !== `navigate-shadow-${createHash("sha256").update(record.operationId).digest("hex")}`
      || record.binding.opaqueRef === record.sourceBinding.opaqueRef || record.binding.nativeSessionId === record.sourceBinding.nativeSessionId) {
      throw new Error("Remote Pi navigation receipt storage scope is invalid.");
    }
    const routeIdentity = remoteRouteIdentity(record.remoteWorkspace);
    const recoveryIdentity = remoteRecoveryIdentity(record.shadowSessionId, record.targetId, record.remoteWorkspace);
    const identity = stableIdentity(record.targetId, routeIdentity, recoveryIdentity);
    const shadow = await this.#authorityStore.read(identity, { targetId: record.targetId, routeIdentity, recoveryIdentity });
    if (record.shadowStarted && shadow === undefined) throw new Error("Remote Pi navigation shadow retirement is uncertain.");
    if (shadow !== undefined) {
      if (shadow.deletion === undefined && shadow.authority.trustedRunnerScriptSha256 !== "0".repeat(64)) {
        const durable = new RemotePiManagedDurableStore({ scope: { targetId: record.targetId, routeIdentity, recoveryIdentity,
          sessionId: record.shadowSessionId, binding: record.remoteWorkspace, identity }, remoteExecution: this.#remoteExecution,
          authorityStore: this.#authorityStore, generation: shadow.authority.runtimeGeneration,
          assertTargetCurrent: () => { signal.throwIfAborted(); this.#assertNavigationTarget(record.targetId, record.remoteWorkspace); } });
        const removed = await durable.stopAndRemoveSession({ sessionId: record.shadowSessionId, sessionKey: managedSessionKey(record.shadowSessionId), timeoutMs: BROKER_KILL_TIMEOUT_MS });
        if (!removed.removed) throw new Error("Remote Pi navigation shadow lineage did not retire.");
        await durable.finalizeDeletion({ sessionId: record.shadowSessionId, sessionKey: managedSessionKey(record.shadowSessionId), deletionReceipt: removed.deletionReceipt });
      }
      const managedRoot = paths.join(home, ".joko", "pi-broker");
      await provisionRemoteBroker(authority.files, managedRoot, authority.pathStyle);
      authority.assertCurrent();
      await requestRemoteBrokerKill({ processes: authority.processes,
        sourcePath: paths.join(managedRoot, `broker-${REMOTE_PI_BROKER_SOURCE_SHA256}.mjs`), managedRoot,
        nodeExecutable: remoteNodeExecutableFor(record.remoteWorkspace), pathStyle: authority.pathStyle,
        controlCwd: record.remoteWorkspace.kind === "device_peer" ? record.remoteWorkspace.workspaceRoot : home,
        identity, signal: "SIGKILL", authority: shadow.authority });
    }
    signal.throwIfAborted();
    authority.assertCurrent();
    this.#assertNavigationTarget(record.targetId, record.remoteWorkspace);
    if (outcome === "cleaned") {
      await remoteSessionRequest(authority, record.remoteWorkspace, { action: "remove", root: record.remoteSessionsRoot,
        path: record.remoteSessionPath, cwd: record.remoteWorkspace.workspaceRoot, nativeSessionId: record.binding.nativeSessionId }, signal);
    } else {
      const content = Buffer.from(`${JSON.stringify({ type: "session", version: 3, id: record.binding.nativeSessionId,
        timestamp: new Date().toISOString(), cwd: record.remoteWorkspace.workspaceRoot })}\n`, "utf8");
      // Adoption only confirms existing storage; it must not recreate a lost
      // candidate after an uncertain native effect.
      await authority.files.stat(record.remoteSessionPath, signal);
      await remoteSessionRequest(authority, record.remoteWorkspace, { action: "confirm", root: record.remoteSessionsRoot,
        path: record.remoteSessionPath, cwd: record.remoteWorkspace.workspaceRoot, nativeSessionId: record.binding.nativeSessionId,
        content: content.toString("base64") }, signal);
    }
    signal.throwIfAborted();
    authority.assertCurrent();
    this.#assertNavigationTarget(record.targetId, record.remoteWorkspace);
    await this.#writeNavigation({ ...record, state: outcome });
  }

  #assertNavigationTarget(targetId: string, binding: RemoteWorkspaceBinding): void {
    const current = this.#store.getTarget(targetId).descriptor;
    if (!current.trusted || current.remoteWorkspace === undefined || !sameRemoteBinding(current.remoteWorkspace, binding)) {
      throw new Error("Remote Pi navigation Target authority changed.");
    }
  }

  async #navigationPath(operationId: string): Promise<string> {
    exactBoundedText(operationId, 512, "navigation operation identity");
    await this.#authorityStore.ensureReady();
    await mkdir(this.#navigationRoot, { recursive: true, mode: 0o700 });
    const info = await lstat(this.#navigationRoot);
    if (!info.isDirectory() || info.isSymbolicLink() || !sameLocalPath(await realpath(this.#navigationRoot), this.#navigationRoot)
      || process.platform !== "win32" && (info.mode & 0o077) !== 0) throw new Error("Remote Pi navigation receipt root is unsafe.");
    return join(this.#navigationRoot, `${createHash("sha256").update(operationId).digest("hex")}.json`);
  }

  async #readNavigation(operationId: string): Promise<RemoteNavigationRecord | undefined> {
    const path = await this.#navigationPath(operationId);
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
    if (info === undefined) return undefined;
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > MAXIMUM_AUTHORITY_BYTES
      || process.platform !== "win32" && (info.mode & 0o077) !== 0 || !sameLocalPath(await realpath(path), path)) {
      throw new Error("Remote Pi navigation receipt is unsafe.");
    }
    const handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      assertStableLocalFile(info, await handle.stat());
      const value: unknown = JSON.parse(await handle.readFile({ encoding: "utf8" }));
      assertStableLocalFile(info, await handle.stat());
      assertStableLocalFile(info, await lstat(path));
      if (!isPlainRecord(value)) throw new Error("Remote Pi navigation receipt is invalid.");
      assertExactKeys(value, ["format", "operationId", "targetId", "sourceSessionId", "sourceBinding", "binding", "shadowSessionId",
        "localSessionsRoot", "remoteWorkspace", "executionIdentity", "remoteSessionsRoot", "remoteSessionPath", "shadowStarted", "state"]);
      if (value["format"] !== 1 || value["operationId"] !== operationId
        || !["prepared", "adopted", "cleaned"].includes(String(value["state"]))
        || typeof value["shadowStarted"] !== "boolean"
        || !isPlainRecord(value["binding"]) || !isPlainRecord(value["sourceBinding"]) || !isPlainRecord(value["remoteWorkspace"])) {
        throw new Error("Remote Pi navigation receipt is invalid.");
      }
      for (const key of ["targetId", "sourceSessionId", "shadowSessionId", "localSessionsRoot", "executionIdentity", "remoteSessionsRoot", "remoteSessionPath"]) {
        exactBoundedText(value[key], 4096, "navigation receipt identity");
      }
      return value as unknown as RemoteNavigationRecord;
    } finally { await handle.close(); }
  }

  async #writeNavigation(record: RemoteNavigationRecord): Promise<void> {
    const path = await this.#navigationPath(record.operationId);
    const temporary = `${path}.${randomUUID()}.tmp`;
    const handle = await open(temporary, "wx", 0o600);
    try { await handle.writeFile(`${JSON.stringify(record)}\n`); await handle.sync(); } finally { await handle.close(); }
    try { await rename(temporary, path); } finally { await rm(temporary, { force: true }).catch(() => undefined); }
  }

  async storeFor(input: {
    readonly sessionId: string;
    readonly targetId: string;
    readonly bindingOpaqueRef: string;
    readonly generation: number;
  }): Promise<PiManagedDurableStore | undefined> {
    const sessionId = exactBoundedText(input.sessionId, 512, "managed Session identity");
    const targetId = exactBoundedText(input.targetId, 512, "managed Target identity");
    exactBoundedText(input.bindingOpaqueRef, 4_096, "managed binding identity");
    nonnegativeSafeInteger(input.generation, "managed runtime generation");
    const target = this.#store.getTarget(targetId);
    const binding = target.descriptor.remoteWorkspace;
    if (binding === undefined || !target.descriptor.trusted || isTargetDeleted(target)) return undefined;
    const assertTargetCurrent = (): void => {
      const current = this.#store.getTarget(targetId);
      if (!current.descriptor.trusted || isTargetDeleted(current) || current.descriptor.backendId !== target.descriptor.backendId
          || current.createdAt !== target.createdAt || current.descriptor.remoteWorkspace === undefined
          || !sameRemoteBinding(current.descriptor.remoteWorkspace, binding)) {
        throw new Error("Remote managed durable store Target authority changed.");
      }
    };
    const routeIdentity = remoteRouteIdentity(binding);
    const recoveryIdentity = remoteRecoveryIdentity(sessionId, targetId, binding);
    const identity = stableIdentity(targetId, routeIdentity, recoveryIdentity);
    const scope = { sessionId, targetId, binding, routeIdentity, recoveryIdentity, identity };
    const currentAuthority = await this.#authorityStore.read(identity, scope);
    assertTargetCurrent();
    if (currentAuthority === undefined || currentAuthority.authority.trustedRunnerScriptSha256 === "0".repeat(64)) return undefined;
    if (input.generation < currentAuthority.authority.runtimeGeneration) {
      throw new Error("Remote managed durable store crossed its runtime generation fence.");
    }
    return new RemotePiManagedDurableStore({ scope, remoteExecution: this.#remoteExecution, authorityStore: this.#authorityStore,
      assertTargetCurrent, generation: input.generation });
  }

  async validate(binding: RemoteWorkspaceBinding, signal?: AbortSignal): Promise<void> {
    const authority = await this.#remoteExecution.workspace(binding, signal);
    const canonical = await authority.files.realpath(binding.workspaceRoot, signal);
    if (canonical !== binding.workspaceRoot) throw new Error("Remote workspace root is not canonical.");
    const info = await authority.files.stat(canonical, signal);
    if (info.kind !== "directory") throw new Error("Remote workspace root is not a directory.");
    authority.assertCurrent();
  }

  async #createRemote(spec: PiProcessSpec, assertStartupCurrent?: () => void): Promise<PiProcessHandle> {
    const binding = spec.remoteWorkspace;
    if (binding === undefined) throw new Error("Remote Pi requires a remote workspace binding.");
    const targetId = requiredEnvironment(spec.env, "JOKO_PI_TARGET_ID");
    assertStartupCurrent?.();
    const initialAuthority = await this.#remoteExecution.workspace(binding);
    const startupAuthority = fencePiStartup(initialAuthority, assertStartupCurrent);
    const targetPaths = remotePlatformPaths(initialAuthority.pathStyle);
    const remoteNodeExecutable = remoteNodeExecutableFor(binding);
    const files = startupAuthority.files;
    const canonicalWorkspace = await files.realpath(binding.workspaceRoot);
    if (canonicalWorkspace !== binding.workspaceRoot) throw new Error("Remote workspace root is not canonical.");
    if ((await files.stat(canonicalWorkspace)).kind !== "directory") {
      throw new Error("Remote workspace root is not a directory.");
    }

    const home = await files.realpath(".");
    const controlCwd = binding.kind === "device_peer" ? canonicalWorkspace : home;
    const spawnIdentity = exactDigestEnvironment(spec.env, "JOKO_PI_SPAWN_IDENTITY");
    const recoveryIdentity = exactDigestEnvironment(spec.env, "JOKO_PI_REMOTE_RECOVERY_IDENTITY");
    const runtimeGeneration = exactRuntimeGeneration(spec.env);
    const currentNativeAuthReservationToken = optionalNativeAuthReservationToken(
      spec.env[NATIVE_AUTH_RESERVATION_TOKEN_ENV]
    );
    const routeIdentity = remoteRouteIdentity(binding);
    const identity = stableIdentity(targetId, routeIdentity, recoveryIdentity);
    const authorityScope: RemoteAuthorityScope = { targetId, routeIdentity, recoveryIdentity };
    let existingAuthority = await this.#authorityStore.read(identity, authorityScope);
    if (existingAuthority?.deletion !== undefined) {
      // A verified deletion receipt proves that the previous owner/child
      // lineage is retired. A new product generation must start from a fresh
      // broker launch rather than presenting the retired recovery envelope.
      await this.#authorityStore.remove(identity);
      existingAuthority = undefined;
    }
    const managedRoot = targetPaths.join(home, ".joko", "pi-broker");
    const remoteRuntime = targetPaths.join(home, ".joko", "runtime", identity);
    const remoteSessions = targetPaths.join(home, ".joko", "sessions", stableIdentity(targetId, routeIdentity));
    const localManagedRunRoot = spec.env["JOKO_PI_SUBAGENT_RUN_ROOT"];
    const remoteManagedRunRoot = localManagedRunRoot === undefined
      ? undefined
      : targetPaths.join(home, ".joko", "subagent-runs", identity);
    await provisionRemoteBroker(files, managedRoot, initialAuthority.pathStyle);
    await ensureRemotePrivateDirectory(files, remoteRuntime, initialAuthority.pathStyle);
    await ensureRemotePrivateDirectory(files, remoteSessions, initialAuthority.pathStyle);
    if (remoteManagedRunRoot !== undefined) {
      await ensureRemotePrivateDirectory(files, remoteManagedRunRoot, initialAuthority.pathStyle);
    }
    if (localManagedRunRoot !== undefined) {
      const productSessionId = requiredEnvironment(spec.env, MANAGED_SUBAGENT_PRODUCT_SESSION_ENV);
      if (remoteRecoveryIdentity(productSessionId, targetId, binding) !== recoveryIdentity) {
        throw new Error("Remote managed durable store crossed its recovery identity fence.");
      }
    }

    const localSessionRoot = requiredEnvironment(spec.env, "PI_CODING_AGENT_SESSION_DIR");
    const localControl = requiredEnvironment(spec.env, "JOKO_PI_CONTROL_FILE");
    const localRuntime = dirname(localControl);
    const pathMap = new Map<string, string>([
      [resolve(localRuntime), remoteRuntime],
      [resolve(localSessionRoot), remoteSessions],
      ...(localManagedRunRoot === undefined || remoteManagedRunRoot === undefined
        ? []
        : [[resolve(localManagedRunRoot), remoteManagedRunRoot] as const])
    ]);
    const stagingPlans: RemoteStagingPlan[] = [{ local: resolve(localRuntime), remote: remoteRuntime }];
    const snapshotCache = new Map<string, Promise<LocalAssetSnapshot>>();
    const snapshotAsset = (path: string): Promise<LocalAssetSnapshot> => {
      const normalized = resolve(path);
      const existing = snapshotCache.get(normalized);
      if (existing !== undefined) return existing;
      const pending = snapshotLocalCompatibilityAsset(normalized);
      snapshotCache.set(normalized, pending);
      return pending;
    };

    const rewrittenArgs = [...spec.args];
    const remotePathPiEntry = binding.kind === "ssh" && spec.command === "pi"
      ? await resolveRemotePathPi(startupAuthority, controlCwd) : undefined;
    // Only the pinned local CLI gets the package snapshot on a paired Device.
    // A user-supplied path still follows the single-link resource checks.
    const publishedPiRoot = spec.command !== process.execPath ? undefined
      : spec.args[0] === PUBLISHED_PI_LOCAL_CLI ? PUBLISHED_PI_PACKAGE_ROOT
      : binding.kind === "ssh" ? await resolvePublishedPiBundleRoot(spec.args[0]) : undefined;
    const compatibilityAssets: RemoteCompatibilityAsset[] = [];
    let trustedRunnerScriptSha256: string | undefined;
    let recordedManagedSupport = false;
    let stagedManagedSupport = false;
    for (let index = 0; index < rewrittenArgs.length; index += 1) {
      const value = rewrittenArgs[index];
      if (value === undefined || !isAbsolute(value)) continue;
      if (index === 0 && publishedPiRoot !== undefined) {
        const snapshot = await snapshotPublishedPi(publishedPiRoot);
        const destination = targetPaths.join(remoteRuntime, "assets", `${snapshot.digest}-pi-runtime`);
        stagingPlans.push({ local: publishedPiRoot, remote: destination, snapshot });
        rewrittenArgs[index] = targetPaths.join(destination, ...PI_PUBLISHED_ENTRY.split("/"));
        compatibilityAssets.push({ role: "entrypoint", name: "pi-runtime", digest: snapshot.digest });
        continue;
      }
      const role = compatibilityAssetRole(spec.command, spec.args, index);
      const isSessionSelector = spec.args[index - 1] === "--session";
      const isSessionDirectory = spec.args[index - 1] === "--session-dir"
        && resolve(value) === resolve(localSessionRoot);
      let managedSupportDirectory: string | undefined;
      let managedSupportSnapshot: LocalAssetSnapshot | undefined;
      let assetSnapshot: LocalAssetSnapshot | undefined;
      if (
        spec.env["JOKO_PI_SUBAGENT_RUN_ROOT"] !== undefined &&
        basename(value) === "joko-managed-subagent.ts"
      ) {
        managedSupportDirectory = dirname(resolve(value));
        managedSupportSnapshot = await snapshotAsset(managedSupportDirectory);
        assetSnapshot = localAssetSubsnapshot(managedSupportSnapshot, basename(value));
        trustedRunnerScriptSha256 = localAssetSingleFileSha256(localAssetSubsnapshot(
          managedSupportSnapshot,
          MANAGED_SUBAGENT_RUNNER_FILE_NAME
        ));
        if (!recordedManagedSupport) {
          compatibilityAssets.push({
            role: "managed-extension-support",
            name: safeRemoteName(basename(managedSupportDirectory)),
            digest: managedSupportSnapshot.digest
          });
          recordedManagedSupport = true;
        }
      }
      if (role !== undefined) {
        assetSnapshot ??= await snapshotAsset(value);
        compatibilityAssets.push({
          role,
          name: safeRemoteName(basename(value)),
          digest: assetSnapshot.digest
        });
      } else if (!isSessionSelector && !isSessionDirectory && managedSupportDirectory === undefined) {
        assetSnapshot ??= await snapshotAsset(value);
        compatibilityAssets.push({
          role: `arg:${index}`,
          name: safeRemoteName(basename(value)),
          digest: assetSnapshot.digest
        });
      }
      const mapped = rewriteLocalPath(value, pathMap);
      if (mapped !== value) {
        if (managedSupportDirectory !== undefined && managedSupportSnapshot !== undefined) {
          const remoteSupportDirectory = rewriteLocalPath(managedSupportDirectory, pathMap);
          if (remoteSupportDirectory === managedSupportDirectory) {
            throw new Error("Remote Pi managed runner source escaped its staged runtime tree.");
          }
          if (!stagedManagedSupport) {
            stagingPlans.push({
              local: managedSupportDirectory,
              remote: remoteSupportDirectory,
              snapshot: managedSupportSnapshot,
              replaceDirectory: true
            });
            stagedManagedSupport = true;
          }
        } else if (assetSnapshot !== undefined || isSessionSelector) {
          assetSnapshot ??= await snapshotAsset(value);
          stagingPlans.push({ local: resolve(value), remote: mapped, snapshot: assetSnapshot,
            ...(isSessionSelector ? { sessionRoot: remoteSessions } : {}) });
        }
        rewrittenArgs[index] = mapped;
        continue;
      }
      if (managedSupportDirectory !== undefined) {
        throw new Error("Remote Pi managed runner source escaped its staged runtime tree.");
      }
      if (assetSnapshot === undefined) {
        assetSnapshot = await snapshotAsset(value);
      }
      const remoteAsset = targetPaths.join(
        remoteRuntime,
        "assets",
        `${assetSnapshot.digest}-${safeRemoteName(basename(value))}`
      );
      stagingPlans.push({ local: resolve(value), remote: remoteAsset, snapshot: assetSnapshot });
      pathMap.set(resolve(value), remoteAsset);
      rewrittenArgs[index] = remoteAsset;
    }

    if (remotePathPiEntry !== undefined) {
      const source = `import { pathToFileURL } from "node:url";\n${PI_PUBLISHED_TITLE_SETUP}await import(pathToFileURL(${JSON.stringify(remotePathPiEntry)}).href);\n`;
      const snapshot = createLocalAssetSnapshot([{ path: "", kind: "file", mode: 0o600, content: Buffer.from(source) }]);
      const remote = targetPaths.join(remoteRuntime, "assets", `${snapshot.digest}-pi-path.mjs`);
      stagingPlans.push({ local: localRuntime, remote, snapshot });
      rewrittenArgs.unshift(remote);
      compatibilityAssets.push({ role: "entrypoint", name: "pi-path", digest: snapshot.digest });
    }

    const localAgentHome = spec.env["PI_CODING_AGENT_DIR"];
    if (localAgentHome !== undefined) {
      const normalizedAgentHome = resolve(localAgentHome);
      const remoteAgentHome = rewriteLocalPath(normalizedAgentHome, pathMap);
      const remoteAgentChild = targetPaths.relative(remoteRuntime, remoteAgentHome);
      if (
        remoteAgentHome === normalizedAgentHome ||
        remoteAgentHome !== remoteRuntime
          && (remoteAgentChild === "" || remoteAgentChild.startsWith("..") || targetPaths.isAbsolute(remoteAgentChild))
      ) throw new Error("Remote Pi Agent Home escaped its staged runtime tree.");
      for (const name of ["models.json", "settings.json"] as const) {
        const local = resolve(normalizedAgentHome, name);
        if (dirname(local) !== normalizedAgentHome) {
          throw new Error("Remote Pi Agent Home settings path escaped its root.");
        }
        const snapshot = await snapshotAsset(local);
        compatibilityAssets.push({ role: `agent-home:${name}`, name, digest: snapshot.digest });
        stagingPlans.push({ local, remote: targetPaths.join(remoteAgentHome, name), snapshot });
      }
    }

    let commandSnapshot: LocalAssetSnapshot | undefined;
    if (publishedPiRoot === undefined && isAbsolute(spec.command) && !/^(?:node|electron)(?:\.exe)?$/iu.test(basename(spec.command))) {
      const standaloneRelease = binding.kind === "ssh" && basename(spec.command) === "pi"
        && (await lstat(spec.command)).size > MAXIMUM_SYNC_FILE_BYTES;
      commandSnapshot = standaloneRelease
        ? await snapshotStandaloneSshPi(dirname(resolve(spec.command)))
        : await snapshotAsset(spec.command);
      compatibilityAssets.push({
        role: "command",
        name: safeRemoteName(basename(spec.command)),
        digest: commandSnapshot.digest
      });
    }

    const remoteEnvironment = {
      ...(initialAuthority.agentProxyEnv ?? {}),
      ...rewriteRemoteEnvironment(spec.env, pathMap)
    };
    if (spec.env["JOKO_PI_SUBAGENT_RUN_ROOT"] !== undefined && trustedRunnerScriptSha256 === undefined) {
      throw new Error("Remote Pi managed runner source is unavailable.");
    }
    const trustedRunnerDigest = trustedRunnerScriptSha256 ?? "0".repeat(64);
    const command = publishedPiRoot !== undefined || remotePathPiEntry !== undefined ? "node" : remoteCommand(
      spec.command,
      rewrittenArgs,
      remoteRuntime,
      pathMap,
      stagingPlans,
      commandSnapshot
    );
    const launchHash = remotePiLaunchHash({
      command,
      args: rewrittenArgs,
      cwd: canonicalWorkspace,
      env: remoteEnvironment
    });
    const candidateProcessLaunchHash = remotePiProcessLaunchHash({
      command,
      args: rewrittenArgs,
      cwd: canonicalWorkspace,
      env: remoteEnvironment
    });
    const compatibilityHash = remotePiCompatibilityHash({
      command,
      args: rewrittenArgs,
      cwd: canonicalWorkspace,
      env: remoteEnvironment,
      remoteRuntime,
      assets: compatibilityAssets
    });
    if (existingAuthority === undefined) await stageRemoteRuntime(startupAuthority, binding, stagingPlans);
    const sourcePath = targetPaths.join(managedRoot, `broker-${REMOTE_PI_BROKER_SOURCE_SHA256}.mjs`);
    const openAttachment = async (
      selectedAuthority: RemoteWorkspaceAuthority,
      assertBeforeStartup?: () => void,
      reconnectAttestation?: string,
      signal?: AbortSignal
    ): Promise<RemoteBridgeAttachment> => {
      const effectAuthority = fencePiStartup(selectedAuthority, assertBeforeStartup, signal);
      effectAuthority.assertCurrent();
      if (selectedAuthority.pathStyle !== initialAuthority.pathStyle) {
        throw new RemotePiReattachmentDenied("Remote Pi target path style changed during execution.");
      }
      const previous = await this.#authorityStore.read(identity, authorityScope);
      if (
        reconnectAttestation !== undefined && (
          previous === undefined || previous.authority.attestation !== reconnectAttestation || previous.deletion !== undefined
        )
      ) {
        throw new RemotePiReattachmentDenied("The original Remote Pi authority is no longer available for reattachment.");
      }
      const selectedFiles = effectAuthority.files;
      await provisionRemoteBroker(selectedFiles, managedRoot, selectedAuthority.pathStyle);
      await ensureRemotePrivateDirectory(selectedFiles, remoteRuntime, selectedAuthority.pathStyle);
      await ensureRemotePrivateDirectory(selectedFiles, remoteSessions, selectedAuthority.pathStyle);
      if (remoteManagedRunRoot !== undefined) {
        await ensureRemotePrivateDirectory(selectedFiles, remoteManagedRunRoot, selectedAuthority.pathStyle);
      }
      await refreshRuntimeFiles(
        selectedFiles,
        spec.env,
        pathMap,
        previous?.authority.runtimeGeneration
      );
      const bridgeOptions: OpenRemoteBrokerBridgeOptions = {
        processes: selectedAuthority.processes,
        forwarding: selectedAuthority.forwarding,
        files: selectedAuthority.files,
        controlCwd,
        managedRoot,
        sourcePath,
        nodeExecutable: remoteNodeExecutable,
        pathStyle: selectedAuthority.pathStyle,
        identity,
        launchHash,
        candidateProcessLaunchHash,
        trustedRunnerScriptSha256: trustedRunnerDigest,
        compatibilityHash,
        targetId,
        routeIdentity,
        recoveryIdentity,
        spawnIdentity,
        runtimeGeneration,
        command,
        args: rewrittenArgs,
        cwd: canonicalWorkspace,
        env: remoteEnvironment,
        remoteRuntime,
        localDescriptor: spec.env["JOKO_PI_MCP_DESCRIPTOR_FILE"],
        localEnvironment: spec.env,
        pathMap,
        authorityStore: this.#authorityStore,
        ...(signal === undefined ? {} : { signal }),
        ...(assertBeforeStartup === undefined ? {} : { assertBeforeStartup: effectAuthority.assertCurrent }),
        ...(currentNativeAuthReservationToken === undefined ? {} : { currentNativeAuthReservationToken }),
        ...(previous === undefined ? {} : { previousAuthority: previous })
      };
      try {
        return await openRemoteBrokerBridge(bridgeOptions);
      } catch (error) {
        if (
          reconnectAttestation !== undefined || !(error instanceof RemoteAuthorityRejectedError) ||
          error.authorityVerified !== true || previous === undefined
        ) throw error;
        if (error.reason === "launch_mismatch") {
          effectAuthority.assertCurrent();
          await requestRemoteBrokerKill({
            processes: selectedAuthority.processes,
            sourcePath,
            managedRoot,
            nodeExecutable: remoteNodeExecutable,
            pathStyle: selectedAuthority.pathStyle,
            controlCwd,
            identity,
            signal: "SIGKILL",
            authority: previous.authority
          });
        } else if (error.reason !== "child_absent") throw error;
        await this.#authorityStore.remove(identity);
        await stageRemoteRuntime(effectAuthority, binding, stagingPlans);
        await refreshRuntimeFiles(selectedFiles, spec.env, pathMap);
        const { previousAuthority: _previousAuthority, ...freshBridgeOptions } = bridgeOptions;
        return openRemoteBrokerBridge(freshBridgeOptions);
      }
    };
    const initialAttachment = await openAttachment(initialAuthority, assertStartupCurrent);
    // Reattachment requires the attested child and never stages a replacement.
    // Release launch bytes once the initial child has been accepted.
    stagingPlans.length = 0;
    return new MappedRemotePiProcess({
      initialAttachment,
      materializeFreshSession: async (session, signal) => {
        const path = relative(localSessionRoot, session.opaqueRef);
        if (!session.nativeSessionId || !canMirrorRemoteEntry(path) || !path.endsWith(".jsonl")
          || path !== basename(session.opaqueRef) || session.generation !== runtimeGeneration) {
          throw new Error("Remote Pi returned an invalid fresh Session identity.");
        }
        const content = Buffer.from(JSON.stringify({ type: "session", version: 3, id: session.nativeSessionId,
          timestamp: new Date().toISOString(), cwd: canonicalWorkspace }) + "\n");
        this.#assertNavigationTarget(targetId, binding);
        await remoteSessionRequest(startupAuthority, binding, { action: "materialize", root: remoteSessions,
          path: targetPaths.join(remoteSessions, path), cwd: canonicalWorkspace, nativeSessionId: session.nativeSessionId,
          content: content.toString("base64") }, signal);
        this.#assertNavigationTarget(targetId, binding);
        startupAuthority.assertCurrent();
      },
      reattach: async signal => {
        const assertTargetCurrent = () => {
          signal.throwIfAborted();
          try {
            this.#assertNavigationTarget(targetId, binding);
            if (!this.#store.getTarget(targetId).descriptor.managed) throw new Error("The Target lost its managed runtime.");
          }
          catch { throw new RemotePiReattachmentDenied("The original Remote Pi Target is unavailable."); }
        };
        assertTargetCurrent();
        const next = await this.#remoteExecution.workspace(binding, signal);
        try {
          return { attachment: await openAttachment(next, assertTargetCurrent, initialAttachment.authority.attestation, signal) };
        } catch (error) {
          if (error instanceof RemoteAuthorityRejectedError && error.authorityVerified && error.reason === "child_absent") {
            assertTargetCurrent(); next.assertCurrent();
            return { childAbsentFiles: next.files };
          }
          throw error;
        }
      },
      localSessionRoot: resolve(localSessionRoot),
      localRuntime: resolve(localRuntime),
      remoteSessionRoot: remoteSessions,
      remoteRuntime,
      pathMap
    });
  }
}

function fencePiStartup(authority: RemoteWorkspaceAuthority, assertStartupCurrent?: () => void, signal?: AbortSignal): RemoteWorkspaceAuthority {
  if (assertStartupCurrent === undefined) return authority;
  const files = authority.files;
  const assertCurrent = (): void => { assertStartupCurrent(); authority.assertCurrent(); };
  return {
    ...authority,
    assertCurrent,
    files: {
      realpath: (path, operation) => files.realpath(path, operation ?? signal),
      stat: (path, operation) => files.stat(path, operation ?? signal),
      list: (path, operation) => files.list(path, operation ?? signal),
      read: request => files.read(request.signal || !signal ? request : { ...request, signal }),
      async write(request) { assertCurrent(); await files.write(request.signal || !signal ? request : { ...request, signal }); },
      async mkdir(path, options) { assertCurrent(); await files.mkdir(path, options?.signal || !signal ? options : { ...options, signal }); },
      async rename(source, destination, operation) { assertCurrent(); await files.rename(source, destination, operation ?? signal); },
      async remove(path, options) { assertCurrent(); await files.remove(path, options?.signal || !signal ? options : { ...options, signal }); }
    },
    processes: { async open(request) { assertCurrent(); return authority.processes.open(request.signal || !signal ? request : { ...request, signal }); } }
  };
}

type NativeTrashCandidate = Parameters<PiManagedDurableStore["finalizeDeletion"]>[0]["nativeSession"];

class RemotePiManagedDurableStore implements PiManagedDurableStore {
  readonly #scope: RemoteManagedStoreScope;
  readonly #remoteExecution: Pick<RemoteExecutionRouter, "workspace">;
  readonly #authorityStore: RemotePiAuthorityStore;
  readonly #assertTargetCurrent: () => void;
  readonly #generation: number;
  readonly #lifetime = new AbortController();
  readonly #requests = new Set<Promise<unknown>>();

  constructor(options: {
    readonly scope: RemoteManagedStoreScope;
    readonly remoteExecution: Pick<RemoteExecutionRouter, "workspace">;
    readonly authorityStore: RemotePiAuthorityStore;
    readonly assertTargetCurrent: () => void;
    readonly generation: number;
  }) {
    this.#scope = options.scope;
    this.#remoteExecution = options.remoteExecution;
    this.#authorityStore = options.authorityStore;
    this.#assertTargetCurrent = options.assertTargetCurrent;
    this.#generation = options.generation;
  }

  async scan(input: Parameters<PiManagedDurableStore["scan"]>[0]) {
    this.#assertSession(input.sessionId, input.sessionKey);
    if (!Number.isSafeInteger(input.limitBytes) || input.limitBytes < 1 || input.limitBytes > 1024 * 1024) {
      throw new Error("Remote managed durable store scan limit is invalid.");
    }
    const taskId = input.taskId === undefined ? undefined : exactBoundedText(input.taskId, 256, "managed task identity");
    const request = {
      operation: "scan",
      sessionId: input.sessionId,
      sessionKey: input.sessionKey,
      limitBytes: input.limitBytes,
      ...(taskId === undefined ? {} : { taskId })
    };
    const afterRevision = input.afterRevision === undefined
      ? undefined : exactDigest(input.afterRevision, "managed store revision");
    const first = parseRemoteManagedScanPage(await this.#request({
      ...request, ...(afterRevision === undefined ? {} : { afterRevision })
    }), afterRevision);
    const { revision, unchanged, retryAfterMs } = first;
    const runs = [...first.runs];
    let page = first.nextPage;
    if (page !== undefined) {
      const scanId = page.scanId;
      let bytes = Buffer.byteLength(JSON.stringify(runs)) - 1;
      for (let index = 1; page !== undefined; index += 1) {
        if (page.scanId !== scanId || page.index !== index || index >= 256) {
          throw new Error("Remote managed durable store scan crossed its page fence.");
        }
        const next = parseRemoteManagedScanPage(await this.#request({ ...request, page }));
        bytes += Buffer.byteLength(JSON.stringify(next.runs)) - 1;
        if (next.revision !== revision || next.retryAfterMs !== retryAfterMs || next.runs.length === 0
          || runs.length + next.runs.length > 256 || bytes > REMOTE_PI_MANAGED_SCAN_LIMIT_BYTES) {
          throw new Error("Remote managed durable store scan page crossed its revision or size fence.");
        }
        runs.push(...next.runs);
        page = next.nextPage;
      }
      const digest = createHash("sha256").update(JSON.stringify([
        input.sessionId, ...runs.map((run) => [run.runId, run.revision])
      ])).digest("hex");
      if (digest !== revision || runs.some((run, index) => index > 0 && runs[index - 1]!.runId >= run.runId)) {
        throw new Error("Remote managed durable store scan pages do not form the attested snapshot.");
      }
    }
    return {
      revision,
      unchanged,
      retryAfterMs,
      runs: taskId === undefined ? runs : runs.filter((run) => run.config["taskId"] === taskId)
    };
  }

  async readTail(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly runnerInstanceId: string;
    readonly artifactRevision: string;
    readonly pathKind: "transcript" | "result";
    readonly offset: number;
    readonly maxBytes: number;
  }): Promise<{
    readonly artifactRevision: string;
    readonly offset: number;
    readonly nextOffset: number;
    readonly eof: boolean;
    readonly content: Uint8Array;
  }> {
    this.#assertSession(input.sessionId);
    const runId = exactUuid(input.runId, "managed run identity");
    const runnerInstanceId = exactUuid(input.runnerInstanceId, "managed runner identity");
    const artifactRevision = exactDigest(input.artifactRevision, "managed artifact revision");
    const offset = nonnegativeSafeInteger(input.offset, "managed tail offset");
    if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes < 1 || input.maxBytes > 256 * 1024) {
      throw new Error("Remote managed durable store tail limit is invalid.");
    }
    if (input.pathKind !== "transcript" && input.pathKind !== "result") {
      throw new Error("Remote managed durable store tail kind is invalid.");
    }
    const response = await this.#request({
      operation: "read-tail",
      sessionId: input.sessionId,
      runId,
      runnerInstanceId,
      artifactRevision,
      pathKind: input.pathKind,
      offset,
      maxBytes: input.maxBytes
    });
    assertExactKeys(response, [
      "ok", "authorityVerified", "artifactRevision", "offset", "nextOffset", "eof", "content"
    ]);
    const acceptedOffset = nonnegativeSafeInteger(response["offset"], "managed tail response offset");
    const nextOffset = nonnegativeSafeInteger(response["nextOffset"], "managed tail next offset");
    if (
      response["ok"] !== true || response["authorityVerified"] !== true ||
      response["eof"] !== true && response["eof"] !== false ||
      acceptedOffset !== offset || nextOffset < acceptedOffset || typeof response["content"] !== "string"
    ) throw new Error("Remote managed durable store tail response failed its schema fence.");
    const content = decodeExactBase64(response["content"], input.maxBytes);
    if (nextOffset !== acceptedOffset + content.byteLength) {
      throw new Error("Remote managed durable store tail response crossed its byte cursor fence.");
    }
    const returnedRevision = exactDigest(response["artifactRevision"], "managed tail artifact revision");
    if (returnedRevision !== artifactRevision) {
      throw new Error("Remote managed durable store tail crossed its artifact snapshot fence.");
    }
    return {
      artifactRevision: returnedRevision,
      offset: acceptedOffset,
      nextOffset,
      eof: response["eof"],
      content
    };
  }

  async writeControl(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly runnerInstanceId: string;
    readonly launchToken: string;
    readonly runnerScriptSha256: string;
    readonly expectedControlRevision: string;
    readonly kind: "control" | "approval";
    readonly value: Readonly<Record<string, unknown>>;
  }): Promise<{ readonly controlRevision: string; readonly receipt: string }> {
    this.#assertSession(input.sessionId);
    if (input.kind !== "control" && input.kind !== "approval") {
      throw new Error("Remote managed durable store control kind is invalid.");
    }
    const maximumBytes = input.kind === "approval" ? MANAGED_SUBAGENT_POLICY_APPROVAL_LIMITS.controlFileBytes : 64 * 1024;
    if (!isPlainRecord(input.value) || Buffer.byteLength(JSON.stringify(input.value), "utf8") > maximumBytes) {
      throw new Error("Remote managed durable store control value is invalid.");
    }
    const response = await this.#request({
      operation: "write-control",
      sessionId: input.sessionId,
      runId: exactUuid(input.runId, "managed run identity"),
      runnerInstanceId: exactUuid(input.runnerInstanceId, "managed runner identity"),
      launchToken: exactUuid(input.launchToken, "managed launch token"),
      runnerScriptSha256: exactDigest(input.runnerScriptSha256, "managed runner script hash"),
      expectedControlRevision: exactDigest(input.expectedControlRevision, "managed control revision"),
      kind: input.kind,
      value: input.value
    });
    assertExactKeys(response, ["ok", "authorityVerified", "controlRevision", "receipt"]);
    if (response["ok"] !== true || response["authorityVerified"] !== true) {
      throw new Error("Remote managed durable store control was rejected.");
    }
    return {
      controlRevision: exactDigest(response["controlRevision"], "managed control revision"),
      receipt: exactDigest(response["receipt"], "managed control receipt")
    };
  }

  async writeRuntimeControl(input: Parameters<PiManagedDurableStore["writeRuntimeControl"]>[0]): Promise<boolean> {
    this.#assertSession(input.sessionId);
    const response = await this.#request({
      operation: "write-runtime-control",
      sessionId: input.sessionId,
      runId: exactUuid(input.runId, "managed run identity"),
      runnerInstanceId: exactUuid(input.runnerInstanceId, "managed runner identity"),
      launchToken: exactUuid(input.launchToken, "managed launch token"),
      runnerScriptSha256: exactDigest(input.runnerScriptSha256, "managed runner script hash"),
      control: input.control
    });
    assertExactKeys(response, ["ok", "authorityVerified", "updated"]);
    if (response["ok"] !== true || response["authorityVerified"] !== true || typeof response["updated"] !== "boolean") {
      throw new Error("Remote managed Subagent runtime control response failed its schema fence.");
    }
    return response["updated"];
  }

  async stopAndRemoveSession(input: {
    readonly sessionId: string;
    readonly sessionKey: string;
    readonly timeoutMs: number;
  }): Promise<
    | { readonly terminalRunIds: readonly string[]; readonly removed: false }
    | {
      readonly terminalRunIds: readonly string[];
      readonly removed: true;
      readonly deletionReceipt: string;
    }
  > {
    this.#assertSession(input.sessionId, input.sessionKey);
    if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 10_000) {
      throw new Error("Remote managed durable store stop timeout is invalid.");
    }
    const retained = await this.#authorityStore.read(this.#scope.identity, this.#scope);
    if (retained?.deletion !== undefined) {
      return {
        terminalRunIds: [],
        removed: true,
        deletionReceipt: retained.deletion.receipt
      };
    }
    const response = await this.#request({
      operation: "stop-remove-session",
      sessionId: input.sessionId,
      sessionKey: input.sessionKey,
      timeoutMs: input.timeoutMs
    });
    assertExactKeys(response, [
      "ok", "authorityVerified", "terminalRunIds", "removed",
      ...(response["deletionReceipt"] === undefined ? [] : ["deletionReceipt"])
    ]);
    if (
      response["ok"] !== true || response["authorityVerified"] !== true ||
      !Array.isArray(response["terminalRunIds"]) ||
      response["terminalRunIds"].length > 256 || typeof response["removed"] !== "boolean"
    ) throw new Error("Remote managed durable store stop response failed its schema fence.");
    const terminalRunIds = response["terminalRunIds"]
      .map((value) => exactUuid(value, "terminal managed run identity"));
    if (response["removed"] === false) {
      if (response["deletionReceipt"] !== undefined) {
        throw new Error("Remote managed durable store returned a premature deletion receipt.");
      }
      return { terminalRunIds, removed: false };
    }
    return {
      terminalRunIds,
      removed: true,
      deletionReceipt: exactDigest(response["deletionReceipt"], "managed deletion receipt")
    };
  }

  async finalizeDeletion(input: Parameters<PiManagedDurableStore["finalizeDeletion"]>[0]): Promise<void> {
    this.#assertSession(input.sessionId, input.sessionKey);
    const deletionReceipt = exactDigest(input.deletionReceipt, "managed deletion receipt");
    const native = input.nativeSession;
    if (native && (!canMirrorRemoteEntry(native.fileName) || !native.fileName.endsWith(".jsonl")
      || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(native.nativeSessionId)
      || !/^[a-f0-9]{64}$/u.test(native.sha256) || !/^[a-f0-9]{64}$/u.test(native.recoveryKey))) {
      throw new Error("Remote native Session deletion has no exact file identity.");
    }
    await this.#request({
      operation: "finalize-deletion",
      sessionId: input.sessionId,
      sessionKey: input.sessionKey,
      deletionReceipt
    }, native && { ...native });
  }

  async dispose(): Promise<void> {
    this.#lifetime.abort(new Error("Remote managed durable store is retired."));
    await Promise.allSettled([...this.#requests]);
  }

  #assertSession(sessionId: string, sessionKey?: string): void {
    if (sessionId !== this.#scope.sessionId) {
      throw new Error("Remote managed durable store crossed its Session identity fence.");
    }
    if (sessionKey !== undefined && sessionKey !== managedSessionKey(sessionId)) {
      throw new Error("Remote managed durable store Session key is invalid.");
    }
  }

  async #request(operation: Readonly<Record<string, unknown>>, native?: NativeTrashCandidate): Promise<Record<string, unknown>> {
    const request = this.#performRequest(operation, native);
    this.#requests.add(request);
    try { return await request; }
    finally { this.#requests.delete(request); }
  }

  async #performRequest(operation: Readonly<Record<string, unknown>>, native?: NativeTrashCandidate): Promise<Record<string, unknown>> {
    const signal = this.#lifetime.signal;
    const assertTargetCurrent = (): void => { signal.throwIfAborted(); this.#assertTargetCurrent(); };
    assertTargetCurrent();
    const executionAuthority = fencePiStartup(await this.#remoteExecution.workspace(this.#scope.binding, signal), assertTargetCurrent);
    executionAuthority.assertCurrent();
    const targetPaths = remotePlatformPaths(executionAuthority.pathStyle);
    const files = executionAuthority.files;
    const processes = executionAuthority.processes;
    const home = await files.realpath(".", signal);
    const canonicalWorkspace = await files.realpath(this.#scope.binding.workspaceRoot, signal);
    if (canonicalWorkspace !== this.#scope.binding.workspaceRoot) {
      throw new Error("Remote managed durable store workspace root is not canonical.");
    }
    if ((await files.stat(canonicalWorkspace, signal)).kind !== "directory") {
      throw new Error("Remote managed durable store workspace root is not a directory.");
    }
    const controlCwd = this.#scope.binding.kind === "device_peer" ? canonicalWorkspace : home;
    const managedRoot = targetPaths.join(home, ".joko", "pi-broker");
    const authority = await this.#authorityStore.read(this.#scope.identity, this.#scope);
    if (authority === undefined || authority.authority.trustedRunnerScriptSha256 === "0".repeat(64)) {
      throw new Error("Remote managed durable store authority is unavailable.");
    }
    if (authority.authority.runtimeGeneration > this.#generation) {
      throw new Error("Remote managed durable store crossed its runtime generation fence.");
    }
    if (authority.deletion !== undefined && operation["operation"] !== "finalize-deletion") {
      throw new Error("Remote managed durable store is finalized for deletion.");
    }
    if (authority.deletion !== undefined && authority.deletion.receipt !== operation["deletionReceipt"]) {
      throw new Error("Remote managed durable store deletion receipt crossed its local fence.");
    }
    const sourcePath = targetPaths.join(managedRoot, `broker-${REMOTE_PI_BROKER_SOURCE_SHA256}.mjs`);
    const body = Buffer.from(`${JSON.stringify({
      action: "managed-store",
      version: REMOTE_PI_BROKER_PROTOCOL_VERSION,
      format: 1,
      identity: this.#scope.identity,
      authority: authority.authority,
      ...operation
    })}\n`, "utf8");
    if (body.byteLength > MAXIMUM_BROKER_BOOTSTRAP_BYTES) {
      throw new Error("Remote managed durable store request exceeded its safety limit.");
    }
    executionAuthority.assertCurrent();
    await provisionRemoteBroker(files, managedRoot, executionAuthority.pathStyle);
    const request = await processes.open({
      executable: remoteNodeExecutableFor(this.#scope.binding),
      args: [sourcePath, "store", managedRoot],
      cwd: controlCwd,
      env: { JOKO_REMOTE_BROKER_SOURCE_HASH: REMOTE_PI_BROKER_SOURCE_SHA256 },
      signal
    });
    const exited = waitForRemoteProcessExit(request, BROKER_KILL_TIMEOUT_MS);
    const responseLifetime = new AbortController();
    const completion = Promise.all([exited, readBoundedRemoteControlOutput(request, BROKER_KILL_TIMEOUT_MS, responseLifetime.signal)]);
    const stopRequest = (): void => {
      responseLifetime.abort();
      if (request.exitCode !== null || request.signalCode !== null) return;
      try { request.kill("SIGKILL"); } catch { /* The same process may already be closing. */ }
    };
    request.stderr.resume();
    signal.addEventListener("abort", stopRequest, { once: true });
    try {
      executionAuthority.assertCurrent();
      request.stdin.end(body);
      const [exit, output] = await completion;
      executionAuthority.assertCurrent();
      if (exit.code !== 0) throw new Error("Remote managed durable store control request was rejected.");
      let value: unknown;
      try { value = JSON.parse(output.toString("utf8")) as unknown; }
      catch { throw new Error("Remote managed durable store response is malformed."); }
      if (!isPlainRecord(value)) throw new Error("Remote managed durable store response failed its schema fence.");
      if (operation["operation"] === "finalize-deletion") {
        const deletionReceipt = exactDigest(operation["deletionReceipt"], "managed deletion receipt");
        assertExactKeys(value, ["ok", "authorityVerified", "finalized", "deletionReceipt"]);
        if (value["ok"] !== true || value["authorityVerified"] !== true || value["finalized"] !== true
            || exactDigest(value["deletionReceipt"], "managed finalized deletion receipt") !== deletionReceipt) {
          throw new Error("Remote managed durable store deletion finalization was rejected.");
        }
        if (native) {
          // The authenticated broker confirms this exact Session's deletion
          // receipt first. Resolve the file only inside that Target's root.
          const root = targetPaths.join(home, ".joko", "sessions", stableIdentity(this.#scope.targetId, this.#scope.routeIdentity));
          executionAuthority.assertCurrent();
          const path = targetPaths.join(root, native.fileName);
          await remoteSessionRequest(executionAuthority, this.#scope.binding, {
            action: "trash", root, path, cwd: canonicalWorkspace,
            nativeSessionId: native.nativeSessionId, recoveryKey: native.recoveryKey, sha256: native.sha256
          }, signal);
          // A sibling may have already read the old JSONL during its own
          // synchronization. Finish those writes before moving the local copy.
          await Promise.allSettled(sessionMirrorWrites.get(mirrorKey(path)) ?? []);
          executionAuthority.assertCurrent();
        }
        await this.#authorityStore.markDeletion(this.#scope.identity, deletionReceipt, authority.authority.attestation, executionAuthority.assertCurrent);
      }
      return value;
    } catch (error) {
      stopRequest();
      await Promise.allSettled([exited, completion]);
      throw error;
    } finally {
      signal.removeEventListener("abort", stopRequest);
    }
  }
}

interface RemoteBrokerBootstrap {
  readonly action: "ensure";
  readonly version: number;
  readonly identity: string;
  readonly launchHash: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly currentNativeAuthReservationToken?: string;
  readonly runtimeRoot: string;
  readonly outputCursor?: number;
  readonly authority?: RemoteAuthorityRequest;
  readonly relay?: {
    readonly port: number;
    readonly descriptorPath: string;
    readonly descriptor: Readonly<Record<string, unknown>>;
  };
}

interface RemoteBridgeAttachment {
  readonly process: RemoteProcessHandle;
  readonly processes: RemoteProcessTransportPort;
  readonly files: RemoteFileTransportPort;
  readonly watchers: readonly RuntimeWatcher[];
  readonly reverseForward?: RemoteReverseForwardHandle;
  readonly brokerSourcePath: string;
  readonly brokerRoot: string;
  readonly controlCwd: string;
  readonly nodeExecutable: string;
  readonly pathStyle: "posix" | "win32";
  readonly identity: string;
  readonly terminalFence: string;
  readonly authority: RemoteAuthorityEnvelope;
  readonly state?: RemoteAuthorityState;
  readonly persistOutputCursor?: (sequence: number) => Promise<void>;
}

interface OpenRemoteBrokerBridgeOptions {
  readonly processes: RemoteProcessTransportPort;
  readonly forwarding?: RemoteForwardingTransportPort;
  readonly files: RemoteFileTransportPort;
  readonly controlCwd: string;
  readonly managedRoot: string;
  readonly sourcePath: string;
  readonly nodeExecutable: string;
  readonly pathStyle: "posix" | "win32";
  readonly identity: string;
  readonly launchHash: string;
  readonly candidateProcessLaunchHash: string;
  readonly trustedRunnerScriptSha256: string;
  readonly compatibilityHash: string;
  readonly targetId: string;
  readonly routeIdentity: string;
  readonly recoveryIdentity: string;
  readonly spawnIdentity: string;
  readonly runtimeGeneration: number;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly remoteRuntime: string;
  readonly localDescriptor?: string;
  readonly localEnvironment: Readonly<NodeJS.ProcessEnv>;
  readonly pathMap: ReadonlyMap<string, string>;
  readonly authorityStore: RemotePiAuthorityStore;
  readonly currentNativeAuthReservationToken?: string;
  readonly previousAuthority?: RemoteAuthorityRecord;
  readonly assertBeforeStartup?: () => void;
  readonly signal?: AbortSignal;
}

async function openRemoteBrokerBridge(options: OpenRemoteBrokerBridgeOptions): Promise<RemoteBridgeAttachment> {
  const processes = options.processes;
  let reverseForward: RemoteReverseForwardHandle | undefined;
  let remoteProcess: RemoteProcessHandle | undefined;
  let relay: RemoteBrokerBootstrap["relay"];
  try {
    if (options.localDescriptor !== undefined) {
      if (options.forwarding === undefined) {
        throw new Error("Remote Pi requires loopback TCP forwarding for its managed tool bridge.");
      }
      const descriptor = JSON.parse(await readFile(options.localDescriptor, "utf8")) as Record<string, unknown>;
      const endpoint = new URL(String(descriptor["endpoint"] ?? ""));
      if (!isLoopback(endpoint.hostname) || (endpoint.protocol !== "http:" && endpoint.protocol !== "https:")) {
        throw new Error("Managed tool bridge must use a service-node loopback endpoint.");
      }
      const localPort = Number(endpoint.port || (endpoint.protocol === "https:" ? 443 : 80));
      options.assertBeforeStartup?.();
      reverseForward = await options.forwarding.listen({
        localDestinationHost: normalizeLoopback(endpoint.hostname),
        localDestinationPort: localPort,
        ...(options.signal === undefined ? {} : { signal: options.signal })
      });
      endpoint.hostname = reverseForward.remoteHost === "::1" ? "[::1]" : reverseForward.remoteHost;
      endpoint.port = String(reverseForward.remotePort);
      descriptor["endpoint"] = endpoint.toString();
      const nativeAuthLease = descriptor["nativeAuthLease"];
      if (nativeAuthLease !== undefined) {
        if (nativeAuthLease === null || typeof nativeAuthLease !== "object" || Array.isArray(nativeAuthLease)) {
          throw new Error("Managed native auth lease descriptor is invalid.");
        }
        const nativeEndpoint = new URL(String((nativeAuthLease as Record<string, unknown>)["endpoint"] ?? ""));
        if (
          nativeEndpoint.protocol !== endpoint.protocol || !isLoopback(nativeEndpoint.hostname)
          || Number(nativeEndpoint.port || (nativeEndpoint.protocol === "https:" ? 443 : 80)) !== localPort
        ) throw new Error("Managed native auth lease must share the service-node loopback bridge.");
        nativeEndpoint.hostname = reverseForward.remoteHost === "::1" ? "[::1]" : reverseForward.remoteHost;
        nativeEndpoint.port = String(reverseForward.remotePort);
        (nativeAuthLease as Record<string, unknown>)["endpoint"] = nativeEndpoint.toString();
      }
      relay = {
        port: reverseForward.remotePort,
        descriptorPath: rewriteLocalPath(options.localDescriptor, options.pathMap),
        descriptor
      };
    }

    const terminalFence = randomUUID();
    options.assertBeforeStartup?.();
    remoteProcess = await processes.open({
      executable: options.nodeExecutable,
      args: [
        options.sourcePath,
        "bridge",
        options.managedRoot,
        options.identity,
        options.launchHash,
        terminalFence
      ],
      cwd: options.controlCwd,
      env: { JOKO_REMOTE_BROKER_SOURCE_HASH: REMOTE_PI_BROKER_SOURCE_SHA256 },
      ...(options.signal === undefined ? {} : { signal: options.signal })
    });
    const bridgeFailure = new AbortController();
    watchRemoteProcessErrors(remoteProcess, () => bridgeFailure.abort(new Error("Remote Pi authority handshake transport failed.")));
    const handshake = options.signal ? AbortSignal.any([bridgeFailure.signal, options.signal]) : bridgeFailure.signal;
    const bootstrap: RemoteBrokerBootstrap = {
      action: "ensure",
      version: REMOTE_PI_BROKER_PROTOCOL_VERSION,
      identity: options.identity,
      launchHash: options.launchHash,
      executable: options.command,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      ...(options.currentNativeAuthReservationToken === undefined ? {} : {
        currentNativeAuthReservationToken: options.currentNativeAuthReservationToken
      }),
      runtimeRoot: options.remoteRuntime,
      outputCursor: options.previousAuthority?.outputCursor ?? 0,
      authority: {
        format: 1,
        targetId: options.targetId,
        routeIdentity: options.routeIdentity,
        recoveryIdentity: options.recoveryIdentity,
        spawnIdentity: options.spawnIdentity,
        runtimeGeneration: options.runtimeGeneration,
        compatibilityHash: options.compatibilityHash,
        candidateProcessLaunchHash: options.candidateProcessLaunchHash,
        trustedRunnerScriptSha256: options.trustedRunnerScriptSha256,
        ...(options.previousAuthority === undefined ? {} : {
          recovery: options.previousAuthority.authority
        })
      },
      ...(relay === undefined ? {} : { relay })
    };
    const bootstrapLine = Buffer.from(`${JSON.stringify(bootstrap)}\n`, "utf8");
    if (bootstrapLine.byteLength > MAXIMUM_BROKER_BOOTSTRAP_BYTES) {
      remoteProcess.kill("SIGKILL");
      throw new Error("Remote Pi launch configuration exceeded its bounded broker envelope.");
    }
    options.assertBeforeStartup?.();
    remoteProcess.stdin.write(bootstrapLine);
    const control = await readRemoteAuthorityControl(remoteProcess.stdout, handshake);
    if (!control.ok) {
      throw new RemoteAuthorityRejectedError(control.authorityVerified, control.reason);
    }
    const authority = control.authority;
    const state = control.state;
    assertAuthorityMatchesRequest(authority, options);
    const authorityDigest = createHash("sha256").update(JSON.stringify(authority)).digest("hex");
    if (state.authorityDigest !== authorityDigest) {
      throw new Error("Remote Pi authority control did not bind its returned envelope.");
    }
    options.assertBeforeStartup?.();
    await options.authorityStore.write(options.identity, {
      format: 1,
      authority,
      outputCursor: state.outputAcknowledged,
      updatedAt: Date.now()
    });
    handshake.throwIfAborted();
    if (state.authorityCommitRequired) {
      const commit = Buffer.from(JSON.stringify({
        format: 1,
        identity: authority.identity,
        epoch: authority.epoch,
        authorityDigest,
        attestation: authority.attestation
      }), "utf8");
      await writeStreamChunk(
        remoteProcess.stdin,
        encodeRemoteControlFrame(REMOTE_FRAME_AUTHORITY_COMMIT, commit)
      );
      const acknowledgement = parseRemoteAuthorityCommitAcknowledgement(
        await readRemoteControlFrame(remoteProcess.stdout, REMOTE_FRAME_AUTHORITY_COMMIT_ACK, handshake)
      );
      if (
        acknowledgement.epoch !== authority.epoch ||
        acknowledgement.authorityDigest !== authorityDigest
      ) throw new Error("Remote Pi authority commit acknowledgement crossed its envelope fence.");
    }
    options.assertBeforeStartup?.();
    return {
      process: remoteProcess,
      processes,
      files: options.files,
      watchers: watchRuntimeFiles(
        options.files,
        options.localEnvironment,
        options.pathMap,
        authority.runtimeGeneration
      ),
      ...(reverseForward === undefined ? {} : { reverseForward }),
      brokerSourcePath: options.sourcePath,
      brokerRoot: options.managedRoot,
      controlCwd: options.controlCwd,
      nodeExecutable: options.nodeExecutable,
      pathStyle: options.pathStyle,
      identity: options.identity,
      terminalFence,
      authority,
      state,
      persistOutputCursor: (sequence: number) => options.authorityStore.updateOutputCursor(
        options.identity,
        sequence
      )
    };
  } catch (error) {
    try {
      remoteProcess?.kill("SIGKILL");
    } catch {
      // The bridge may already have closed after returning a control rejection.
    }
    await reverseForward?.close().catch(() => undefined);
    throw error;
  }
}

class RemoteAuthorityRejectedError extends Error {
  constructor(
    readonly authorityVerified: boolean,
    readonly reason: string
  ) {
    super(`Remote Pi recovery authority was rejected (${reason}).`);
    this.name = "RemoteAuthorityRejectedError";
  }
}

class RemoteOutputAcknowledgementLost extends Error {}
class RemotePiReattachmentDenied extends Error {}

async function readRemoteAuthorityControl(stream: Readable, signal: AbortSignal): Promise<RemoteAuthorityControl> {
  return parseRemoteAuthorityControl(await readRemoteControlFrame(stream, REMOTE_FRAME_AUTHORITY, signal));
}

async function readRemoteControlFrame(stream: Readable, expectedType: number, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  return new Promise<Buffer>((resolveControl, rejectControl) => {
    let pending = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => finish(new Error("Remote Pi authority handshake timed out.")), AUTHORITY_CONTROL_TIMEOUT_MS);
    timer.unref?.();
    const cleanup = (): void => {
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const finish = (error?: Error, value?: Buffer): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error !== undefined) rejectControl(error);
      else resolveControl(value!);
    };
    const onEnd = (): void => finish(new Error("Remote Pi authority handshake ended before its control frame."));
    const onError = (): void => finish(new Error("Remote Pi authority handshake stream failed."));
    const onAbort = (): void => finish(new Error("Remote Pi authority handshake was interrupted.", { cause: signal.reason }));
    const onData = (chunk: Buffer | string): void => {
      pending = Buffer.concat([pending, typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk]);
      if (pending.byteLength > MAXIMUM_AUTHORITY_BYTES + MAXIMUM_REMOTE_FRAME_BYTES + 10) {
        finish(new Error("Remote Pi authority control exceeded its safety limit."));
        return;
      }
      if (pending.byteLength < 5) return;
      const type = pending.readUInt8(0);
      const length = pending.readUInt32BE(1);
      if (type !== expectedType || length > MAXIMUM_AUTHORITY_BYTES) {
        finish(new Error("Remote Pi authority control frame is invalid."));
        return;
      }
      if (pending.byteLength < length + 5) return;
      const body = pending.subarray(5, length + 5);
      const remainder = pending.subarray(length + 5);
      stream.pause();
      cleanup();
      if (remainder.byteLength > 0) stream.unshift(remainder);
      finish(undefined, body);
    };
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) { onAbort(); return; }
    stream.resume();
  });
}

function parseRemoteAuthorityControl(body: Buffer): RemoteAuthorityControl {
  let value: unknown;
  try {
    value = JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    throw new Error("Remote Pi authority control is malformed.");
  }
  if (!isPlainRecord(value) || typeof value["ok"] !== "boolean") {
    throw new Error("Remote Pi authority control failed its schema fence.");
  }
  if (value["ok"] === false) {
    assertExactKeys(value, ["ok", "recoveryRejected", "authorityVerified", "reason"]);
    if (
      value["recoveryRejected"] !== true || typeof value["authorityVerified"] !== "boolean" ||
      typeof value["reason"] !== "string" || !/^[a-z][a-z0-9_]{0,63}$/u.test(value["reason"])
    ) throw new Error("Remote Pi authority rejection failed its schema fence.");
    return {
      ok: false,
      recoveryRejected: true,
      authorityVerified: value["authorityVerified"],
      reason: value["reason"]
    };
  }
  assertExactKeys(value, ["ok", "authority", "state"]);
  return {
    ok: true,
    authority: parseRemoteAuthorityEnvelope(value["authority"]),
    state: parseRemoteAuthorityState(value["state"])
  };
}

function parseRemoteAuthorityState(value: unknown): RemoteAuthorityState {
  if (!isPlainRecord(value)) throw new Error("Remote Pi authority state failed its schema fence.");
  assertExactKeys(value, [
    "inputAcknowledged",
    "outputAcknowledged",
    "outputSequence",
    "authorityCommitRequired",
    "authorityDigest",
    ...(value["recoveryOutputHighWater"] === undefined ? [] : ["recoveryOutputHighWater"])
  ]);
  const inputAcknowledged = safeSequence(value["inputAcknowledged"]);
  const outputAcknowledged = safeSequence(value["outputAcknowledged"]);
  const outputSequence = safeSequence(value["outputSequence"]);
  if (typeof value["authorityCommitRequired"] !== "boolean") {
    throw new Error("Remote Pi authority commit requirement failed its schema fence.");
  }
  const authorityCommitRequired = value["authorityCommitRequired"];
  const authorityDigest = exactDigest(value["authorityDigest"], "control authority digest");
  const recoveryOutputHighWater = value["recoveryOutputHighWater"] === undefined
    ? undefined
    : safeSequence(value["recoveryOutputHighWater"]);
  if (
    outputAcknowledged > outputSequence ||
    (recoveryOutputHighWater !== undefined && (
      recoveryOutputHighWater < outputAcknowledged || recoveryOutputHighWater > outputSequence
    ))
  ) throw new Error("Remote Pi authority state crossed its output fence.");
  return {
    inputAcknowledged,
    outputAcknowledged,
    outputSequence,
    authorityCommitRequired,
    authorityDigest,
    ...(recoveryOutputHighWater === undefined ? {} : { recoveryOutputHighWater })
  };
}

function parseRemoteAuthorityCommitAcknowledgement(body: Buffer): RemoteAuthorityCommitAcknowledgement {
  let value: unknown;
  try {
    value = JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    throw new Error("Remote Pi authority commit acknowledgement is malformed.");
  }
  if (!isPlainRecord(value)) {
    throw new Error("Remote Pi authority commit acknowledgement failed its schema fence.");
  }
  assertExactKeys(value, ["ok", "epoch", "authorityDigest"]);
  if (value["ok"] !== true) {
    throw new Error("Remote Pi authority commit acknowledgement was rejected.");
  }
  return {
    ok: true,
    epoch: positiveSafeInteger(value["epoch"], "committed authority epoch"),
    authorityDigest: exactDigest(value["authorityDigest"], "committed authority digest")
  };
}

function parseRemoteAuthorityEnvelope(value: unknown): RemoteAuthorityEnvelope {
  if (!isPlainRecord(value)) throw new Error("Remote Pi authority envelope failed its schema fence.");
  assertExactKeys(value, [
    "format", "targetId", "routeIdentity", "recoveryIdentity", "spawnIdentity", "runtimeGeneration",
    "compatibilityHash", "trustedRunnerScriptSha256", "identity", "launchHash", "childProcessLaunchHash", "pid",
    "processStartIdentity", "startedAt", "epoch", "issuedAt", "attestation"
  ]);
  if (value["format"] !== 1) throw new Error("Remote Pi authority envelope format is unsupported.");
  const issuedAt = positiveSafeInteger(value["issuedAt"], "issued time");
  const startedAt = positiveSafeInteger(value["startedAt"], "start time");
  const attestation = exactBoundedText(value["attestation"], 128, "attestation");
  if (!/^[a-f0-9]{64}$/u.test(attestation)) {
    throw new Error("Remote Pi authority attestation is invalid.");
  }
  // The broker binds the JSON bytes of authorityBody plus its attestation.
  // Preserve that field order when validating the control and saving recovery.
  return {
    format: 1,
    targetId: exactBoundedText(value["targetId"], 512, "target identity"),
    routeIdentity: exactBoundedText(value["routeIdentity"], 512, "remote route identity"),
    recoveryIdentity: exactDigest(value["recoveryIdentity"], "recovery identity"),
    spawnIdentity: exactDigest(value["spawnIdentity"], "spawn identity"),
    runtimeGeneration: nonnegativeSafeInteger(value["runtimeGeneration"], "runtime generation"),
    compatibilityHash: exactDigest(value["compatibilityHash"], "compatibility hash"),
    trustedRunnerScriptSha256: exactDigest(value["trustedRunnerScriptSha256"], "trusted runner script hash"),
    identity: exactShortIdentity(value["identity"]),
    launchHash: exactDigest(value["launchHash"], "launch hash"),
    childProcessLaunchHash: exactDigest(value["childProcessLaunchHash"], "child process launch hash"),
    pid: positiveSafeInteger(value["pid"], "process id"),
    processStartIdentity: exactDigest(value["processStartIdentity"], "process start identity"),
    startedAt,
    epoch: positiveSafeInteger(value["epoch"], "authority epoch"),
    issuedAt,
    attestation
  };
}

function assertAuthorityMatchesRequest(
  authority: RemoteAuthorityEnvelope,
  options: OpenRemoteBrokerBridgeOptions
): void {
  if (
    authority.targetId !== options.targetId || authority.routeIdentity !== options.routeIdentity ||
    authority.recoveryIdentity !== options.recoveryIdentity || authority.identity !== options.identity ||
    authority.spawnIdentity !== options.spawnIdentity || authority.runtimeGeneration !== options.runtimeGeneration ||
    authority.compatibilityHash !== options.compatibilityHash ||
    authority.trustedRunnerScriptSha256 !== options.trustedRunnerScriptSha256
  ) throw new Error("Remote Pi authority response crossed its requested identity scope.");
  const previous = options.previousAuthority?.authority;
  if (previous === undefined) {
    if (authority.childProcessLaunchHash !== options.candidateProcessLaunchHash) {
      throw new Error("Remote Pi authority response did not attest the spawned child launch.");
    }
    return;
  }
  if (
    authority.launchHash !== previous.launchHash || authority.pid !== previous.pid ||
    authority.processStartIdentity !== previous.processStartIdentity || authority.startedAt !== previous.startedAt ||
    authority.childProcessLaunchHash !== previous.childProcessLaunchHash ||
    authority.trustedRunnerScriptSha256 !== previous.trustedRunnerScriptSha256
  ) throw new Error("Remote Pi recovery changed the attested child identity.");
  if (options.runtimeGeneration === previous.runtimeGeneration) {
    if (authority.epoch !== previous.epoch || authority.attestation !== previous.attestation) {
      throw new Error("Remote Pi idempotent attachment changed its authority envelope.");
    }
  } else if (
    options.runtimeGeneration !== previous.runtimeGeneration + 1 || authority.epoch !== previous.epoch + 1
  ) {
    throw new Error("Remote Pi recovery crossed its generation or authority epoch fence.");
  }
}

interface RemoteBrokerKillOptions {
  readonly processes: RemoteProcessTransportPort;
  readonly sourcePath: string;
  readonly managedRoot: string;
  readonly nodeExecutable: string;
  readonly pathStyle: "posix" | "win32";
  readonly controlCwd: string;
  readonly identity: string;
  readonly signal: "SIGKILL" | "SIGTERM";
  readonly authority: RemoteAuthorityEnvelope;
}

async function requestRemoteBrokerKill(options: RemoteBrokerKillOptions): Promise<void> {
  const body = Buffer.from(`${JSON.stringify({
    action: "kill",
    version: REMOTE_PI_BROKER_PROTOCOL_VERSION,
    identity: options.identity,
    signal: options.signal,
    authority: options.authority
  })}\n`, "utf8");
  if (body.byteLength > MAXIMUM_AUTHORITY_BYTES) {
    throw new Error("Remote Pi broker kill authority exceeded its safety limit.");
  }
  const request = await options.processes.open({
    executable: options.nodeExecutable,
    args: [options.sourcePath, "kill", options.managedRoot],
    cwd: options.controlCwd,
    env: { JOKO_REMOTE_BROKER_SOURCE_HASH: REMOTE_PI_BROKER_SOURCE_SHA256 }
  });
  const completion = waitForRemoteProcessExit(request, BROKER_KILL_TIMEOUT_MS);
  try {
    request.stdout.resume();
    request.stderr.resume();
    request.stdin.end(body);
    const exit = await completion;
    if (exit.code !== 0) throw new Error("Remote Pi broker did not confirm the authority-fenced kill.");
  } catch (error) {
    if (request.exitCode === null && request.signalCode === null) {
      try { request.kill("SIGKILL"); } catch { /* The control process may already be closing. */ }
    }
    await completion.catch(() => undefined);
    throw error;
  }
}

async function waitForRemoteProcessExit(
  processHandle: RemoteProcessHandle,
  timeoutMs: number
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
  return new Promise((resolveExit, rejectExit) => {
    const timer = setTimeout(() => {
      cleanup();
      try { processHandle.kill("SIGKILL"); } catch { /* The control process is already unavailable. */ }
      rejectExit(new Error("Remote Pi broker control request timed out."));
    }, timeoutMs);
    timer.unref?.();
    const cleanup = (): void => {
      clearTimeout(timer);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup();
      resolveExit({ code, signal });
    };
    const onError = (): void => {
      cleanup();
      rejectExit(new Error("Remote Pi broker control request failed."));
    };
    watchRemoteProcessErrors(processHandle, onError);
    if (processHandle.exitCode !== null || processHandle.signalCode !== null) onExit(processHandle.exitCode, processHandle.signalCode);
    else processHandle.once("exit", onExit);
  });
}

function watchRemoteProcessErrors(processHandle: RemoteProcessHandle, onError: (error: Error) => void): void {
  processHandle.on("error", onError);
  for (const stream of [processHandle.stdin, processHandle.stdout, processHandle.stderr]) stream.on("error", onError);
}

async function resolveRemotePathPi(authority: RemoteWorkspaceAuthority, cwd: string): Promise<string> {
  const manifest: unknown = JSON.parse(await readFile(join(PUBLISHED_PI_PACKAGE_ROOT, "package.json"), "utf8"));
  if (!isPlainRecord(manifest) || typeof manifest["version"] !== "string") {
    throw new Error("The published Pi version is unavailable.");
  }
  authority.assertCurrent();
  const probe = await authority.processes.open({ executable: "node",
    args: ["--input-type=module", "--eval", REMOTE_PI_PATH_PROBE, "--", manifest["version"]], cwd, env: {} });
  const completion = waitForRemoteProcessExit(probe, BROKER_KILL_TIMEOUT_MS);
  const output = readBoundedRemoteControlOutput(probe, BROKER_KILL_TIMEOUT_MS);
  probe.stderr.resume();
  probe.stdin.end();
  const [exit, bytes] = await Promise.all([completion, output]);
  authority.assertCurrent();
  if (exit.code !== 0) throw new Error("The SSH account's pi command does not resolve to a compatible published npm launcher.");
  const entry = exactBoundedText(JSON.parse(bytes.toString("utf8")), 4_096, "remote Pi entrypoint");
  if (!remotePath.isAbsolute(entry) || remotePath.normalize(entry) !== entry || /[\r\n]/u.test(entry)
    || !entry.endsWith(`/node_modules/${PUBLISHED_PI_PACKAGE_NAME}/dist/bundle/cli.js`)) {
    throw new Error("The SSH account returned an invalid published Pi entrypoint.");
  }
  return entry;
}

async function readBoundedRemoteControlOutput(
  processHandle: RemoteProcessHandle,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<Buffer> {
  return new Promise<Buffer>((resolveOutput, rejectOutput) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      try { processHandle.kill("SIGKILL"); } catch { /* The request already closed. */ }
      finish(new Error("Remote managed durable store response timed out."));
    }, timeoutMs);
    timer.unref?.();
    const cleanup = (): void => {
      clearTimeout(timer);
      processHandle.stdout.off("data", onData);
      processHandle.stdout.off("end", onEnd);
      processHandle.stdout.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error !== undefined) rejectOutput(error);
      else resolveOutput(Buffer.concat(chunks, bytes));
    };
    const onData = (chunk: Buffer | string): void => {
      const accepted = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      bytes += accepted.byteLength;
      if (bytes > MAXIMUM_BROKER_BOOTSTRAP_BYTES) {
        try { processHandle.kill("SIGKILL"); } catch { /* The request already closed. */ }
        finish(new Error("Remote managed durable store response exceeded its safety limit."));
        return;
      }
      chunks.push(accepted);
    };
    const onEnd = (): void => finish();
    const onError = (): void => finish(new Error("Remote managed durable store response stream failed."));
    const onAbort = (): void => finish(new Error("Remote managed durable store response retired."));
    processHandle.stdout.on("data", onData);
    processHandle.stdout.once("end", onEnd);
    processHandle.stdout.once("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

class RemotePiAuthorityStore {
  readonly #root: string;
  #ready: Promise<void> | undefined;
  readonly #tails = new Map<string, Promise<void>>();

  constructor(root: string) {
    const normalized = resolve(root);
    if (!isAbsolute(root) || normalized !== root) {
      throw new Error("Remote Pi authority root must be a normalized absolute path.");
    }
    this.#root = normalized;
  }

  async read(identity: string, scope: RemoteAuthorityScope): Promise<RemoteAuthorityRecord | undefined> {
    return this.#exclusive(identity, async () => {
      const record = await this.#readUnlocked(identity);
      if (record === undefined) return undefined;
      if (
        record.deletion !== undefined && Date.now() >= record.deletion.finalizedAt &&
        Date.now() - record.deletion.finalizedAt > DELETION_TOMBSTONE_RETENTION_MS
      ) {
        await this.#removeUnlocked(identity);
        return undefined;
      }
      if (
        record.authority.targetId !== scope.targetId || record.authority.routeIdentity !== scope.routeIdentity ||
        record.authority.recoveryIdentity !== scope.recoveryIdentity || record.authority.identity !== identity
      ) throw new Error("Remote Pi authority metadata crossed its local identity scope.");
      return record;
    });
  }

  async write(identity: string, record: RemoteAuthorityRecord): Promise<void> {
    await this.#exclusive(identity, async () => this.#writeUnlocked(identity, record));
  }

  async updateOutputCursor(identity: string, outputCursor: number): Promise<void> {
    await this.#exclusive(identity, async () => {
      const current = await this.#readUnlocked(identity);
      if (current === undefined) throw new Error("Remote Pi authority metadata disappeared while acknowledging output.");
      if (current.deletion !== undefined) {
        throw new Error("Remote Pi authority output cursor cannot update a finalized deletion.");
      }
      if (outputCursor < current.outputCursor) {
        throw new Error("Remote Pi authority output cursor moved backwards.");
      }
      if (outputCursor === current.outputCursor) return;
      await this.#writeUnlocked(identity, { ...current, outputCursor, updatedAt: Date.now() });
    });
  }

  async markDeletion(identity: string, receipt: string, attestation: string, assertCurrent: () => void): Promise<void> {
    const acceptedReceipt = exactDigest(receipt, "managed deletion receipt");
    await this.#exclusive(identity, async () => {
      const current = await this.#readUnlocked(identity);
      if (current === undefined) {
        throw new Error("Remote Pi authority metadata disappeared while finalizing deletion.");
      }
      assertCurrent();
      if (current.authority.attestation !== attestation
          || (current.deletion !== undefined && current.deletion.receipt !== acceptedReceipt)) {
        throw new Error("Remote Pi authority deletion receipt crossed its local fence.");
      }
      if (current.deletion !== undefined) return;
      const finalizedAt = Date.now();
      await this.#writeUnlocked(identity, {
        ...current,
        updatedAt: finalizedAt,
        deletion: { format: 1, receipt: acceptedReceipt, finalizedAt }
      });
    });
  }

  async remove(identity: string): Promise<void> {
    await this.#exclusive(identity, async () => this.#removeUnlocked(identity));
  }

  async #removeUnlocked(identity: string): Promise<void> {
    await this.ensureReady();
    const path = this.#path(identity);
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info === undefined) return;
    await this.#assertSafeFile(path, info);
    await rm(path, { force: false });
  }

  ensureReady(): Promise<void> {
    // The first actual access owns initialization and its failure. Validation
    // that rejects an unused factory must not leave background filesystem work.
    return this.#ready ??= this.#initialize();
  }

  async #initialize(): Promise<void> {
    await mkdir(this.#root, { recursive: true, mode: 0o700 });
    await chmod(this.#root, 0o700);
    const info = await lstat(this.#root);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error("Remote Pi authority root is not a regular private directory.");
    }
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      throw new Error("Remote Pi authority root permissions are unsafe.");
    }
    const canonical = await realpath(this.#root);
    if (!sameLocalPath(canonical, this.#root)) {
      throw new Error("Remote Pi authority root contains a symbolic path component.");
    }
  }

  async #readUnlocked(identity: string): Promise<RemoteAuthorityRecord | undefined> {
    await this.ensureReady();
    const path = this.#path(identity);
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info === undefined) return undefined;
    await this.#assertSafeFile(path, info);
    if (info.size > MAXIMUM_AUTHORITY_BYTES) {
      throw new Error("Remote Pi authority metadata exceeded its safety limit.");
    }
    const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
    const handle = await open(path, fsConstants.O_RDONLY | noFollow);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== 1 || opened.size > MAXIMUM_AUTHORITY_BYTES) {
        throw new Error("Remote Pi authority metadata is not a bounded regular file.");
      }
      if (process.platform !== "win32" && (opened.mode & 0o077) !== 0) {
        throw new Error("Remote Pi authority metadata permissions are unsafe.");
      }
      assertStableLocalFile(info, opened);
      const pathAfterOpen = await lstat(path);
      await this.#assertSafeFile(path, pathAfterOpen);
      assertStableLocalFile(opened, pathAfterOpen);
      const content = await handle.readFile({ encoding: "utf8" });
      if (Buffer.byteLength(content, "utf8") > MAXIMUM_AUTHORITY_BYTES) {
        throw new Error("Remote Pi authority metadata exceeded its safety limit.");
      }
      const afterRead = await handle.stat();
      if (!afterRead.isFile() || afterRead.nlink !== 1) {
        throw new Error("Remote Pi authority metadata changed during validation.");
      }
      assertStableLocalFile(opened, afterRead);
      const pathAfterRead = await lstat(path);
      await this.#assertSafeFile(path, pathAfterRead);
      assertStableLocalFile(afterRead, pathAfterRead);
      return parseRemoteAuthorityRecord(content, identity);
    } finally {
      await handle.close();
    }
  }

  async #writeUnlocked(identity: string, record: RemoteAuthorityRecord): Promise<void> {
    await this.ensureReady();
    const normalized = parseRemoteAuthorityRecord(JSON.stringify(record), identity);
    const path = this.#path(identity);
    const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (existing !== undefined) await this.#assertSafeFile(path, existing);
    const content = `${JSON.stringify(normalized)}\n`;
    if (Buffer.byteLength(content, "utf8") > MAXIMUM_AUTHORITY_BYTES) {
      throw new Error("Remote Pi authority metadata exceeded its safety limit.");
    }
    const temporary = resolve(this.#root, `.${identity}.${randomUUID()}.tmp`);
    if (dirname(temporary) !== this.#root) throw new Error("Remote Pi authority temporary path escaped its root.");
    try {
      await writeFile(temporary, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
      await chmod(temporary, 0o600);
      await rename(temporary, path);
      await chmod(path, 0o600);
      await this.#assertSafeFile(path, await lstat(path));
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  async #assertSafeFile(path: string, info: Stats): Promise<void> {
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) {
      throw new Error("Remote Pi authority metadata is not a regular file.");
    }
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      throw new Error("Remote Pi authority metadata permissions are unsafe.");
    }
    if (!sameLocalPath(await realpath(path), path)) {
      throw new Error("Remote Pi authority metadata is not canonical.");
    }
  }

  #path(identity: string): string {
    const accepted = exactShortIdentity(identity);
    const path = resolve(this.#root, `${accepted}.json`);
    if (dirname(path) !== this.#root) throw new Error("Remote Pi authority path escaped its root.");
    return path;
  }

  async #exclusive<T>(identity: string, action: () => Promise<T>): Promise<T> {
    exactShortIdentity(identity);
    const previous = this.#tails.get(identity) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
    const tail = previous.catch(() => undefined).then(() => gate);
    this.#tails.set(identity, tail);
    await previous.catch(() => undefined);
    try {
      return await action();
    } finally {
      release();
      if (this.#tails.get(identity) === tail) this.#tails.delete(identity);
    }
  }
}

function parseRemoteAuthorityRecord(raw: string, identity: string): RemoteAuthorityRecord {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("Remote Pi authority metadata is malformed.");
  }
  if (!isPlainRecord(value)) throw new Error("Remote Pi authority metadata failed its schema fence.");
  assertExactKeys(value, [
    "format", "authority", "outputCursor", "updatedAt",
    ...(value["deletion"] === undefined ? [] : ["deletion"])
  ]);
  if (value["format"] !== 1) throw new Error("Remote Pi authority metadata format is unsupported.");
  const authority = parseRemoteAuthorityEnvelope(value["authority"]);
  const outputCursor = safeSequence(value["outputCursor"]);
  const updatedAt = positiveSafeInteger(value["updatedAt"], "metadata update time");
  let deletion: RemoteAuthorityRecord["deletion"];
  if (value["deletion"] !== undefined) {
    if (!isPlainRecord(value["deletion"])) {
      throw new Error("Remote Pi authority deletion metadata failed its schema fence.");
    }
    assertExactKeys(value["deletion"], ["format", "receipt", "finalizedAt"]);
    if (value["deletion"]["format"] !== 1) {
      throw new Error("Remote Pi authority deletion metadata format is unsupported.");
    }
    deletion = {
      format: 1,
      receipt: exactDigest(value["deletion"]["receipt"], "managed deletion receipt"),
      finalizedAt: positiveSafeInteger(value["deletion"]["finalizedAt"], "deletion finalization time")
    };
  }
  if (authority.identity !== identity) {
    throw new Error("Remote Pi authority metadata crossed its identity fence.");
  }
  return {
    format: 1,
    authority,
    outputCursor,
    updatedAt,
    ...(deletion === undefined ? {} : { deletion })
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertExactKeys(value: Readonly<Record<string, unknown>>, allowed: readonly string[]): void {
  const accepted = new Set(allowed);
  if (Object.keys(value).some((name) => !accepted.has(name)) || allowed.some((name) => !(name in value))) {
    throw new Error("Remote Pi authority value contains an unexpected field.");
  }
}

function exactBoundedText(value: unknown, maximumBytes: number, label: string): string {
  if (
    typeof value !== "string" || value.length === 0 || value.includes("\0") ||
    Buffer.byteLength(value, "utf8") > maximumBytes
  ) throw new Error(`Remote Pi authority ${label} is invalid.`);
  return value;
}

function exactDigest(value: unknown, label: string): string {
  const accepted = exactBoundedText(value, 64, label);
  if (!/^[a-f0-9]{64}$/u.test(accepted)) throw new Error(`Remote Pi authority ${label} is invalid.`);
  return accepted;
}

function exactShortIdentity(value: unknown): string {
  const accepted = exactBoundedText(value, 32, "identity");
  if (!/^[a-f0-9]{32}$/u.test(accepted)) throw new Error("Remote Pi authority identity is invalid.");
  return accepted;
}

function exactUuid(value: unknown, label: string): string {
  const accepted = exactBoundedText(value, 36, label);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(accepted)) {
    throw new Error(`Remote Pi authority ${label} is invalid.`);
  }
  return accepted.toLowerCase();
}

function parseRemoteManagedScanPage(response: Record<string, unknown>, afterRevision?: string): {
  readonly revision: string;
  readonly unchanged: boolean;
  readonly retryAfterMs: number;
  readonly runs: readonly PiManagedDurableRunSnapshot[];
  readonly nextPage?: { readonly scanId: string; readonly index: number };
} {
  const cursor = response["nextPage"];
  assertExactKeys(response, [
    "ok", "authorityVerified", "revision", "unchanged", "retryAfterMs", "runs",
    ...(cursor === undefined ? [] : ["nextPage"])
  ]);
  const revision = exactDigest(response["revision"], "managed store revision");
  const unchanged = response["unchanged"];
  const retryAfterMs = positiveSafeInteger(response["retryAfterMs"], "managed store retry delay");
  const runs = response["runs"];
  if (response["ok"] !== true || response["authorityVerified"] !== true || typeof unchanged !== "boolean"
    || retryAfterMs < 100 || retryAfterMs > 60_000 || !Array.isArray(runs) || runs.length > 256
    || unchanged && (runs.length !== 0 || revision !== afterRevision || cursor !== undefined)) {
    throw new Error("Remote managed durable store scan response failed its schema or revision fence.");
  }
  let nextPage;
  if (cursor !== undefined) {
    if (!isPlainRecord(cursor) || runs.length === 0) throw new Error("Remote managed durable store scan cursor is invalid.");
    assertExactKeys(cursor, ["scanId", "index"]);
    nextPage = {
      scanId: exactUuid(cursor["scanId"], "managed store scan identity"),
      index: positiveSafeInteger(cursor["index"], "managed store scan page")
    };
  }
  return { revision, unchanged, retryAfterMs, runs: runs.map(parseRemoteManagedRunSnapshot),
    ...(nextPage === undefined ? {} : { nextPage }) };
}

function parseRemoteManagedRunSnapshot(value: unknown): PiManagedDurableRunSnapshot {
  if (!isPlainRecord(value)) {
    throw new Error("Remote managed durable run snapshot failed its schema fence.");
  }
  assertExactKeys(value, [
    "runId", "runnerInstanceId", "launchToken", "runnerScriptSha256", "revision",
    "controlRevision", "transcriptRevision", "resultRevision",
    "config", "status", "owner", ...(value["claim"] === undefined ? [] : ["claim"]),
    "transcriptBytes", "resultBytes", "resumeSafe", "controlSafe"
  ]);
  const runId = exactUuid(value["runId"], "managed run identity");
  const runnerInstanceId = exactUuid(value["runnerInstanceId"], "managed runner identity");
  const launchToken = exactUuid(value["launchToken"], "managed launch token");
  const runnerScriptSha256 = exactDigest(value["runnerScriptSha256"], "managed runner script hash");
  const config = value["config"];
  const status = value["status"];
  const owner = value["owner"];
  const claim = value["claim"];
  if (
    !isPlainRecord(config) || !isPlainRecord(status) || !isPlainRecord(owner) ||
    claim !== undefined && !isPlainRecord(claim) ||
    config["runId"] !== runId || status["runId"] !== runId || owner["runId"] !== runId ||
    config["launchToken"] !== launchToken || status["launchToken"] !== launchToken ||
    owner["launchToken"] !== launchToken ||
    config["runnerInstanceId"] !== runnerInstanceId || status["runnerInstanceId"] !== runnerInstanceId ||
    owner["runnerInstanceId"] !== runnerInstanceId ||
    config["runnerScriptSha256"] !== runnerScriptSha256 ||
    status["runnerScriptSha256"] !== runnerScriptSha256 || owner["runnerScriptSha256"] !== runnerScriptSha256 ||
    typeof value["resumeSafe"] !== "boolean" || typeof value["controlSafe"] !== "boolean"
  ) throw new Error("Remote managed durable run snapshot crossed its identity fence.");
  return {
    runId,
    runnerInstanceId,
    launchToken,
    runnerScriptSha256,
    revision: exactDigest(value["revision"], "managed run revision"),
    controlRevision: exactDigest(value["controlRevision"], "managed control revision"),
    transcriptRevision: exactDigest(value["transcriptRevision"], "managed transcript revision"),
    resultRevision: exactDigest(value["resultRevision"], "managed result revision"),
    config,
    status,
    owner,
    ...(claim === undefined ? {} : { claim }),
    transcriptBytes: nonnegativeSafeInteger(value["transcriptBytes"], "managed transcript size"),
    resultBytes: nonnegativeSafeInteger(value["resultBytes"], "managed result size"),
    resumeSafe: value["resumeSafe"],
    controlSafe: value["controlSafe"]
  };
}

function decodeExactBase64(value: string, maximumBytes: number): Buffer {
  if (
    value.length > Math.ceil(maximumBytes / 3) * 4 + 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)
  ) throw new Error("Remote managed durable store returned invalid base64 content.");
  const content = Buffer.from(value, "base64");
  if (content.byteLength > maximumBytes || content.toString("base64") !== value) {
    throw new Error("Remote managed durable store returned invalid base64 content.");
  }
  return content;
}

function positiveSafeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error(`Remote Pi authority ${label} is invalid.`);
  }
  return value as number;
}

function nonnegativeSafeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`Remote Pi authority ${label} is invalid.`);
  }
  return value as number;
}

function safeSequence(value: unknown): number {
  return nonnegativeSafeInteger(value, "sequence");
}

function sameLocalPath(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function managedSessionKey(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 40);
}

function remoteRecoveryIdentity(sessionId: string, targetId: string, binding: RemoteWorkspaceBinding): string {
  return createHash("sha256").update([sessionId, targetId, remoteRouteIdentity(binding)].join("\0")).digest("hex");
}

function remoteRouteIdentity(binding: RemoteWorkspaceBinding): string {
  return binding.kind === "ssh"
    ? JSON.stringify({ kind: binding.kind, hostTargetId: binding.hostTargetId, hostId: binding.hostId })
    : JSON.stringify({
        kind: binding.kind,
        controllerDeviceId: binding.controllerDeviceId,
        targetDeviceId: binding.targetDeviceId
      });
}

function sameRemoteBinding(left: RemoteWorkspaceBinding, right: RemoteWorkspaceBinding): boolean {
  return remoteRouteIdentity(left) === remoteRouteIdentity(right) && left.workspaceRoot === right.workspaceRoot;
}

function assertStableLocalFile(left: Stats, right: Stats): void {
  if (
    left.dev !== right.dev || left.ino !== right.ino || left.nlink !== right.nlink ||
    left.size !== right.size || left.mtimeMs !== right.mtimeMs || left.ctimeMs !== right.ctimeMs
  ) throw new Error("Remote Pi authority metadata changed during validation.");
}

interface MappedRemotePiProcessOptions {
  readonly initialAttachment: RemoteBridgeAttachment;
  readonly materializeFreshSession: NonNullable<PiProcessHandle["materializeFreshSession"]>;
  readonly reattach: (signal: AbortSignal) => Promise<
    { readonly attachment: RemoteBridgeAttachment } | { readonly childAbsentFiles: RemoteFileTransportPort }
  >;
  readonly localSessionRoot: string;
  readonly localRuntime: string;
  readonly remoteSessionRoot: string;
  readonly remoteRuntime: string;
  readonly pathMap: ReadonlyMap<string, string>;
}

class MappedRemotePiProcess extends EventEmitter implements PiProcessHandle {
  readonly stdin: Transform;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = undefined;
  readonly serviceRecovery: { readonly required: true } | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly #options: MappedRemotePiProcessOptions;
  readonly #stdoutRewrite: LineRewriteTransform;
  readonly #inputFrames = new Map<number, Buffer>();
  #attachment: RemoteBridgeAttachment | undefined;
  #lastFiles: RemoteFileTransportPort;
  #attachmentGeneration = 0;
  #reconnecting = false;
  readonly #reconnectCancellation = new AbortController();
  #killDeadline: NodeJS.Timeout | undefined;
  #inputSequence = 0;
  #inputAcknowledged = 0;
  #inputBytes = 0;
  #inputSendTail = Promise.resolve();
  #outputCursor = 0;
  #discardOutputThrough = 0;
  #settled = false;
  #killRequested = false;
  #killSignal: "SIGKILL" | "SIGTERM" = "SIGTERM";

  constructor(options: MappedRemotePiProcessOptions) {
    super();
    this.#options = options;
    this.#lastFiles = options.initialAttachment.files;
    const initialState = options.initialAttachment.state;
    this.serviceRecovery = initialState?.recoveryOutputHighWater === undefined
      ? undefined
      : { required: true };
    if (initialState !== undefined) {
      this.#inputSequence = initialState.inputAcknowledged;
      this.#inputAcknowledged = initialState.inputAcknowledged;
      this.#outputCursor = initialState.outputAcknowledged;
      this.#discardOutputThrough = initialState.recoveryOutputHighWater ?? 0;
    }
    this.stdin = new LineRewriteTransform((line) => rewriteProtocolLine(line, options.pathMap));
    const remoteToLocal = invertedPathMap(options.pathMap);
    this.#stdoutRewrite = new LineRewriteTransform(async (line) => {
      const files = this.#attachment?.files ?? this.#lastFiles;
      const budget = { files: 0, bytes: 0, directories: 0 };
      if (line.includes(options.remoteSessionRoot) || line.includes(JSON.stringify(options.remoteSessionRoot).slice(1, -1))) {
        await syncRemotePiMirror(files, options.remoteSessionRoot, options.localSessionRoot, "sessions", budget);
      }
      const remoteArtifacts = remotePathsFor(options.remoteRuntime).join(options.remoteRuntime, "artifacts");
      if (line.includes(remoteArtifacts) || line.includes(JSON.stringify(remoteArtifacts).slice(1, -1))) {
        await syncRemotePiMirror(files, remoteArtifacts, resolve(options.localRuntime, "artifacts"), "artifacts", budget);
      }
      return rewriteProtocolLine(line, remoteToLocal);
    });
    this.#stdoutRewrite.pipe(this.stdout, { end: false });
    // The corresponding write/close promise carries each rewrite failure to its frame owner.
    this.#stdoutRewrite.on("error", () => undefined);
    this.stdin.on("error", () => { this.kill("SIGKILL"); });
    this.on("error", () => undefined);
    this.stdin.on("data", (chunk: Buffer | string) => this.#enqueueInput(Buffer.from(chunk)));
    this.#bind(options.initialAttachment);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    if (this.#settled) return false;
    this.#killRequested = true;
    const acceptedSignal = signal === "SIGKILL" ? "SIGKILL" : "SIGTERM";
    this.#killSignal = acceptedSignal;
    const attachment = this.#attachment;
    if (attachment === undefined) {
      this.#killDeadline ??= setTimeout(() => this.#reconnectCancellation.abort(), BROKER_KILL_TIMEOUT_MS).unref();
      return true;
    }
    void this.#requestBrokerKill(attachment, acceptedSignal);
    try {
      attachment.process.kill(acceptedSignal);
    } catch {
      // The independent broker request remains authoritative.
    }
    return true;
  }

  async materializeFreshSession(binding: NativeSessionBinding, signal: AbortSignal) {
    const assertOriginal = () => {
      signal.throwIfAborted();
      if (this.#settled || this.#killRequested || this.#attachment !== this.#options.initialAttachment) {
        throw new Error("The fresh Remote Pi Session lost its original attachment.");
      }
    };
    assertOriginal();
    await this.#options.materializeFreshSession(binding, signal);
    assertOriginal();
  }

  async flushRuntimeControl(signal: AbortSignal) {
    const attachment = this.#attachment;
    const control = attachment?.watchers.find(watcher => watcher.control);
    if (!attachment || !control || this.#settled) throw new Error("Remote runtime control is unavailable.");
    await control.flush(signal);
    if (this.#attachment !== attachment || this.#settled) throw new Error("The original Remote Pi attachment changed.");
  }

  #bind(attachment: RemoteBridgeAttachment): void {
    if (this.#settled) {
      void attachment.reverseForward?.close().catch(() => undefined);
      attachment.process.kill("SIGKILL");
      return;
    }
    if (attachment.state !== undefined) {
      if (
        attachment.state.outputAcknowledged !== this.#outputCursor ||
        attachment.state.outputSequence < this.#outputCursor ||
        attachment.state.inputAcknowledged < this.#inputAcknowledged ||
        attachment.state.inputAcknowledged > this.#inputSequence
      ) {
        for (const watcher of attachment.watchers) watcher.close();
        void attachment.reverseForward?.close().catch(() => undefined);
        attachment.process.kill("SIGKILL");
        throw new Error("Remote Pi authority state crossed its reliable stream fence.");
      }
      this.#acknowledgeInput(attachment.state.inputAcknowledged);
      if (attachment.state.recoveryOutputHighWater !== undefined) {
        if (
          attachment.state.recoveryOutputHighWater < this.#outputCursor ||
          attachment.state.recoveryOutputHighWater > attachment.state.outputSequence
        ) throw new Error("Remote Pi recovery output barrier is invalid.");
        this.#discardOutputThrough = Math.max(
          this.#discardOutputThrough,
          attachment.state.recoveryOutputHighWater
        );
      }
    }
    this.#attachment = attachment;
    this.#lastFiles = attachment.files;
    const generation = ++this.#attachmentGeneration;
    let terminal: RemoteTerminalState | undefined;
    let activeFrame = Promise.resolve();
    let detaching = false;
    let errorTimer: NodeJS.Timeout | undefined;
    const receiveFrame = async (type: number, sequence: number, content: Buffer): Promise<void> => {
      if (type === REMOTE_FRAME_INPUT_ACK) {
        this.#acknowledgeInput(sequence);
        return;
      }
      if (sequence <= this.#outputCursor) {
        await this.#sendOutputAcknowledgement(attachment, this.#outputCursor);
        return;
      }
      if (sequence !== this.#outputCursor + 1) {
        throw new Error("Remote Pi output replay has an unrecoverable sequence gap.");
      }
      if (sequence > this.#discardOutputThrough) {
        if (type === REMOTE_FRAME_STDOUT) await writeStreamChunk(this.#stdoutRewrite, content);
        else if (type === REMOTE_FRAME_STDERR) await writeStreamChunk(this.stderr, content);
        else if (type === REMOTE_FRAME_EXIT) terminal = parseRemoteTerminal(content);
        else throw new Error("Remote Pi broker emitted an invalid frame type.");
      } else if (
        type !== REMOTE_FRAME_STDOUT && type !== REMOTE_FRAME_STDERR &&
        type !== REMOTE_FRAME_EXIT
      ) {
        throw new Error("Remote Pi broker emitted an invalid recovery frame type.");
      }
      this.#outputCursor = sequence;
      await attachment.persistOutputCursor?.(sequence);
      await this.#sendOutputAcknowledgement(attachment, sequence);
    };
    const outputDecoder = new RemoteBridgeOutputTransform((type, sequence, content) => {
      activeFrame = receiveFrame(type, sequence, content);
      return activeFrame;
    });
    const detach = async (decoderError?: Error): Promise<void> => {
      if (detaching) return;
      detaching = true;
      if (errorTimer !== undefined) clearTimeout(errorTimer);
      attachment.process.stdout.unpipe(outputDecoder);
      attachment.process.stderr.unpipe(this.stderr);
      outputDecoder.destroy();
      // Finish the accepted frame before opening another attachment with its cursor.
      const frameError: unknown = await activeFrame.then(() => undefined, (error: unknown) => error);
      const failure = decoderError ?? frameError;
      if (failure !== undefined) {
        try { attachment.process.kill("SIGKILL"); } catch { /* The bridge is already unavailable. */ }
      }
      if (terminal !== undefined || failure === undefined || failure instanceof RemoteOutputAcknowledgementLost) {
        await this.#attachmentEnded(attachment, generation, terminal);
      } else {
        await this.#protocolFailure(attachment, generation);
      }
    };
    outputDecoder.once("error", (error: Error) => { void detach(error); });
    attachment.process.stdout.pipe(outputDecoder);
    attachment.process.stderr.pipe(this.stderr, { end: false });
    this.#inputSendTail = Promise.resolve();
    this.#flushInput(attachment);
    watchRemoteProcessErrors(attachment.process, () => {
      if (detaching || errorTimer) return;
      errorTimer = setTimeout(() => {
        void detach();
      }, 100);
      errorTimer.unref?.();
    });
    attachment.process.once("exit", () => {
      if (errorTimer !== undefined) clearTimeout(errorTimer);
      void Promise.race([
        new Promise<void>((resolveOutput) => outputDecoder.once("finish", () => resolveOutput())),
        new Promise<void>((resolveOutput) => {
          const timer = setTimeout(resolveOutput, 100);
          timer.unref?.();
        })
      ]).then(() => detach());
    });
    if (this.#killRequested) void this.#requestBrokerKill(attachment, this.#killSignal);
  }

  #enqueueInput(content: Uint8Array): void {
    if (this.#settled) return;
    const sequence = ++this.#inputSequence;
    const frame = encodeRemoteSequencedFrame(REMOTE_FRAME_STDIN, sequence, content);
    this.#inputFrames.set(sequence, frame);
    this.#inputBytes += frame.byteLength;
    if (this.#inputBytes > MAXIMUM_RELIABLE_INPUT_BYTES) {
      const error = new Error("Remote Pi reliable input queue exceeded its safety limit.");
      this.emit("error", error);
      this.kill("SIGKILL");
      return;
    }
    const attachment = this.#attachment;
    if (attachment !== undefined) this.#scheduleInputFrame(attachment, frame);
  }

  #flushInput(attachment: RemoteBridgeAttachment): void {
    for (const [sequence, frame] of this.#inputFrames) {
      if (sequence > this.#inputAcknowledged) this.#scheduleInputFrame(attachment, frame);
    }
  }

  #scheduleInputFrame(attachment: RemoteBridgeAttachment, frame: Buffer): void {
    this.#inputSendTail = this.#inputSendTail.catch(() => undefined).then(async () => {
      if (this.#settled || this.#attachment !== attachment) return;
      await writeStreamChunk(attachment.process.stdin, frame);
    });
    void this.#inputSendTail.catch(() => undefined);
  }

  #acknowledgeInput(sequence: number): void {
    if (sequence < this.#inputAcknowledged || sequence > this.#inputSequence) {
      throw new Error("Remote Pi broker acknowledged an invalid input sequence.");
    }
    this.#inputAcknowledged = sequence;
    for (const [candidate, frame] of this.#inputFrames) {
      if (candidate > sequence) break;
      this.#inputFrames.delete(candidate);
      this.#inputBytes -= frame.byteLength;
    }
  }

  async #sendOutputAcknowledgement(
    attachment: RemoteBridgeAttachment,
    sequence: number
  ): Promise<void> {
    if (this.#attachment !== attachment) return;
    const acknowledgement = encodeRemoteSequencedFrame(REMOTE_FRAME_OUTPUT_ACK, sequence);
    try {
      await writeStreamChunk(attachment.process.stdin, acknowledgement);
    } catch (error) {
      throw new RemoteOutputAcknowledgementLost("Remote Pi bridge lost its output acknowledgement.", { cause: error });
    }
  }

  async #requestBrokerKill(
    attachment: RemoteBridgeAttachment,
    signal: "SIGKILL" | "SIGTERM"
  ): Promise<boolean> {
    try {
      await requestRemoteBrokerKill({
        processes: attachment.processes,
        sourcePath: attachment.brokerSourcePath,
        managedRoot: attachment.brokerRoot,
        nodeExecutable: attachment.nodeExecutable,
        pathStyle: attachment.pathStyle,
        controlCwd: attachment.controlCwd,
        identity: attachment.identity,
        signal,
        authority: attachment.authority
      });
      return true;
    } catch {
      return false;
    }
  }

  async #attachmentEnded(
    attachment: RemoteBridgeAttachment,
    generation: number,
    terminal: RemoteTerminalState | undefined
  ): Promise<void> {
    if (
      this.#settled || this.#attachment !== attachment ||
      this.#attachmentGeneration !== generation
    ) return;
    this.#attachment = undefined;
    for (const watcher of attachment.watchers) watcher.close();
    await attachment.reverseForward?.close().catch(() => undefined);
    if (terminal !== undefined) {
      await this.#finish(terminal.code, terminal.signal, attachment.files);
      return;
    }
    this.#startReconnect();
  }

  async #protocolFailure(attachment: RemoteBridgeAttachment, generation: number): Promise<void> {
    if (
      this.#settled || this.#attachment !== attachment ||
      this.#attachmentGeneration !== generation
    ) return;
    this.#attachment = undefined;
    this.#killRequested = true;
    this.#killSignal = "SIGKILL";
    for (const watcher of attachment.watchers) watcher.close();
    await attachment.reverseForward?.close().catch(() => undefined);
    if (await this.#requestBrokerKill(attachment, "SIGKILL")) {
      await this.#finish(null, null, attachment.files);
      return;
    }
    this.#startReconnect();
  }

  #startReconnect(): void {
    if (this.#settled || this.#reconnecting) return;
    this.#reconnecting = true;
    const signal = AbortSignal.any([AbortSignal.timeout(BROKER_RECONNECT_TIMEOUT_MS), this.#reconnectCancellation.signal]);
    const expire = () => { if (!this.#attachment) this.#settleUnconfirmed(); };
    signal.addEventListener("abort", expire, { once: true });
    if (signal.aborted) expire();
    void (async () => {
      let attempt = 0;
      while (!this.#settled && this.#attachment === undefined) {
        try {
          if (attempt > 0) await delay(Math.min(2_000, 100 * (2 ** Math.min(attempt - 1, 5))), undefined, { ref: false, signal });
          if (this.#settled || this.#attachment !== undefined) break;
          signal.throwIfAborted();
          const reattachment = await this.#options.reattach(signal);
          if ("childAbsentFiles" in reattachment) {
            await this.#finish(null, null, reattachment.childAbsentFiles);
            break;
          }
          const { attachment } = reattachment;
          if (this.#settled || this.#attachment !== undefined) {
            for (const watcher of attachment.watchers) watcher.close();
            await attachment.reverseForward?.close().catch(() => undefined);
            attachment.process.kill("SIGKILL");
            break;
          }
          this.#bind(attachment);
          break;
        } catch (error) {
          if (signal.aborted || error instanceof RemotePiReattachmentDenied || error instanceof RemoteAuthorityRejectedError) {
            this.#settleUnconfirmed();
            break;
          }
          attempt += 1;
        }
      }
    })().finally(() => {
      signal.removeEventListener("abort", expire);
      this.#reconnecting = false;
      if (!this.#settled && this.#attachment === undefined) this.#startReconnect();
    });
  }

  #settleUnconfirmed(): void {
    if (this.#settled) return;
    this.#settled = true;
    if (this.#killDeadline) clearTimeout(this.#killDeadline);
    this.#inputFrames.clear();
    this.stdin.destroy();
    this.#stdoutRewrite.destroy();
    this.stdout.end();
    this.stderr.end();
    this.emit("error", new Error("The original Remote Pi process could not be contacted to confirm its state."));
    this.emit("exit", null, null);
  }

  async #finish(
    code: number | null,
    signal: NodeJS.Signals | null,
    files: RemoteFileTransportPort
  ): Promise<void> {
    if (this.#settled) return;
    this.#settled = true;
    if (this.#killDeadline) clearTimeout(this.#killDeadline);
    await syncRemotePiMirror(
      files,
      this.#options.remoteSessionRoot,
      this.#options.localSessionRoot,
      "sessions"
    ).catch(() => undefined);
    await endTransform(this.#stdoutRewrite).catch(() => undefined);
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, signal);
  }
}

interface RemoteTerminalState {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

class RemoteBridgeOutputTransform extends Transform {
  readonly #onFrame: (type: number, sequence: number, content: Buffer) => Promise<void>;
  #pending = Buffer.alloc(0);

  constructor(onFrame: (type: number, sequence: number, content: Buffer) => Promise<void>) {
    super();
    this.#onFrame = onFrame;
  }

  override _transform(chunk: Buffer | string, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.#pending = Buffer.concat([
      this.#pending,
      typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
    ]);
    void this.#drain().then(() => callback(), callback);
  }

  override _flush(callback: TransformCallback): void {
    void this.#drain().then(() => callback(), callback);
  }

  async #drain(): Promise<void> {
    while (!this.destroyed && this.#pending.byteLength >= 5) {
      const length = this.#pending.readUInt32BE(1);
      if (length > MAXIMUM_REMOTE_FRAME_BYTES) throw new Error("Remote Pi broker frame exceeded its safety limit.");
      if (this.#pending.byteLength < length + 5) return;
      const type = this.#pending.readUInt8(0);
      const payload = this.#pending.subarray(5, length + 5);
      this.#pending = this.#pending.subarray(length + 5);
      const decoded = decodeRemoteSequencedContent(payload);
      await this.#onFrame(type, decoded.sequence, decoded.content);
    }
    if (this.#pending.byteLength > MAXIMUM_REMOTE_FRAME_BYTES + 5) {
      throw new Error("Remote Pi broker frame exceeded its safety limit.");
    }
  }
}

function encodeRemoteSequencedFrame(type: number, sequence: number, content: Uint8Array = Buffer.alloc(0)): Buffer {
  const acceptedContent = Buffer.from(content);
  if (!Number.isSafeInteger(sequence) || sequence < 1 || acceptedContent.byteLength + 8 > MAXIMUM_REMOTE_FRAME_BYTES) {
    throw new Error("Remote Pi broker frame is invalid.");
  }
  const frame = Buffer.allocUnsafe(13 + acceptedContent.byteLength);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(acceptedContent.byteLength + 8, 1);
  frame.writeBigUInt64BE(BigInt(sequence), 5);
  acceptedContent.copy(frame, 13);
  return frame;
}

function encodeRemoteControlFrame(type: number, content: Uint8Array): Buffer {
  const acceptedContent = Buffer.from(content);
  if (
    !Number.isSafeInteger(type) || type < 0 || type > 255 ||
    acceptedContent.byteLength > MAXIMUM_AUTHORITY_BYTES
  ) throw new Error("Remote Pi broker control frame is invalid.");
  const frame = Buffer.allocUnsafe(5 + acceptedContent.byteLength);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(acceptedContent.byteLength, 1);
  acceptedContent.copy(frame, 5);
  return frame;
}

function decodeRemoteSequencedContent(content: Buffer): { readonly sequence: number; readonly content: Buffer } {
  if (content.byteLength < 8) throw new Error("Remote Pi broker frame is invalid.");
  const sequence = content.readBigUInt64BE(0);
  if (sequence < 1n || sequence > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Remote Pi broker frame is invalid.");
  }
  return { sequence: Number(sequence), content: content.subarray(8) };
}

function parseRemoteTerminal(content: Buffer): RemoteTerminalState {
  if (content.byteLength > 1024) throw new Error("Remote Pi terminal frame is invalid.");
  const parsed = JSON.parse(content.toString("utf8")) as Record<string, unknown>;
  const code = parsed["code"];
  const signal = parsed["signal"];
  if (!(code === null || (Number.isSafeInteger(code) && (code as number) >= 0 && (code as number) <= 255))) {
    throw new Error("Remote Pi terminal frame is invalid.");
  }
  if (!(signal === null || (typeof signal === "string" && /^SIG[A-Z0-9]{1,24}$/u.test(signal)))) {
    throw new Error("Remote Pi terminal frame is invalid.");
  }
  return { code: code as number | null, signal: signal as NodeJS.Signals | null };
}

async function writeStreamChunk(stream: Writable, content: Buffer): Promise<void> {
  if (stream.destroyed || stream.writableEnded) throw new Error("Remote Pi bridge stream is closed.");
  await new Promise<void>((resolveWrite, rejectWrite) => {
    stream.write(content, (error?: Error | null) => {
      if (error) rejectWrite(new Error("Remote Pi bridge stream failed."));
      else resolveWrite();
    });
  });
}

function endTransform(stream: Transform): Promise<void> {
  if (stream.writableEnded) return Promise.resolve();
  return new Promise((resolveEnd, rejectEnd) => stream.end((error?: Error | null) => {
    if (error) rejectEnd(error);
    else resolveEnd();
  }));
}

async function provisionRemoteBroker(
  files: RemoteFileTransportPort,
  managedRoot: string,
  pathStyle: "posix" | "win32"
): Promise<void> {
  await ensureRemotePrivateDirectory(files, managedRoot, pathStyle);
  const sourcePath = remotePlatformPaths(pathStyle).join(
    managedRoot, `broker-${REMOTE_PI_BROKER_SOURCE_SHA256}.mjs`
  );
  try {
    const existing = await files.stat(sourcePath);
    if (existing.kind !== "file") throw new Error("Remote Pi broker source path is unsafe.");
    const content = await files.read({ path: sourcePath, maximumBytes: Buffer.byteLength(REMOTE_PI_BROKER_SOURCE) + 1 });
    if (
      (pathStyle === "win32" || (existing.mode & 0o077) === 0) &&
      createHash("sha256").update(content).digest("hex") === REMOTE_PI_BROKER_SOURCE_SHA256
    ) return;
  } catch (error) {
    if (error instanceof Error && error.message.includes("unsafe")) throw error;
  }
  await files.write({
    path: sourcePath,
    content: Buffer.from(REMOTE_PI_BROKER_SOURCE, "utf8"),
    mode: 0o600,
    createParents: false,
    atomic: true
  });
  const installed = await files.read({ path: sourcePath, maximumBytes: Buffer.byteLength(REMOTE_PI_BROKER_SOURCE) + 1 });
  if (createHash("sha256").update(installed).digest("hex") !== REMOTE_PI_BROKER_SOURCE_SHA256) {
    throw new Error("Remote Pi broker source integrity verification failed.");
  }
}

async function ensureRemotePrivateDirectory(
  files: RemoteFileTransportPort,
  path: string,
  pathStyle: "posix" | "win32"
): Promise<void> {
  await files.mkdir(path, { recursive: true, mode: 0o700 });
  const info = await files.stat(path);
  if (info.kind !== "directory" || pathStyle === "posix" && (info.mode & 0o077) !== 0) {
    throw new Error("Remote Pi managed directory is not private.");
  }
  if (await files.realpath(path) !== path) throw new Error("Remote Pi managed directory is not canonical.");
}

async function refreshRuntimeFiles(
  files: RemoteFileTransportPort,
  environment: Readonly<NodeJS.ProcessEnv>,
  pathMap: ReadonlyMap<string, string>,
  childRuntimeGeneration?: number
): Promise<void> {
  for (const local of [
    environment["JOKO_PI_CONTROL_FILE"],
    environment["JOKO_PI_SILENT_ENCRYPTED_RETRY_CONTROL_FILE"]
  ]) {
    if (local === undefined) continue;
    const content = await runtimeControlContent(local, childRuntimeGeneration);
    await files.write({
      path: rewriteLocalPath(local, pathMap),
      content,
      mode: 0o600,
      atomic: true
    });
  }
}

class LineRewriteTransform extends Transform {
  #pending = "";
  readonly #decoder = new StringDecoder("utf8");
  readonly #rewrite: (line: string) => string | Promise<string>;

  constructor(rewrite: (line: string) => string | Promise<string>) {
    super();
    this.#rewrite = rewrite;
  }

  override _transform(chunk: Buffer | string, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.#pending += typeof chunk === "string" ? chunk : this.#decoder.write(chunk);
    void this.#drainLines().then(() => callback(), callback);
  }

  override _flush(callback: TransformCallback): void {
    const pending = this.#pending + this.#decoder.end();
    this.#pending = "";
    if (pending === "") {
      callback();
      return;
    }
    void Promise.resolve().then(() => this.#rewrite(pending)).then((value) => {
      this.push(value);
      callback();
    }, callback);
  }

  async #drainLines(): Promise<void> {
    let newline = this.#pending.indexOf("\n");
    while (newline >= 0) {
      if (newline > MAXIMUM_REMOTE_FRAME_BYTES) throw new Error("Remote Pi protocol line exceeded its safety limit.");
      const line = this.#pending.slice(0, newline + 1);
      this.#pending = this.#pending.slice(newline + 1);
      this.push(await this.#rewrite(line));
      newline = this.#pending.indexOf("\n");
    }
    if (this.#pending.length > MAXIMUM_REMOTE_FRAME_BYTES) throw new Error("Remote Pi protocol line exceeded its safety limit.");
  }
}

async function syncLocalTree(
  files: RemoteFileTransportPort,
  local: string,
  remote: string,
  budget: { files: number; bytes: number }
): Promise<void> {
  const info = await lstat(local);
  if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
    throw new Error("Remote runtime resources must be regular files or directories.");
  }
  if (info.isDirectory()) {
    await files.mkdir(remote, { recursive: true, mode: info.mode & 0o777 });
    const entries = await readdir(local, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      await syncLocalTree(
        files,
        resolve(local, entry.name),
        remotePathsFor(remote).join(remote, entry.name),
        budget
      );
    }
    const after = await lstat(local);
    if (
      !after.isDirectory() || after.isSymbolicLink() || info.dev !== after.dev || info.ino !== after.ino ||
      info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs
    ) throw new Error("Remote runtime resource changed during synchronization.");
    return;
  }
  budget.files += 1;
  budget.bytes += info.size;
  if (
    budget.files > MAXIMUM_SYNC_FILES || budget.bytes > MAXIMUM_SYNC_BYTES ||
    info.size > MAXIMUM_SYNC_FILE_BYTES
  ) throw new Error("Remote runtime resource synchronization exceeded its safety limit.");
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const handle = await open(local, fsConstants.O_RDONLY | noFollow);
  let content: Buffer;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1) {
      throw new Error("Remote runtime resource is not a single-link regular file.");
    }
    assertStableResourceFile(info, opened);
    content = await handle.readFile();
    assertStableResourceFile(opened, await handle.stat());
    const pathAfterRead = await lstat(local);
    if (pathAfterRead.isSymbolicLink() || !pathAfterRead.isFile()) {
      throw new Error("Remote runtime resource changed during synchronization.");
    }
    assertStableResourceFile(opened, pathAfterRead);
  } finally {
    await handle.close();
  }
  await files.write({
    path: remote,
    content,
    mode: info.mode & 0o777,
    createParents: true,
    atomic: true
  });
}

interface LocalAssetSnapshotEntry {
  readonly path: string;
  readonly kind: "file" | "directory";
  readonly mode: number;
  readonly content?: Buffer;
  readonly managedPiExecutable?: true;
}

interface LocalAssetSnapshot {
  readonly digest: string;
  readonly entries: readonly LocalAssetSnapshotEntry[];
}

interface RemoteStagingPlan {
  readonly local: string;
  readonly remote: string;
  readonly snapshot?: LocalAssetSnapshot;
  readonly replaceDirectory?: boolean;
  readonly sessionRoot?: string;
}

async function stageRemoteRuntime(
  authority: RemoteWorkspaceAuthority,
  binding: RemoteWorkspaceBinding,
  plans: readonly RemoteStagingPlan[]
): Promise<void> {
  const files = authority.files;
  const budget = { files: 0, bytes: 0 };
  for (const plan of plans) {
    authority.assertCurrent();
    if (plan.sessionRoot !== undefined) {
      const content = plan.snapshot?.entries.find((entry) => entry.path === "" && entry.kind === "file")?.content;
      if (content === undefined) throw new Error("Remote Pi native Session mirror is unavailable.");
      let header: unknown;
      try { header = JSON.parse(content.subarray(0, content.indexOf(10)).toString("utf8")); }
      catch { throw new Error("Remote Pi native Session mirror header is invalid."); }
      if (!isPlainRecord(header) || header["type"] !== "session" || header["version"] !== 3
        || typeof header["id"] !== "string" || header["cwd"] !== binding.workspaceRoot) {
        throw new Error("Remote Pi native Session mirror crossed its identity fence.");
      }
      await remoteSessionRequest(authority, binding, { action: "confirm", root: plan.sessionRoot, path: plan.remote,
        cwd: binding.workspaceRoot, nativeSessionId: header["id"], content: content.toString("base64") });
      continue;
    }
    if (plan.snapshot === undefined) await syncLocalTree(files, plan.local, plan.remote, budget);
    else {
      if (plan.replaceDirectory === true) await files.remove(plan.remote, { recursive: true });
      await stageLocalAssetSnapshot(files, plan.remote, plan.snapshot, budget);
    }
  }
}

async function remoteSessionRequest(
  authority: RemoteWorkspaceAuthority,
  binding: RemoteWorkspaceBinding,
  body: Readonly<Record<string, unknown>>,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  authority.assertCurrent();
  const paths = remotePlatformPaths(authority.pathStyle);
  const home = await authority.files.realpath(".", signal);
  const managedRoot = paths.join(home, ".joko", "pi-broker");
  await ensureRemotePrivateDirectory(authority.files, managedRoot, authority.pathStyle);
  const sourcePath = paths.join(managedRoot, `session-${REMOTE_PI_SESSION_SOURCE_SHA256}.mjs`);
  await authority.files.write({ path: sourcePath, content: Buffer.from(REMOTE_PI_SESSION_SOURCE), mode: 0o600, atomic: true, signal });
  const source = await authority.files.read({ path: sourcePath, maximumBytes: Buffer.byteLength(REMOTE_PI_SESSION_SOURCE) + 1, signal });
  if (createHash("sha256").update(source).digest("hex") !== REMOTE_PI_SESSION_SOURCE_SHA256) throw new Error("Remote Pi native Session helper integrity failed.");
  authority.assertCurrent();
  signal?.throwIfAborted();
  const request = await authority.processes.open({ executable: remoteNodeExecutableFor(binding), args: [sourcePath],
    cwd: binding.kind === "device_peer" ? binding.workspaceRoot : home, env: {}, ...(signal === undefined ? {} : { signal }) });
  const terminate = (): void => { try { request.kill("SIGKILL"); } catch { /* An interrupted effect remains unknown. */ } };
  signal?.addEventListener("abort", terminate, { once: true });
  const payload = Buffer.from(`${JSON.stringify(body)}\n`);
  if (payload.byteLength > 90 * 1024 * 1024) { terminate(); throw new Error("Remote Pi native Session request exceeds its safety limit."); }
  const exit = waitForRemoteProcessExit(request, BROKER_KILL_TIMEOUT_MS);
  const output = readBoundedRemoteControlOutput(request, BROKER_KILL_TIMEOUT_MS);
  request.stderr.resume();
  request.stdin.end(payload);
  try {
    const [terminal, bytes] = await Promise.all([exit, output]);
    signal?.throwIfAborted();
    authority.assertCurrent();
    if (terminal.code !== 0) throw new Error("Remote Pi native Session effect was not confirmed.");
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    if (!isPlainRecord(value)) throw new Error("Remote Pi native Session response is invalid.");
    if (body["action"] === "trash") {
      assertExactKeys(value, ["ok", "trashed", "recoveryKey", "sha256"]);
      if (value["ok"] !== true || value["trashed"] !== true || value["recoveryKey"] !== body["recoveryKey"]
        || value["sha256"] !== body["sha256"]) throw new Error("The original remote native Session move is unconfirmed.");
      return;
    }
    const field = body["action"] === "remove" ? "removed" : "created";
    assertExactKeys(value, ["ok", field]);
    if (value["ok"] !== true || typeof value[field] !== "boolean" || body["action"] === "confirm" && value[field] !== false) {
      throw new Error("Remote Pi native Session response is invalid.");
    }
  } finally { signal?.removeEventListener("abort", terminate); }
}

async function stageLocalAssetSnapshot(
  files: RemoteFileTransportPort,
  remote: string,
  snapshot: LocalAssetSnapshot,
  budget: { files: number; bytes: number }
): Promise<void> {
  for (const entry of snapshot.entries) {
    const destination = entry.path === ""
      ? remote
      : remotePathsFor(remote).join(remote, ...entry.path.split("/"));
    if (entry.kind === "directory") {
      await files.mkdir(destination, { recursive: true, mode: entry.mode & 0o777 });
      continue;
    }
    const content = entry.content!;
    budget.files += 1;
    budget.bytes += content.byteLength;
    if (
      budget.files > MAXIMUM_SYNC_FILES || budget.bytes > MAXIMUM_SYNC_BYTES ||
      content.byteLength > (entry.managedPiExecutable === true ? MAXIMUM_MANAGED_PI_EXECUTABLE_BYTES : MAXIMUM_SYNC_FILE_BYTES)
    ) throw new Error("Remote runtime resource synchronization exceeded its safety limit.");
    await files.write({
      path: destination,
      content,
      mode: entry.mode & 0o777,
      createParents: true,
      atomic: true,
      ...(entry.managedPiExecutable === true ? { managedPiExecutable: true } : {})
    });
  }
  await verifyRemoteAssetSnapshot(files, remote, snapshot);
}

async function verifyRemoteAssetSnapshot(
  files: RemoteFileTransportPort,
  remote: string,
  snapshot: LocalAssetSnapshot
): Promise<void> {
  const entries = new Map(snapshot.entries.map((entry) => [entry.path, entry] as const));
  for (const entry of snapshot.entries) {
    const destination = entry.path === ""
      ? remote
      : remotePathsFor(remote).join(remote, ...entry.path.split("/"));
    const info = await files.stat(destination);
    if (info.kind !== entry.kind) {
      throw new Error("Remote runtime resource failed its staged type fence.");
    }
    if (entry.kind === "file") {
      const expected = entry.content!;
      if (info.size !== expected.byteLength) {
        throw new Error("Remote runtime resource failed its staged size fence.");
      }
      const bytes = await files.read({
        path: destination,
        maximumBytes: Math.max(1, expected.byteLength),
        ...(entry.managedPiExecutable === true ? { managedPiExecutable: true } : {})
      });
      if (!expected.equals(bytes)) {
        throw new Error("Remote runtime resource failed its staged content fence.");
      }
      continue;
    }
    const expectedChildren = new Map<string, LocalAssetSnapshotEntry["kind"]>();
    const prefix = entry.path === "" ? "" : `${entry.path}/`;
    for (const candidate of snapshot.entries) {
      if (!candidate.path.startsWith(prefix) || candidate.path === entry.path) continue;
      const remainder = candidate.path.slice(prefix.length);
      if (remainder.includes("/")) continue;
      expectedChildren.set(remainder, candidate.kind);
    }
    const actualChildren = await files.list(destination);
    if (actualChildren.length !== expectedChildren.size) {
      throw new Error("Remote runtime resource failed its staged directory fence.");
    }
    for (const child of actualChildren) {
      if (expectedChildren.get(child.name) !== child.kind) {
        throw new Error("Remote runtime resource failed its staged directory fence.");
      }
    }
  }
  if (entries.size !== snapshot.entries.length) {
    throw new Error("Remote runtime resource snapshot contains duplicate paths.");
  }
}

interface RuntimeWatcher extends Pick<FSWatcher, "close"> {
  readonly control: boolean;
  flush(signal: AbortSignal): Promise<void>;
}

function watchRuntimeFiles(
  files: RemoteFileTransportPort,
  environment: Readonly<NodeJS.ProcessEnv>,
  pathMap: ReadonlyMap<string, string>,
  childRuntimeGeneration: number
): readonly RuntimeWatcher[] {
  const paths = [
    environment["JOKO_PI_CONTROL_FILE"],
    environment["JOKO_PI_SILENT_ENCRYPTED_RETRY_CONTROL_FILE"]
  ].filter((value): value is string => value !== undefined);
  return paths.map((local) => {
    const remote = rewriteLocalPath(local, pathMap);
    const name = basename(local);
    const lifetime = new AbortController();
    let tail = Promise.resolve();
    // Both scheduled copies and explicit acknowledgements use the same
    // queue. An older copy must never finish after an acknowledged removal.
    const flush = (signal: AbortSignal) => {
      const active = AbortSignal.any([signal, lifetime.signal]);
      const pending = tail.then(async () => {
        active.throwIfAborted();
        const content = await runtimeControlContent(local, childRuntimeGeneration);
        active.throwIfAborted();
        await files.write({ path: remote, content, mode: 0o600, atomic: true, signal: active });
        active.throwIfAborted();
      });
      tail = pending.catch(() => undefined);
      return pending;
    };
    // The control writer atomically replaces the file, so follow its name in the parent directory.
    const watcher = watch(dirname(local), { persistent: false, signal: lifetime.signal }, (_event, filename) => {
      if (filename !== null && filename !== name) return;
      void flush(lifetime.signal);
    });
    watcher.once("error", () => lifetime.abort());
    return { close: () => lifetime.abort(), control: local === environment["JOKO_PI_CONTROL_FILE"], flush };
  });
}

async function runtimeControlContent(local: string, childRuntimeGeneration?: number): Promise<Buffer> {
  let content = await readFile(local);
  if (content.byteLength > MAXIMUM_SYNC_FILE_BYTES) {
    throw new Error("Remote Pi runtime control exceeded its safety limit.");
  }
  if (childRuntimeGeneration === undefined) return content;
  let value: unknown;
  try {
    value = JSON.parse(content.toString("utf8")) as unknown;
  } catch {
    throw new Error("Remote Pi runtime control is malformed.");
  }
  if (!isPlainRecord(value) || !Number.isSafeInteger(value["generation"])) {
    throw new Error("Remote Pi runtime control failed its generation schema fence.");
  }
  content = Buffer.from(`${JSON.stringify({ ...value, generation: childRuntimeGeneration })}\n`, "utf8");
  if (content.byteLength > MAXIMUM_SYNC_FILE_BYTES) {
    throw new Error("Remote Pi runtime control exceeded its safety limit.");
  }
  return content;
}

const sessionMirrorWrites = new Map<string, Set<Promise<void>>>();
const mirrorKey = (path: string) => remotePathsFor(path) === win32 ? path.toLowerCase() : path;

async function trackSessionMirrorWrite(path: string, write: () => Promise<void>): Promise<void> {
  const key = mirrorKey(path);
  const writes = sessionMirrorWrites.get(key) ?? new Set<Promise<void>>();
  sessionMirrorWrites.set(key, writes);
  const current = Promise.resolve().then(write);
  writes.add(current);
  try { await current; }
  finally {
    writes.delete(current);
    if (writes.size === 0) sessionMirrorWrites.delete(key);
  }
}

export async function syncRemotePiMirror(
  files: RemoteFileTransportPort,
  remoteRoot: string,
  localRoot: string,
  kind: "sessions" | "artifacts",
  budget = { files: 0, bytes: 0, directories: 0 }
): Promise<void> {
  await mkdir(localRoot, { recursive: true });
  const root = await realpath(localRoot);
  const paths = remotePathsFor(remoteRoot);
  const visit = async (remoteDirectory: string, localDirectory: string, depth: number): Promise<void> => {
    if (depth > 32) throw new Error("Remote session tree is too deep.");
    const listing = files.list(remoteDirectory);
    const entries = kind === "artifacts" ? await listing.catch(() => []) : await listing;
    for (const entry of entries) {
      if (kind === "artifacts" && entry.kind !== "file") continue;
      if (!canMirrorRemoteEntry(entry.name)) {
        if (kind === "artifacts") continue;
        throw new Error("Remote session entry name is invalid.");
      }
      const remote = paths.join(remoteDirectory, entry.name);
      const local = resolve(localDirectory, entry.name);
      if (dirname(local) !== localDirectory) throw new Error("Remote Pi synchronization left its local mirror directory.");
      if (entry.kind === "directory") {
        if (++budget.directories > MAXIMUM_SYNC_FILES) throw new Error("Remote Pi synchronization exceeded its directory limit.");
        await assertMirrorDirectory(localDirectory);
        await mkdir(local, { recursive: true });
        await assertMirrorDirectory(local);
        await visit(remote, local, depth + 1);
      } else if (entry.kind === "file" && (kind === "artifacts" || entry.name.endsWith(".jsonl"))) {
        if (++budget.files > MAXIMUM_SYNC_FILES) throw new Error("Remote Pi synchronization exceeded its file limit.");
        const remaining = Math.min(MAXIMUM_SYNC_FILE_BYTES, MAXIMUM_SYNC_BYTES - budget.bytes);
        // The transport uses positive read limits. An empty file still fits an exhausted byte budget.
        const publish = async () => {
          const content = await files.read({ path: remote, maximumBytes: Math.max(1, remaining) });
          if (content.byteLength > remaining) throw new Error("Remote Pi synchronization exceeded its byte limit.");
          budget.bytes += content.byteLength;
          await publishMirroredFile(local, content);
        };
        if (kind === "sessions") await trackSessionMirrorWrite(remote, publish);
        else await publish();
      }
    }
  };
  await visit(remoteRoot, root, 0);
}

async function publishMirroredFile(local: string, content: Uint8Array): Promise<void> {
  const directory = dirname(local);
  await assertMirrorDirectory(directory);
  const temporary = `${local}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(content);
      await handle.chmod(0o600);
    } finally { await handle.close(); }
    await assertMirrorDirectory(directory);
    await rename(temporary, local);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function assertMirrorDirectory(directory: string): Promise<void> {
  if (relative(directory, await realpath(directory)) !== "") throw new Error("Remote Pi mirror directory changed.");
}

function canMirrorRemoteEntry(name: string): boolean {
  if (!name || name === "." || name === ".." || /[/\\\0]/u.test(name) || win32.parse(name).root) return false;
  return process.platform !== "win32" || !(/[<>:"|?*\x01-\x1f]|[. ]$/u.test(name)
    || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)/iu.test(name));
}

function remoteCommand(
  localCommand: string,
  args: string[],
  remoteRuntime: string,
  pathMap: Map<string, string>,
  stagingPlans: RemoteStagingPlan[],
  snapshot?: LocalAssetSnapshot
): string {
  const executableName = basename(localCommand).replace(/\.exe$/iu, "");
  if (executableName.toLowerCase() === "electron") return "node";
  if (!isAbsolute(localCommand)) return localCommand;
  if (executableName.toLowerCase() === "node") return "node";
  const paths = remotePathsFor(remoteRuntime);
  const release = snapshot?.entries.some(entry => entry.managedPiExecutable === true) === true;
  const remoteRoot = release ? paths.join(remoteRuntime, "bin", snapshot!.digest) : paths.join(remoteRuntime, "bin");
  const remote = paths.join(remoteRoot, safeRemoteName(executableName));
  stagingPlans.push({
    local: release ? dirname(resolve(localCommand)) : resolve(localCommand),
    remote: release ? remoteRoot : remote,
    ...(snapshot === undefined ? {} : { snapshot })
  });
  pathMap.set(resolve(localCommand), remote);
  if (args[0] !== undefined && isAbsolute(args[0])) args[0] = rewriteLocalPath(args[0], pathMap);
  return remote;
}

function rewriteRemoteEnvironment(
  environment: Readonly<NodeJS.ProcessEnv>,
  pathMap: ReadonlyMap<string, string>
): Readonly<Record<string, string>> {
  const excluded = new Set([
    "Path", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "ProgramFiles", "ProgramFiles(x86)",
    "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ELECTRON_RUN_AS_NODE"
  ]);
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment)) {
    if (value === undefined || excluded.has(name)) continue;
    if (name === "PATH" && /^[A-Za-z]:[\\/]/u.test(value)) continue;
    if (name === MANAGED_SUBAGENT_NODE_ENV) {
      result[name] = MANAGED_NODE_EXECUTABLE_LAUNCH_MARKER;
      continue;
    }
    if (name === NATIVE_AUTH_RESERVATION_TOKEN_ENV) {
      optionalNativeAuthReservationToken(value);
      result[name] = NATIVE_AUTH_RESERVATION_LAUNCH_MARKER;
      continue;
    }
    result[name] = rewriteExactMappedPath(value, pathMap) ?? rewriteText(value, pathMap);
  }
  return result;
}

function rewriteLocalPath(value: string, pathMap: ReadonlyMap<string, string>): string {
  const absolute = resolve(value);
  for (const [local, remote] of sortedPathMap(pathMap)) {
    if (absolute === local) return remote;
    const child = relative(local, absolute);
    if (child !== "" && !child.startsWith("..") && !isAbsolute(child)) {
      return remotePathsFor(remote).join(remote, ...child.split(sep));
    }
  }
  return value;
}

function rewriteText(value: string, pathMap: ReadonlyMap<string, string>): string {
  let output = value;
  for (const [from, to] of sortedPathMap(pathMap)) {
    output = output.split(from).join(to);
    output = output.split(from.replace(/\\/gu, "/")).join(to);
  }
  return output;
}

function rewriteProtocolLine(value: string, pathMap: ReadonlyMap<string, string>): string {
  const newline = value.endsWith("\n") ? "\n" : "";
  const source = newline === "" ? value : value.slice(0, -1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch {
    return rewriteText(value, pathMap);
  }
  return `${JSON.stringify(rewriteJsonStrings(parsed, pathMap, 0))}${newline}`;
}

function rewriteJsonStrings(
  value: unknown,
  pathMap: ReadonlyMap<string, string>,
  depth: number
): unknown {
  if (depth > 64) throw new Error("Remote Pi protocol value is too deeply nested.");
  if (typeof value === "string") return rewriteExactMappedPath(value, pathMap) ?? rewriteText(value, pathMap);
  if (Array.isArray(value)) return value.map((entry) => rewriteJsonStrings(entry, pathMap, depth + 1));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([name, entry]) => [
      name,
      rewriteJsonStrings(entry, pathMap, depth + 1)
    ]));
  }
  return value;
}

function sortedPathMap(pathMap: ReadonlyMap<string, string>): readonly (readonly [string, string])[] {
  return [...pathMap.entries()].sort((left, right) => right[0].length - left[0].length);
}

function rewriteExactMappedPath(value: string, pathMap: ReadonlyMap<string, string>): string | undefined {
  const comparable = value.replace(/\\/gu, "/");
  for (const [from, to] of sortedPathMap(pathMap)) {
    const comparableFrom = from.replace(/\\/gu, "/");
    if (comparable === comparableFrom) return to;
    if (!comparable.startsWith(`${comparableFrom}/`)) continue;
    const suffix = comparable.slice(comparableFrom.length + 1).split("/");
    return remotePathsFor(to).join(to, ...suffix);
  }
  return undefined;
}

function invertedPathMap(pathMap: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  return new Map([...pathMap.entries()].map(([local, remote]) => [remote, local]));
}

function requiredEnvironment(environment: Readonly<NodeJS.ProcessEnv>, name: string): string {
  const value = environment[name];
  if (value === undefined || value === "") throw new Error("Remote Pi runtime metadata is incomplete.");
  return value;
}

function exactDigestEnvironment(environment: Readonly<NodeJS.ProcessEnv>, name: string): string {
  return exactDigest(requiredEnvironment(environment, name), name);
}

function exactRuntimeGeneration(environment: Readonly<NodeJS.ProcessEnv>): number {
  const value = requiredEnvironment(environment, "JOKO_PI_GENERATION");
  if (!/^(?:0|[1-9][0-9]{0,14})$/u.test(value)) {
    throw new Error("Remote Pi runtime generation is invalid.");
  }
  const generation = Number(value);
  if (!Number.isSafeInteger(generation)) throw new Error("Remote Pi runtime generation is invalid.");
  return generation;
}

function optionalNativeAuthReservationToken(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!/^[A-Za-z0-9_-]{43}$/u.test(value)) {
    throw new Error("Remote Pi native auth reservation token is invalid.");
  }
  return value;
}

function remotePiProcessLaunchHash(input: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}): string {
  return remotePiLaunchHash({
    ...input,
    env: normalizedBrokerLaunchEnvironment(input.env)
  });
}

interface RemoteCompatibilityAsset {
  readonly role: string;
  readonly name: string;
  readonly digest: string;
}

function remotePiCompatibilityHash(input: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly remoteRuntime: string;
  readonly assets: readonly RemoteCompatibilityAsset[];
}): string {
  const args: string[] = [];
  for (let index = 0; index < input.args.length; index += 1) {
    const value = input.args[index]!;
    if (value === "--session" || value === "--session-id") {
      if (input.args[index + 1] === undefined) {
        throw new Error("Remote Pi session selector is incomplete.");
      }
      args.push("--session", "<joko-broker-session-selector>");
      index += 1;
      continue;
    }
    args.push(normalizeCompatibilityRuntimePath(value, input.remoteRuntime));
  }
  const environment = Object.entries(normalizedBrokerLaunchEnvironment(input.env))
    .map(([name, value]) => [name, normalizeCompatibilityRuntimePath(value, input.remoteRuntime)] as const)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  const assets = [...input.assets].sort((left, right) =>
    left.role.localeCompare(right.role) || left.name.localeCompare(right.name) || left.digest.localeCompare(right.digest));
  return createHash("sha256").update(JSON.stringify({
    command: normalizeCompatibilityRuntimePath(input.command, input.remoteRuntime),
    args,
    cwd: input.cwd,
    environment,
    assets
  })).digest("hex");
}

function normalizeCompatibilityRuntimePath(value: string, runtimeRoot: string): string {
  const prefix = `${runtimeRoot}/assets/`;
  if (!value.startsWith(prefix)) return value;
  const suffix = value.slice(prefix.length);
  const slash = suffix.indexOf("/");
  const head = slash < 0 ? suffix : suffix.slice(0, slash);
  const tail = slash < 0 ? "" : suffix.slice(slash);
  const normalizedHead = head.replace(/^[a-f0-9]{64}-/u, "<content-role>-");
  return `<joko-broker-runtime>/assets/${normalizedHead}${tail}`;
}

function compatibilityAssetRole(
  command: string,
  args: readonly string[],
  index: number
): string | undefined {
  const previous = args[index - 1];
  if (previous === "--extension") return `extension:${index}`;
  if (previous === "--skill") return `skill:${index}`;
  if (previous === "--prompt-template") return `prompt-template:${index}`;
  if (index === 0 && /^(?:node|electron)(?:\.exe)?$/iu.test(basename(command))) return "entrypoint";
  return undefined;
}

async function snapshotPublishedPi(root: string): Promise<LocalAssetSnapshot> {
  // Keep the bundle's external imports and the managed bridge's published
  // option resolver alongside the bundle, using the installed dependency bytes.
  const packages = await snapshotPublishedPiPackages(root, PI_PUBLISHED_RUNTIME_FILES);
  return createLocalAssetSnapshot([
    { path: "", kind: "directory", mode: 0o700 },
    ...packages,
    { path: PI_PUBLISHED_ENTRY, kind: "file", mode: 0o600, content: Buffer.from(PI_PUBLISHED_LAUNCHER) }
  ]);
}

async function snapshotStandaloneSshPi(root: string): Promise<LocalAssetSnapshot> {
  const release = await snapshotLocalCompatibilityAsset(root, "pi_release");
  const manifest = release.entries.find(entry => entry.path === "package.json")?.content;
  if (manifest === undefined || manifest.byteLength > 64 * 1024) {
    throw new Error("Remote Pi release manifest is unavailable.");
  }
  const candidate: unknown = JSON.parse(manifest.toString("utf8"));
  const installed: unknown = JSON.parse(await readFile(join(PUBLISHED_PI_PACKAGE_ROOT, "package.json"), "utf8"));
  if (!isPlainRecord(candidate) || !isPlainRecord(installed) || candidate["name"] !== PUBLISHED_PI_PACKAGE_NAME
    || typeof installed["version"] !== "string" || candidate["version"] !== installed["version"]) {
    throw new Error("Remote Pi release does not match the managed bridge's published runtime dependencies.");
  }
  // The standalone binary bundles its extension loader. The bridge imports
  // this matching published option helper from the staged release root.
  const packages = await snapshotPublishedPiPackages(PUBLISHED_PI_PACKAGE_ROOT, PI_MANAGED_BRIDGE_PACKAGES);
  return createLocalAssetSnapshot([...release.entries, ...packages]);
}

async function snapshotPublishedPiPackages(
  root: string,
  packages: Readonly<Record<string, readonly string[]>>
): Promise<readonly LocalAssetSnapshotEntry[]> {
  const entries: LocalAssetSnapshotEntry[] = [];
  const directories = new Set<string>();
  for (const [name, members] of Object.entries(packages)) {
    const owner = name === PI_TELEMETRY_PACKAGE ? await installedPiPackageRoot(root, PI_AI_PACKAGE) : root;
    const packageRoot = name === PUBLISHED_PI_PACKAGE_NAME ? root : await installedPiPackageRoot(owner, name);
    for (const member of members) {
      const destination = `node_modules/${name}/${member}`;
      let parent = "";
      for (const part of destination.split("/").slice(0, -1)) {
        parent = parent === "" ? part : `${parent}/${part}`;
        if (directories.has(parent)) continue;
        directories.add(parent);
        entries.push({ path: parent, kind: "directory", mode: 0o700 });
      }
      const snapshot = await snapshotLocalCompatibilityAsset(join(packageRoot, member), "published_package");
      entries.push(...snapshot.entries.map(entry => ({
        ...entry, path: entry.path === "" ? destination : `${destination}/${entry.path}`
      })));
    }
  }
  return entries;
}

async function installedPiPackageRoot(owner: string, name: string): Promise<string> {
  try { return await realpath(join(owner, "node_modules", name)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return realpath(join(dirname(dirname(owner)), name));
  }
}

async function snapshotLocalCompatibilityAsset(root: string, kind?: "pi_release" | "published_package"): Promise<LocalAssetSnapshot> {
  const entries: LocalAssetSnapshotEntry[] = [];
  const budget = { files: 0, bytes: 0 };
  const visit = async (path: string, relativePath: string, depth: number): Promise<void> => {
    if (depth > 64) throw new Error("Remote Pi compatibility asset tree is too deep.");
    const info = await lstat(path);
    if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
      throw new Error("Remote Pi compatibility assets must be regular files or directories.");
    }
    const releaseMembers = kind === "pi_release" ? PI_RELEASE_STARTUP_MEMBERS[relativePath] : undefined;
    if (kind === "pi_release" && info.isDirectory() !== (releaseMembers !== undefined)) {
      throw new Error("Remote Pi release startup assets have an unexpected layout.");
    }
    if (info.isDirectory()) {
      entries.push({ path: relativePath, kind: "directory", mode: info.mode });
      const names = releaseMembers ?? (await readdir(path)).sort((left, right) => left.localeCompare(right));
      for (const name of names) {
        if (!/^[^/\\\0]+$/u.test(name)) throw new Error("Remote Pi compatibility asset name is invalid.");
        if (kind === "published_package" && /(?:\.d\.[cm]?ts|\.map)$/u.test(name)) continue;
        await visit(resolve(path, name), relativePath === "" ? name : `${relativePath}/${name}`, depth + 1);
      }
      const after = await lstat(path);
      if (
        !after.isDirectory() || after.isSymbolicLink() || info.dev !== after.dev || info.ino !== after.ino ||
        info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs
      ) throw new Error("Remote Pi compatibility asset changed while it was snapshotted.");
      return;
    }
    budget.files += 1;
    budget.bytes += info.size;
    const managedPiExecutable = kind === "pi_release" && relativePath === "pi";
    if (
      budget.files > MAXIMUM_SYNC_FILES || budget.bytes > MAXIMUM_SYNC_BYTES ||
      info.size > (managedPiExecutable ? MAXIMUM_MANAGED_PI_EXECUTABLE_BYTES : MAXIMUM_SYNC_FILE_BYTES)
    ) throw new Error("Remote Pi compatibility asset digest exceeded its safety limit.");
    const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
    const handle = await open(path, fsConstants.O_RDONLY | noFollow);
    try {
      const opened = await handle.stat();
      // A pinned pnpm package can share hardlinked bytes with its content store.
      if (!opened.isFile() || (kind !== "published_package" && opened.nlink !== 1)) {
        throw new Error("Remote Pi compatibility asset has an unsafe file type or link count.");
      }
      assertStableResourceFile(info, opened);
      const content = Buffer.allocUnsafe(opened.size);
      for (let offset = 0; offset < content.byteLength;) {
        const { bytesRead } = await handle.read(content, offset, content.byteLength - offset, offset);
        if (bytesRead === 0) throw new Error("Remote Pi compatibility asset ended before its recorded size.");
        offset += bytesRead;
      }
      assertStableResourceFile(opened, await handle.stat());
      const pathAfterRead = await lstat(path);
      if (!pathAfterRead.isFile() || pathAfterRead.isSymbolicLink()) {
        throw new Error("Remote Pi compatibility asset changed while it was snapshotted.");
      }
      assertStableResourceFile(opened, pathAfterRead);
      if (managedPiExecutable && (content.byteLength < 20 || content.readUInt32BE(0) !== 0x7f454c46
        || content[4] !== 2 || content[5] !== 1 || ![0x3e, 0xb7].includes(content.readUInt16LE(18)))) {
        throw new Error("Remote Pi release requires a Linux x64 or arm64 executable.");
      }
      entries.push({ path: relativePath, kind: "file", mode: opened.mode, content, ...(managedPiExecutable ? { managedPiExecutable: true } : {}) });
    } finally {
      await handle.close();
    }
  };
  await visit(root, "", 0);
  return createLocalAssetSnapshot(entries);
}

function localAssetSubsnapshot(snapshot: LocalAssetSnapshot, relativePath: string): LocalAssetSnapshot {
  const accepted = relativePath.replace(/\\/gu, "/");
  if (
    accepted === "" || accepted.startsWith("/") || accepted.endsWith("/") ||
    accepted.split("/").some((part) => part === "" || part === "." || part === "..")
  ) throw new Error("Remote Pi compatibility asset subpath is invalid.");
  const selected = snapshot.entries
    .filter((entry) => entry.path === accepted || entry.path.startsWith(`${accepted}/`))
    .map((entry): LocalAssetSnapshotEntry => ({
      ...entry,
      path: entry.path === accepted ? "" : entry.path.slice(accepted.length + 1)
    }));
  if (selected.length === 0 || selected[0]?.path !== "") {
    throw new Error("Remote Pi compatibility asset subpath is unavailable.");
  }
  return createLocalAssetSnapshot(selected);
}

function createLocalAssetSnapshot(entries: readonly LocalAssetSnapshotEntry[]): LocalAssetSnapshot {
  const hash = createHash("sha256");
  for (const entry of entries) {
    if (entry.kind === "directory") {
      hash.update(`d\0${entry.path}\0`);
      continue;
    }
    const content = entry.content!;
    hash.update(`f\0${entry.path}\0${String(entry.mode & 0o111)}\0${String(content.byteLength)}\0`);
    hash.update(content);
  }
  return { digest: hash.digest("hex"), entries };
}

function localAssetSingleFileSha256(snapshot: LocalAssetSnapshot): string {
  const [entry] = snapshot.entries;
  if (snapshot.entries.length !== 1 || entry?.kind !== "file" || entry.path !== "") {
    throw new Error("Remote Pi trusted runner snapshot is not a single regular file.");
  }
  return createHash("sha256").update(entry.content!).digest("hex");
}

function assertStableResourceFile(left: Stats, right: Stats): void {
  if (
    left.dev !== right.dev || left.ino !== right.ino || left.nlink !== right.nlink ||
    left.size !== right.size || left.mtimeMs !== right.mtimeMs || left.ctimeMs !== right.ctimeMs
  ) throw new Error("Remote runtime resource changed while it was read.");
}

function normalizedBrokerLaunchEnvironment(
  environment: Readonly<Record<string, string>>
): Readonly<Record<string, string>> {
  return {
    ...environment,
    JOKO_PI_MCP_TOKEN: MANAGED_BEARER_LAUNCH_MARKER,
    JOKO_PI_GENERATION: MANAGED_GENERATION_LAUNCH_MARKER,
    JOKO_PI_SPAWN_IDENTITY: MANAGED_SPAWN_IDENTITY_LAUNCH_MARKER,
    ...(environment[MANAGED_SUBAGENT_NODE_ENV] === undefined ? {} : {
      [MANAGED_SUBAGENT_NODE_ENV]: MANAGED_NODE_EXECUTABLE_LAUNCH_MARKER
    }),
    ...(environment[NATIVE_AUTH_RESERVATION_TOKEN_ENV] === undefined ? {} : {
      [NATIVE_AUTH_RESERVATION_TOKEN_ENV]: NATIVE_AUTH_RESERVATION_LAUNCH_MARKER
    })
  };
}

function stableIdentity(...values: readonly string[]): string {
  return createHash("sha256").update(values.join("\0")).digest("hex").slice(0, 32);
}

function remotePlatformPaths(pathStyle: "posix" | "win32"): PlatformPath {
  return pathStyle === "win32" ? win32 : remotePath;
}

function remotePathsFor(path: string): PlatformPath {
  return path.startsWith("/") ? remotePath : win32;
}

function remoteNodeExecutableFor(binding: RemoteWorkspaceBinding): string {
  return binding.kind === "device_peer" ? DEVICE_PEER_RUNTIME_EXECUTABLES.node : "node";
}

function safeRemoteName(value: string): string {
  const accepted = value.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 128);
  return accepted === "" ? "resource" : accepted;
}

function isLoopback(value: string): boolean {
  return value === "127.0.0.1" || value === "::1" || value === "[::1]" || value === "localhost";
}

function normalizeLoopback(value: string): "127.0.0.1" | "::1" | "localhost" {
  if (value === "::1" || value === "[::1]") return "::1";
  return value === "localhost" ? "localhost" : "127.0.0.1";
}
