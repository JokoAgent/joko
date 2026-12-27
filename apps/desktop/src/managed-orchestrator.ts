import { createConnectionFetch } from "@joko/connection-transport";
import { createConnectTransport } from "@joko/connection-transport/node";
import { createClient } from "@connectrpc/connect";
import { ConnectionService, ExtensionService } from "@joko/contracts";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { request as createHttpRequest, type IncomingMessage } from "node:http";
import { createConnection, createServer, isIP } from "node:net";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";

import {
  DESKTOP_BOOTSTRAP_MAX_TTL_MS,
  DESKTOP_OPERATIONAL_DATABASE_CORRUPTED_EXIT,
  DESKTOP_HOST_AUTHORIZATION_HEADER,
  DesktopBootstrapFrameDecoder,
  createDesktopBootstrapCommit,
  createDesktopBootstrapRequest,
  deriveDesktopHostAuthorizationKey,
  decodeDesktopBootstrapCommittedPayload,
  decodeDesktopBootstrapResponsePayload,
  encodeDesktopBootstrapCommitFrame,
  encodeDesktopBootstrapRequestFrame,
  verifyDesktopBootstrapCommitted,
  verifyDesktopBootstrapResponse,
  type DesktopBootstrapCommit,
  type DesktopBootstrapCommitted,
  type DesktopBootstrapRequest,
  type DesktopBootstrapResponse
} from "@joko/contracts/desktop-bootstrap";
import {
  MANAGED_OUTBOUND_PROXY_ENVIRONMENT_KEYS,
  MANAGED_OUTBOUND_PROXY_SNAPSHOT_ENV,
  MANAGED_OUTBOUND_PROXY_TARGETS,
  decodeManagedOutboundProxySnapshot,
  encodeManagedOutboundProxySnapshot,
  hasManagedOutboundProxyEnvironment,
  type ManagedOutboundProxyVerdict
} from "@joko/contracts/managed-outbound-proxy";

import { atomicWritePrivateFile, ensurePrivateDirectory, readPrivateFile } from "@joko/device-peer/private-files";

export const MANAGED_ORCHESTRATOR_PUBLIC_PORT = 4318;
export const MANAGED_ORCHESTRATOR_INTERNAL_PORT = 4317;
export const MANAGED_ORCHESTRATOR_START_TIMEOUT_MS = DESKTOP_BOOTSTRAP_MAX_TTL_MS;
const MANAGED_OUTBOUND_PROXY_RESOLVE_TIMEOUT_MS = 2_000;
const MANAGED_ORCHESTRATOR_TERMINATION_CONFIRMATION_TIMEOUT_MS = 5_000;

export interface ManagedOrchestratorConnection {
  /** The Web connection profile ID is always the current durable Connection ID. */
  readonly profileId: string;
  readonly deviceId: string;
  readonly serverId: string;
  readonly name: string;
  readonly origin: string;
  readonly endpointPublicKey?: string;
}

export interface ManagedOrchestratorRuntime {
  readonly connection: ManagedOrchestratorConnection;
  /** One-shot move into safeStorage or main-process volatile memory. */
  readonly takeAuthKey: () => string;
  /** Main-process-only volatile authority; available only after bootstrap commit. */
  readonly readDesktopHostAuthKey: () => string;
  readonly processId?: number;
  readonly whenExited?: Promise<number | null>;
  /** Complete only after safeStorage and managed profile metadata are durable. */
  readonly commit: () => Promise<void>;
  /** Release bootstrap pipes and unref the daemon without stopping workloads. */
  readonly release: () => void;
  /** Explicit service-management/test cleanup, including bundled Desktop tray exit. */
  readonly stop: () => Promise<void>;
}

export class ManagedOrchestratorDatabaseCorruptionError extends Error {
  constructor() {
    super("The local operational database requires recovery.");
    this.name = "ManagedOrchestratorDatabaseCorruptionError";
  }
}

export async function isManagedOrchestratorDatabaseQuarantined(dataDirectory: string): Promise<boolean> {
  try {
    const marker = await readPrivateFile(resolve(dataDirectory, "orchestrator.db.corruption"));
    return marker !== undefined && Buffer.from(marker).equals(Buffer.from("1\n"));
  } catch { return false; }
}

export async function publishManagedExtensionHostLocale(options: {
  readonly runtime: ManagedOrchestratorRuntime;
  readonly locale: string;
  readonly sequence: bigint;
  readonly readAuthKey: (profileId: string) => Promise<string | undefined>;
  readonly isCurrent: () => boolean;
}): Promise<void> {
  const { runtime, locale, sequence, isCurrent } = options;
  if (!isCurrent()) return;
  const connection = runtime.connection;
  const transport = createConnectTransport({ baseUrl: connection.origin, endpointPublicKey: connection.endpointPublicKey,
    httpVersion: "1.1", useBinaryFormat: true, defaultTimeoutMs: 3_000 });
  const identity = await createClient(ConnectionService, transport).getServerInfo({});
  if (!isCurrent()) return;
  if (identity.server?.serverId !== connection.serverId) throw new Error("The managed extension host identity changed.");
  const key = await options.readAuthKey(connection.profileId);
  if (!isCurrent()) return;
  if (!key) throw new Error("The managed extension host authorization is unavailable.");
  await createClient(ExtensionService, transport).setDesktopExtensionHostLocale({ locale, changeSequence: sequence }, {
    headers: { authorization: `Bearer ${key}`, [DESKTOP_HOST_AUTHORIZATION_HEADER]: `Bearer ${runtime.readDesktopHostAuthKey()}` }
  });
}

export type ManagedOrchestratorProbeResult =
  | "authenticated"
  | "absent"
  | "serviceUnavailable"
  | "identityConflict"
  | "credentialUnavailable"
  | "credentialRejected";

export type ManagedOrchestratorAdoptionResult =
  | "verified"
  | "serviceUnavailable"
  | "identityConflict"
  | "credentialUnavailable"
  | "credentialRejected"
  | "connectionMismatch";

/**
 * A service-unavailable saved endpoint may be respawned only after Desktop has
 * itself confirmed the owned child stopped (for example, a failed update apply).
 * An absent endpoint remains the normal crash-recovery bootstrap path.
 */
export function canRespawnManagedOrchestratorAfterProbe(
  probe: ManagedOrchestratorProbeResult,
  controlledStopConfirmed: boolean
): boolean {
  return probe === "absent" || (probe === "serviceUnavailable" && controlledStopConfirmed);
}

export class ManagedOrchestratorAuthorizationUnavailableError extends Error {
  constructor() {
    super("The saved managed Orchestrator authorization is unavailable.");
    this.name = "ManagedOrchestratorAuthorizationUnavailableError";
  }
}

interface SpawnedManagedOrchestrator {
  readonly child: ChildProcess;
  readonly requestPipe: Writable;
  readonly responsePipe: Readable;
}

export interface StartManagedOrchestratorOptions {
  readonly expectedEndpointPublicKey?: string;
  readonly orchestratorEntryPath: string;
  readonly dataDirectory: string;
  readonly workspaceRoot: string;
  readonly deviceId: string;
  readonly defaultDeviceName: string;
  readonly appVersion: string;
  readonly platform?: string;
  readonly parentPid?: number;
  readonly publicPort?: number;
  readonly internalPort?: number;
  readonly executablePath?: string;
  /** Trusted development-only ESM import hook, resolved by the Desktop host. */
  readonly nodeImportPath?: string;
  /** Electron-owned resource root; never accepted through the child environment allowlist. */
  readonly resourcesDirectory?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly ephemeral?: boolean;
  readonly computerDriverMaintenance?: boolean;
  readonly previousConnection?: {
    readonly connectionId: string;
    readonly authKey: string;
  };
  readonly spawnChild?: (executable: string, args: readonly string[], options: SpawnOptions) => SpawnedManagedOrchestrator;
}

export async function loadOrCreateManagedOrchestratorDeviceId(path: string): Promise<string> {
  const existing = await readPrivateFile(path);
  if (existing !== undefined) {
    const value = decodeUuid(existing);
    existing.fill(0);
    return value;
  }
  const deviceId = randomUUID();
  await persistManagedOrchestratorDeviceId(path, deviceId);
  return deviceId;
}

export async function persistManagedOrchestratorDeviceId(path: string, deviceId: string): Promise<void> {
  const normalized = normalizedUuid(deviceId);
  const bytes = Buffer.from(`${normalized}\n`, "utf8");
  try {
    await atomicWritePrivateFile(path, bytes);
  } finally {
    bytes.fill(0);
  }
}

/** Reserve an available pair immediately before spawning the child service. */
export async function selectManagedOrchestratorPorts(): Promise<{
  readonly publicPort: number;
  readonly internalPort: number;
}> {
  const publicPort = await selectLoopbackPort(MANAGED_ORCHESTRATOR_PUBLIC_PORT);
  const internalPort = await selectLoopbackPort(
    MANAGED_ORCHESTRATOR_INTERNAL_PORT === publicPort ? 0 : MANAGED_ORCHESTRATOR_INTERNAL_PORT,
    new Set([publicPort])
  );
  return { publicPort, internalPort };
}

export async function startManagedOrchestrator(options: StartManagedOrchestratorOptions): Promise<ManagedOrchestratorRuntime> {
  const entryPath = resolve(options.orchestratorEntryPath);
  const dataDirectory = resolve(options.dataDirectory);
  const workspaceRoot = resolve(options.workspaceRoot);
  const resourcesDirectory = options.resourcesDirectory === undefined
    ? undefined
    : resolve(options.resourcesDirectory);
  const nodeImportPath = options.nodeImportPath === undefined
    ? undefined
    : resolve(options.nodeImportPath);
  if (!isAbsolute(options.orchestratorEntryPath) || entryPath !== options.orchestratorEntryPath) throw startupUnavailable();
  if (resourcesDirectory !== undefined &&
    (!isAbsolute(options.resourcesDirectory!) || resourcesDirectory !== options.resourcesDirectory)) {
    throw startupUnavailable();
  }
  await assertRegularEntry(entryPath);
  if (nodeImportPath !== undefined) {
    if (!isAbsolute(options.nodeImportPath!) || nodeImportPath !== options.nodeImportPath) throw startupUnavailable();
    await assertRegularEntry(nodeImportPath);
  }
  await ensurePrivateDirectory(dataDirectory);
  const publicPort = validPort(options.publicPort ?? MANAGED_ORCHESTRATOR_PUBLIC_PORT);
  const internalPort = validPort(options.internalPort ?? MANAGED_ORCHESTRATOR_INTERNAL_PORT);
  if (publicPort === internalPort) throw startupUnavailable();
  const executable = options.executablePath ?? await resolveManagedOrchestratorExecutable(entryPath);
  const parentPid = validPid(options.parentPid ?? process.pid);
  const now = options.now ?? Date.now;
  const request = createDesktopBootstrapRequest({
    parentPid,
    deviceId: options.deviceId,
    defaultDeviceName: options.defaultDeviceName,
    platform: options.platform ?? process.platform,
    appVersion: options.appVersion,
    ttlMs: MANAGED_ORCHESTRATOR_START_TIMEOUT_MS,
    ...(options.previousConnection === undefined ? {} : { previousConnection: options.previousConnection })
  }, { now });
  const origin = `http://127.0.0.1:${publicPort}`;
  const environment: NodeJS.ProcessEnv = {
    ...managedOrchestratorEnvironment(options.environment ?? process.env),
    ELECTRON_RUN_AS_NODE: "1",
    JOKO_DATA_DIR: dataDirectory,
    JOKO_HOST: "127.0.0.1",
    JOKO_PORT: String(publicPort),
    JOKO_INTERNAL_PORT: String(internalPort),
    JOKO_PUBLIC_ORIGIN: origin,
    JOKO_ALLOW_INSECURE_LOOPBACK: "1",
    JOKO_ALLOW_INSECURE_LAN: "0",
    JOKO_LAN_DISCOVERY: "0",
    JOKO_WORKSPACE_ROOT: workspaceRoot,
    JOKO_WORKSPACE_NAME: "Local workspace",
    JOKO_WORKSPACE_TRUSTED: "0",
    ...(resourcesDirectory === undefined ? {} : { JOKO_DESKTOP_RESOURCES_PATH: resourcesDirectory }),
    ...(options.computerDriverMaintenance && options.ephemeral && resourcesDirectory && !nodeImportPath
      ? { JOKO_DESKTOP_DRIVER_MAINTENANCE: "1" } : {}),
    // The managed child is an API service. It must not accidentally publish a
    // second copy of the Desktop Web bundle from a process working directory.
    JOKO_WEB_DIR: resolve(dataDirectory, "no-public-web")
  };
  const ephemeral = options.ephemeral === true;
  const hostedArgument = ephemeral ? "--desktop-hosted-ephemeral" : "--desktop-hosted";
  const nodeArguments = nodeImportPath === undefined
    ? []
    : ["--import", pathToFileURL(nodeImportPath).href];
  const spawned = (options.spawnChild ?? spawnManagedOrchestratorChild)(executable, [...nodeArguments, entryPath, hostedArgument], {
    cwd: dataDirectory,
    env: environment,
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: true
  });
  const { child, requestPipe, responsePipe } = spawned;
  const whenExited = new Promise<number | null>(resolveExit => child.once("exit", resolveExit));
  try {
    const responsePromise = receiveResponse(responsePipe, child, MANAGED_ORCHESTRATOR_START_TIMEOUT_MS);
    await sendRequest(requestPipe, request);
    const response = await responsePromise;
    verifyDesktopBootstrapResponse(request, response, { now });
    if (response.origin !== origin) throw startupUnavailable();
    if (options.expectedEndpointPublicKey !== undefined && response.endpointPublicKey !== options.expectedEndpointPublicKey) throw new Error("Managed Orchestrator endpoint identity changed. Verify it through explicit node recovery.");
    let pendingAuthKey: string | undefined = response.authKey;
    let desktopHostAuthKey: string | undefined = deriveDesktopHostAuthorizationKey(request);
    let committed = false;
    let committing: Promise<void> | undefined;
    const processControl = createProcessControl(child, requestPipe, responsePipe,
      () => !committed || ephemeral);
    return {
      connection: {
        profileId: response.connectionId,
        deviceId: response.deviceId,
        serverId: response.serverId,
        name: "Local Joko",
        origin: response.origin,
        ...(response.endpointPublicKey === undefined ? {} : { endpointPublicKey: response.endpointPublicKey })
      },
      takeAuthKey: () => {
        const authKey = pendingAuthKey;
        if (authKey === undefined) throw new Error("The managed Orchestrator credential was already consumed.");
        pendingAuthKey = undefined;
        return authKey;
      },
      readDesktopHostAuthKey: () => {
        if (!committed || desktopHostAuthKey === undefined) {
          throw new Error("The managed Desktop host authorization is unavailable.");
        }
        return desktopHostAuthKey;
      },
      commit: () => {
        committing ??= (async () => {
          const confirmationPromise = receiveCommitted(responsePipe, child, MANAGED_ORCHESTRATOR_START_TIMEOUT_MS);
          const commit = createDesktopBootstrapCommit(request, response, { now });
          await sendCommit(requestPipe, commit);
          const confirmation = await confirmationPromise;
          verifyDesktopBootstrapCommitted(request, response, confirmation, { now });
          committed = true;
        })();
        return committing;
      },
      ...(child.pid === undefined ? {} : { processId: child.pid }),
      whenExited,
      release: () => {
        if (!committed) throw new Error("The managed Orchestrator bootstrap was not durably committed.");
        processControl.release();
      },
      stop: async () => {
        await processControl.stop();
        desktopHostAuthKey = undefined;
      }
    };
  } catch {
    responsePipe.destroy();
    requestPipe.destroy();
    // The pipe can end while the child is still releasing startup resources.
    await terminateManagedOrchestratorChild(child, 1_250);
    if (child.exitCode === DESKTOP_OPERATIONAL_DATABASE_CORRUPTED_EXIT) {
      throw new ManagedOrchestratorDatabaseCorruptionError();
    }
    throw startupUnavailable();
  }
}

/** Verify public identity before ever retrieving or sending the saved bearer. */
export async function probeManagedOrchestratorConnection(options: {
  readonly connection: ManagedOrchestratorConnection;
  readonly readAuthKey: (profileId: string) => Promise<string | undefined>;
  readonly fetch?: typeof fetch;
}): Promise<ManagedOrchestratorProbeResult> {
  if (options.fetch === undefined && options.connection.endpointPublicKey !== undefined
    && await managedLoopbackListenerAbsent(options.connection.origin)) return "absent";
  const fetchImpl = options.fetch ?? (options.connection.endpointPublicKey === undefined ? undefined : createConnectionFetch(options.connection));
  const identity = await connectJson(fetchImpl, options.connection.origin, "joko.v1.ConnectionService/GetServerInfo");
  if (identity.kind === "absent") return "absent";
  if (identity.kind === "indeterminate") return "serviceUnavailable";
  if (identity.status !== 200 || !isRecord(identity.body) ||
    !isRecord(identity.body["server"]) ||
    identity.body["server"]["serverId"] !== options.connection.serverId) return "identityConflict";
  let authKey: string | undefined;
  try {
    authKey = await options.readAuthKey(options.connection.profileId);
  } catch {
    return "credentialUnavailable";
  }
  if (authKey === undefined) return "credentialUnavailable";
  const authenticated = await connectJson(
    fetchImpl,
    options.connection.origin,
    "joko.v1.ConnectionService/ListConnections",
    authKey
  );
  if (authenticated.kind !== "response") return "serviceUnavailable";
  if (authenticated.status === 200) return "authenticated";
  if (authenticated.status === 401 || authenticated.status === 403) return "credentialRejected";
  return "serviceUnavailable";
}

/** Verify a freshly owner-paired Connection before it becomes Desktop's new
 * managed identity. The bearer is retrieved only after the public stable-ID
 * fence, and the authenticated catalog must contain the exact Connection and
 * Device returned by pairing. */
export async function verifyManagedOrchestratorAdoption(options: {
  readonly expectedServerId: string;
  readonly connection: ManagedOrchestratorConnection;
  readonly readAuthKey: (profileId: string) => Promise<string | undefined>;
  readonly fetch?: typeof fetch;
}): Promise<ManagedOrchestratorAdoptionResult> {
  if (options.connection.serverId !== options.expectedServerId) return "identityConflict";
  const fetchImpl = options.fetch ?? (options.connection.endpointPublicKey === undefined ? undefined : createConnectionFetch(options.connection));
  const identity = await connectJson(fetchImpl, options.connection.origin, "joko.v1.ConnectionService/GetServerInfo");
  if (identity.kind !== "response") return "serviceUnavailable";
  if (identity.status !== 200 || !isRecord(identity.body) || !isRecord(identity.body["server"]) ||
    identity.body["server"]["serverId"] !== options.expectedServerId) return "identityConflict";
  let authKey: string | undefined;
  try {
    authKey = await options.readAuthKey(options.connection.profileId);
  } catch {
    return "credentialUnavailable";
  }
  if (authKey === undefined) return "credentialUnavailable";
  const authenticated = await connectJson(
    fetchImpl,
    options.connection.origin,
    "joko.v1.ConnectionService/ListConnections",
    authKey
  );
  if (authenticated.kind !== "response") return "serviceUnavailable";
  if (authenticated.status === 401 || authenticated.status === 403) return "credentialRejected";
  if (authenticated.status !== 200 || !isRecord(authenticated.body) || !Array.isArray(authenticated.body["connections"])) {
    return "serviceUnavailable";
  }
  const matched = authenticated.body["connections"].some((value) => isRecord(value) &&
    value["connectionId"] === options.connection.profileId &&
    value["deviceId"] === options.connection.deviceId &&
    (value["state"] === 2 || value["state"] === "CONNECTION_STATE_CONNECTED"));
  return matched ? "verified" : "connectionMismatch";
}

/**
 * A previously managed installation may respawn only while its saved bearer
 * still exists. Durable Orchestrator state independently rejects revoked-only
 * Devices, so deleting the credential alone cannot silently mint a new
 * authority when the old endpoint is offline. The separate verified logout
 * lifecycle retires this metadata only after server-side revocation.
 */
export async function startManagedOrchestratorWithAuthorizationFence<T>(options: {
  readonly previous?: ManagedOrchestratorConnection;
  readonly readAuthKey: (profileId: string) => Promise<string | undefined>;
  readonly start: (previousConnection?: { readonly connectionId: string; readonly authKey: string }) => Promise<T>;
}): Promise<T> {
  let previousConnection: { readonly connectionId: string; readonly authKey: string } | undefined;
  if (options.previous !== undefined) {
    const existingAuthKey = await options.readAuthKey(options.previous.profileId);
    if (existingAuthKey === undefined || !/^[A-Za-z0-9_-]{43}$/u.test(existingAuthKey)) {
      throw new ManagedOrchestratorAuthorizationUnavailableError();
    }
    previousConnection = { connectionId: options.previous.profileId, authKey: existingAuthKey };
  }
  return options.start(previousConnection);
}

/**
 * Retires Desktop's restart authority only after the renderer has completed an
 * explicit server-side logout. Metadata is removed before the now-revoked
 * bearer so a crash can at worst leave an unreachable stale secret; it can
 * never leave saved authority pointing at a missing credential.
 */
export async function completeManagedOrchestratorLogout(options: {
  readonly expected: ManagedOrchestratorConnection;
  readonly readSavedConnection: () => Promise<ManagedOrchestratorConnection | undefined>;
  readonly deleteSavedConnection: () => Promise<void>;
  readonly deleteCredential: (profileId: string) => Promise<void>;
  readonly onCredentialCleanupFailure?: (error: unknown) => void;
}): Promise<void> {
  const saved = await options.readSavedConnection();
  if (saved === undefined || !sameManagedConnection(saved, options.expected)) {
    throw new Error("Managed Orchestrator logout no longer matches the saved restart authority.");
  }
  await options.deleteSavedConnection();
  try {
    await options.deleteCredential(options.expected.profileId);
  } catch (error) {
    options.onCredentialCleanupFailure?.(error);
  }
}

export async function completeVerifiedManagedOrchestratorLogout(options: {
  readonly verifyRevocation: () => Promise<ManagedOrchestratorProbeResult>;
  readonly completion: Parameters<typeof completeManagedOrchestratorLogout>[0];
}): Promise<void> {
  const result = await options.verifyRevocation();
  if (result !== "credentialRejected") {
    throw new Error(`Managed Orchestrator logout was not durably verified: ${result}.`);
  }
  await completeManagedOrchestratorLogout(options.completion);
}

/**
 * Promote an owner-paired recovery Connection only by rotating it through the
 * private Desktop bootstrap. The ordinary paired bearer is proof for that
 * launch, never the managed authority persisted for the renderer.
 */
export async function commitVerifiedManagedOrchestratorAdoption(options: {
  readonly candidate: ManagedOrchestratorConnection;
  readonly previousDeviceId: string;
  readonly stopCurrentRuntime: () => Promise<void>;
  readonly startWithCandidateProof: (candidate: ManagedOrchestratorConnection) => Promise<ManagedOrchestratorRuntime>;
  readonly persistDeviceId: (deviceId: string) => Promise<void>;
  readonly restorePreviousDeviceId: (deviceId: string) => Promise<void>;
  readonly restorePreviousConnection: () => Promise<void>;
  readonly storeCredential: (profileId: string, authKey: string) => Promise<void>;
  readonly persistConnection: (connection: ManagedOrchestratorConnection) => Promise<void>;
  readonly deleteCredential: (profileId: string) => Promise<void>;
  readonly onStaleCredentialCleanupFailure?: (error: unknown) => void;
}): Promise<ManagedOrchestratorRuntime> {
  let runtime: ManagedOrchestratorRuntime | undefined;
  let authKey: string | undefined;
  let connectionPersisted = false;
  try {
    await options.stopCurrentRuntime();
    runtime = await options.startWithCandidateProof(options.candidate);
    if (runtime.connection.profileId === options.candidate.profileId ||
      runtime.connection.deviceId !== options.candidate.deviceId ||
      runtime.connection.serverId !== options.candidate.serverId || runtime.connection.endpointPublicKey !== options.candidate.endpointPublicKey) {
      throw new Error("Managed Orchestrator recovery bootstrap returned the wrong authority.");
    }
    authKey = runtime.takeAuthKey();
    await options.persistDeviceId(runtime.connection.deviceId);
    await options.storeCredential(runtime.connection.profileId, authKey);
    await options.persistConnection(runtime.connection);
    connectionPersisted = true;
    await runtime.commit();
    await options.deleteCredential(options.candidate.profileId).catch((error) => {
      options.onStaleCredentialCleanupFailure?.(error);
    });
    return runtime;
  } catch (error) {
    if (!connectionPersisted && runtime !== undefined) {
      // Private-file writes can fail after their atomic rename has already
      // become visible. Clean both possible outputs unconditionally so the
      // rollback cannot leave an uncommitted authority on disk.
      await options.deleteCredential(runtime.connection.profileId).catch(() => undefined);
      await options.restorePreviousConnection().catch(() => undefined);
      await options.restorePreviousDeviceId(options.previousDeviceId).catch(() => undefined);
    }
    if (runtime !== undefined) await runtime.stop().catch(() => undefined);
    throw error;
  } finally {
    authKey = undefined;
  }
}

function sameManagedConnection(left: ManagedOrchestratorConnection, right: ManagedOrchestratorConnection): boolean {
  return left.profileId === right.profileId &&
    left.deviceId === right.deviceId &&
    left.serverId === right.serverId &&
    left.name === right.name &&
    left.origin === right.origin && left.endpointPublicKey === right.endpointPublicKey;
}

export function resolveManagedOrchestratorEntry(
  sourceDirectory: string,
  options: {
    readonly packaged?: boolean;
    readonly resourcesPath?: string;
    readonly developmentWorkspace?: boolean;
  } = {}
): string {
  const directory = resolve(sourceDirectory);
  if (!isAbsolute(sourceDirectory) || directory !== sourceDirectory) throw startupUnavailable();
  if (options.packaged === true) {
    if (options.resourcesPath === undefined || !isAbsolute(options.resourcesPath) ||
      resolve(options.resourcesPath) !== options.resourcesPath) throw startupUnavailable();
    // Production never walks out of Electron's immutable resources directory
    // into a developer checkout or an ancestor node_modules tree.
    return resolve(options.resourcesPath, "orchestrator-runtime", "dist", "main.js");
  }
  if (options.developmentWorkspace === true) {
    // The trusted development import hook resolves workspace TypeScript
    // exports while this entry always comes from the build prepared above.
    return resolve(directory, "..", "..", "orchestrator", "dist", "main.js");
  }
  return resolve(directory, "orchestrator-runtime", "dist", "main.js");
}

/** The optional SDK needs Node ABI 137, rather than Electron's Node ABI. The
 * executable is a release-prepared resource, never a PATH or environment input. */
export async function resolveManagedOrchestratorExecutable(entryPath: string): Promise<string> {
  try {
    const entry = resolve(entryPath);
    if (!isAbsolute(entryPath) || entry !== entryPath) throw startupUnavailable();
    await assertRegularEntry(entry);
    const directory = basename(entry) === "main.ts" && basename(dirname(entry)) === "src"
      ? resolve(dirname(entry), "..", "dist") : dirname(entry);
    const root = resolve(directory, "linkspan-runtime");
    const selectedBytes = await readRuntimeBytes(resolve(root, "selected.json"), 65_536, true);
    if (selectedBytes === undefined || selectedBytes.toString("utf8").trim() === "") return process.execPath;
    const selected: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(selectedBytes));
    if (!isRecord(selected)) throw startupUnavailable();
    if (Object.keys(selected).length === 0) return process.execPath;
    const backends = selected["backends"];
    if (!Array.isArray(backends) || backends.length > 32 || backends.some(value => typeof value !== "string" || !/^[a-z][a-z0-9-]{0,63}$/u.test(value))) throw startupUnavailable();
    if (!backends.includes("pinggy-sdk")) return process.execPath;
    const target = `${process.platform}-${process.arch}`;
    const archiveSha256 = PINGGY_NODE_ARCHIVES[target];
    const prepared = selected["prepared"];
    if (selected["target"] !== target || archiveSha256 === undefined || !isRecord(prepared) || !isRecord(prepared["pinggy"])) throw startupUnavailable();
    const sdk = prepared["pinggy"];
    const node = sdk["nodeRuntime"];
    const sdkPath = `pinggy/pinggy-0.5.4/${target}/node-137`;
    const executablePath = `pinggy/node-v24.22.3/${target}/${process.platform === "win32" ? "node.exe" : "node"}`;
    if (sdk["target"] !== target || sdk["version"] !== "0.5.4" || sdk["nodeAbi"] !== "137" || sdk["sdkDirectory"] !== sdkPath
      || !isRecord(node) || node["target"] !== target || node["version"] !== "24.22.3" || node["nodeAbi"] !== "137"
      || node["executable"] !== executablePath || node["archiveSha256"] !== archiveSha256
      || typeof node["sha256"] !== "string" || !/^[a-f0-9]{64}$/u.test(node["sha256"])) throw startupUnavailable();
    await runtimeContainedPath(root, sdkPath, true);
    const receiptPath = await runtimeContainedPath(root, `${sdkPath}/prepared.json`);
    const sdkReceipt: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode((await readRuntimeBytes(receiptPath, 65_536))!));
    if (!isRecord(sdkReceipt) || sdkReceipt["version"] !== "0.5.4" || sdkReceipt["target"] !== target || sdkReceipt["nodeAbi"] !== "137") throw startupUnavailable();
    for (const file of ["dist/index.js", "lib/addon.node", "LICENSE.pinggy-sdk"]) await runtimeContainedPath(root, `${sdkPath}/${file}`);
    const executable = await runtimeContainedPath(root, executablePath);
    const license = (await readRuntimeBytes(await runtimeContainedPath(root, `${dirname(executablePath).replaceAll("\\", "/")}/LICENSE`), 2_097_152))!;
    if (license.length === 0 || await runtimeFileDigest(executable) !== node["sha256"]) throw startupUnavailable();
    return executable;
  } catch {
    throw startupUnavailable();
  }
}

// Official Node v24.22.3 archives selected by the release preparation script.
const PINGGY_NODE_ARCHIVES: Readonly<Record<string, string>> = {
  "darwin-arm64": "ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd",
  "darwin-x64": "977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7",
  "linux-arm64": "261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8",
  "linux-x64": "061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2",
  "win32-arm64": "b3cc74a295b39d4f273271e96f58c06dd2b35757ca12abec64c7d0598b434f14",
  "win32-x64": "e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f"
};

async function runtimeContainedPath(root: string, value: string, directory = false): Promise<string> {
  if (value.length > 4096 || value.split("/").some(part => !/^[a-zA-Z0-9_.-]+$/u.test(part) || part === "." || part === "..")) throw startupUnavailable();
  const path = resolve(root, ...value.split("/")), suffix = relative(root, path);
  if (!suffix || suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) throw startupUnavailable();
  const paths = [root]; let current = root;
  for (const part of value.split("/")) { current = resolve(current, part); paths.push(current); }
  for (const [index, candidate] of paths.entries()) {
    const info = await lstat(candidate);
    if (info.isSymbolicLink() || !samePath(await realpath(candidate), candidate)
      || (index === paths.length - 1 && !directory ? !info.isFile() || info.size < 1 : !info.isDirectory())) throw startupUnavailable();
  }
  return path;
}

async function readRuntimeBytes(path: string, maximumBytes: number, optional = false): Promise<Buffer | undefined> {
  try {
    await assertRegularEntry(path);
  } catch (error) {
    if (optional && await lstat(path).then(() => false, reason => reason?.code === "ENOENT")) return undefined;
    throw error;
  }
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maximumBytes) throw startupUnavailable();
    const bytes = Buffer.alloc(maximumBytes + 1); let size = 0;
    while (size <= maximumBytes) {
      const part = await file.read(bytes, size, bytes.length - size, size);
      if (part.bytesRead === 0) return bytes.subarray(0, size);
      size += part.bytesRead;
    }
    throw startupUnavailable();
  } finally { await file.close(); }
}

async function runtimeFileDigest(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 1 || info.size > 268_435_456) throw startupUnavailable();
    const hash = createHash("sha256"), bytes = Buffer.alloc(65_536); let size = 0;
    for (;;) {
      const part = await file.read(bytes, 0, bytes.length, size);
      if (part.bytesRead === 0) return hash.digest("hex");
      size += part.bytesRead;
      if (size > 268_435_456) throw startupUnavailable();
      hash.update(bytes.subarray(0, part.bytesRead));
    }
  } finally { await file.close(); }
}

/**
 * Pass only OS process-launch necessities and explicitly audited runtime
 * settings. Authenticated proxy URLs are volatile launch inputs only; provider
 * credentials still enter through Orchestrator's credential channel.
 */
export function managedOrchestratorEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = new Set([
    "PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC",
    "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "ProgramData",
    "PROGRAMFILES", "ProgramFiles", "PROGRAMFILES(X86)", "ProgramFiles(x86)", "PROGRAMW6432", "ProgramW6432",
    "PROCESSOR_ARCHITECTURE", "SYSTEMDRIVE", "SystemDrive", "USERNAME",
    "TEMP", "TMP", "TMPDIR", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
    "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XAUTHORITY", "XDG_SESSION_TYPE", "SSH_AUTH_SOCK",
    "PLAYWRIGHT_BROWSERS_PATH",
    "JOKO_PI_EXECUTABLE", "JOKO_PI_PROVIDERS_FILE", "JOKO_PI_SETTINGS_FILE",
    "JOKO_CODEX_EXECUTABLE", "JOKO_CLAUDE_CODE_EXECUTABLE",
    "JOKO_BROWSER_EXECUTABLE", "JOKO_BROWSER_HEADLESS", "JOKO_BROWSER_ENABLED",
    "JOKO_DOCUMENT_PDF_ELECTRON_EXECUTABLE", "JOKO_DOCUMENT_PDF_ELECTRON_APP",
    "JOKO_ANDROID_ADB_PATH", "ANDROID_HOME", "ANDROID_SDK_ROOT",
    "JOKO_COMPUTER_DRIVER_EXECUTABLE", "JOKO_LOG_LEVEL",
    "JOKO_REMOTE_DESKTOP_ICE_URL", "JOKO_REMOTE_DESKTOP_ICE_TOKEN_FILE"
  ]);
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && allowed.has(name)) environment[name] = value;
  }
  for (const name of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "JOKO_PERSONAL_DEVELOPMENT_COMMAND_HOST"] as const) {
    const value = boundedManagedAbsolutePath(source[name]);
    if (value !== undefined) environment[name] = value;
  }
  const sleepMode = source["JOKO_SLEEP_AWARE_MODE"];
  if (sleepMode === "enforce" || sleepMode === "off") environment["JOKO_SLEEP_AWARE_MODE"] = sleepMode;
  const codexProfile = boundedManagedText(source["CODEX_PROFILE"], 256);
  if (codexProfile !== undefined) environment["CODEX_PROFILE"] = codexProfile;
  const adbServerPort = source["ANDROID_ADB_SERVER_PORT"];
  if (typeof adbServerPort === "string" && /^\d{1,5}$/u.test(adbServerPort)) {
    const parsed = Number(adbServerPort);
    if (parsed >= 1 && parsed <= 65_535) environment["ANDROID_ADB_SERVER_PORT"] = String(parsed);
  }
  for (const name of MANAGED_OUTBOUND_PROXY_ENVIRONMENT_KEYS) {
    const value = validManagedEnvironmentProxy(name, source[name]);
    if (value !== undefined) environment[name] = value;
  }
  for (const name of ["NO_PROXY", "no_proxy"] as const) {
    const value = boundedManagedNoProxy(source[name]);
    if (value !== undefined) environment[name] = value;
  }
  for (const name of ["GITHUB_TOKEN", "GH_TOKEN"] as const) {
    const value = boundedManagedOutboundToken(source[name]);
    if (value !== undefined) environment[name] = value;
  }
  const snapshot = decodeManagedOutboundProxySnapshot(source[MANAGED_OUTBOUND_PROXY_SNAPSHOT_ENV]);
  if (snapshot !== undefined) {
    const encoded = encodeManagedOutboundProxySnapshot(snapshot.routes);
    if (encoded !== undefined) environment[MANAGED_OUTBOUND_PROXY_SNAPSHOT_ENV] = encoded;
  }
  return environment;
}

export type ManagedOrchestratorSystemProxyResolver = (
  upstreamUrl: string
) => Promise<string> | string;

/** Resolve a bounded launch snapshot without putting proxy decisions on the bootstrap pipe. */
export async function managedOrchestratorOutboundProxySnapshotEnvironment(
  source: NodeJS.ProcessEnv,
  resolveSystemProxy: ManagedOrchestratorSystemProxyResolver
): Promise<NodeJS.ProcessEnv> {
  if (hasManagedOutboundProxyEnvironment(source)) return {};
  const entries = await Promise.all(MANAGED_OUTBOUND_PROXY_TARGETS.map(async (target) => [
    target.id,
    await resolveManagedSystemProxy(target.probeUrl, resolveSystemProxy)
  ] as const));
  const routes: Record<string, ManagedOutboundProxyVerdict | undefined> = {};
  for (const [id, verdict] of entries) routes[id] = verdict;
  const encoded = encodeManagedOutboundProxySnapshot(routes);
  return encoded === undefined ? {} : { [MANAGED_OUTBOUND_PROXY_SNAPSHOT_ENV]: encoded };
}

/** Parse bounded Chromium HTTP/SOCKS5/DIRECT results for the private launch snapshot. */
export function parseManagedChromiumProxyResult(
  result: string
): ManagedOutboundProxyVerdict | undefined {
  if (result.length > 64 * 1024 || /[\0\r\n]/u.test(result)) return undefined;
  let socks5Fallback: string | undefined;
  for (const rawEntry of result.split(";")) {
    const entry = rawEntry.trim();
    if (entry === "") continue;
    const separator = entry.indexOf(" ");
    const kind = (separator < 0 ? entry : entry.slice(0, separator)).toUpperCase();
    if (kind === "DIRECT") return socks5Fallback ?? null;
    if (separator < 0) continue;
    const hostPort = entry.slice(separator + 1).trim();
    if (kind === "PROXY" || kind === "HTTP") {
      const proxy = managedSystemProxy(hostPort, "http:");
      if (proxy !== undefined) return proxy;
      continue;
    }
    if (kind === "SOCKS5") {
      socks5Fallback ??= managedSystemProxy(hostPort, "socks5:");
    }
  }
  return socks5Fallback ?? null;
}

async function resolveManagedSystemProxy(
  upstreamUrl: string,
  resolveSystemProxy: ManagedOrchestratorSystemProxyResolver
): Promise<ManagedOutboundProxyVerdict | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<undefined>((resolvePromise) => {
      timer = setTimeout(resolvePromise, MANAGED_OUTBOUND_PROXY_RESOLVE_TIMEOUT_MS, undefined);
      timer.unref?.();
    });
    const result = await Promise.race([
      Promise.resolve().then(() => resolveSystemProxy(upstreamUrl)),
      timeout
    ]);
    return typeof result === "string" ? parseManagedChromiumProxyResult(result) : undefined;
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function managedSystemProxy(hostPort: string, protocol: "http:" | "socks5:"): string | undefined {
  if (hostPort === "" || hostPort.length > 2_048 || /[\0\r\n\s]/u.test(hostPort)) return undefined;
  try {
    const proxy = new URL(`${protocol}//${hostPort}`);
    const port = proxy.port === "" ? (protocol === "http:" ? 80 : 1080) : Number(proxy.port);
    if (
      proxy.protocol !== protocol
      || proxy.hostname === ""
      || proxy.username !== ""
      || proxy.password !== ""
      || proxy.pathname !== (protocol === "http:" ? "/" : "")
      || proxy.search !== ""
      || proxy.hash !== ""
      || !Number.isSafeInteger(port)
      || port < 1
      || port > 65_535
    ) return undefined;
    return proxy.toString();
  } catch {
    return undefined;
  }
}

function validManagedEnvironmentProxy(
  name: (typeof MANAGED_OUTBOUND_PROXY_ENVIRONMENT_KEYS)[number],
  value: string | undefined
): string | undefined {
  if (value === undefined || value === "" || value.length > 16 * 1024 || /[\0\r\n]/u.test(value)) {
    return undefined;
  }
  try {
    const proxy = new URL(value);
    const allowed = ["http:", "https:", "socks5:", "socks5h:"];
    return allowed.includes(proxy.protocol) ? proxy.toString() : undefined;
  } catch {
    return undefined;
  }
}

function boundedManagedNoProxy(value: string | undefined): string | undefined {
  return value !== undefined && value !== "" && value.length <= 16 * 1024 && !/[\0\r\n]/u.test(value)
    ? value
    : undefined;
}

function boundedManagedOutboundToken(value: string | undefined): string | undefined {
  return value !== undefined && value !== "" && value.length <= 4_096 && !/[\0\r\n\s]/u.test(value)
    ? value
    : undefined;
}

function boundedManagedAbsolutePath(value: string | undefined): string | undefined {
  if (
    value === undefined
    || value === ""
    || value.length > 32_768
    || /[\0\r\n]/u.test(value)
    || !isAbsolute(value)
  ) return undefined;
  return resolve(value);
}

function boundedManagedText(value: string | undefined, maximumCharacters: number): string | undefined {
  return value !== undefined
    && value !== ""
    && value.length <= maximumCharacters
    && !/[\0\r\n]/u.test(value)
    ? value
    : undefined;
}

function spawnManagedOrchestratorChild(
  executable: string,
  args: readonly string[],
  options: SpawnOptions
): SpawnedManagedOrchestrator {
  const child = spawn(executable, args, options);
  const requestPipe = child.stdio[3];
  const responsePipe = child.stdio[4];
  if (!isWritable(requestPipe) || !isReadable(responsePipe)) {
    child.kill();
    throw startupUnavailable();
  }
  return { child, requestPipe, responsePipe };
}

async function connectJson(
  fetchImpl: typeof fetch | undefined,
  origin: string,
  method: string,
  authKey?: string
): Promise<
  | { readonly kind: "absent" }
  | { readonly kind: "response"; readonly status: number; readonly body?: unknown }
  | { readonly kind: "indeterminate" }
> {
  try {
    if (fetchImpl === undefined) return await requestManagedOrchestratorJson(origin, method, authKey);
    const response = await fetchImpl(`${origin}/${method}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "connect-protocol-version": "1",
        ...(authKey === undefined ? {} : { authorization: `Bearer ${authKey}` })
      },
      body: "{}",
      signal: AbortSignal.timeout(2_000)
    });
    let body: unknown;
    try { body = await response.json(); } catch { body = undefined; }
    return { kind: "response", status: response.status, ...(body === undefined ? {} : { body }) };
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && (error.code === "identity_mismatch" || error.code === "authentication_failed")) return { kind: "response", status: 495 };
    return connectionRefused(error) ? { kind: "absent" } : { kind: "indeterminate" };
  }
}

/** Reachability alone never authenticates a node or permits reading a credential. */
async function managedLoopbackListenerAbsent(origin: string): Promise<boolean> {
  const url = new URL(origin), host = url.hostname.replace(/^\[|\]$/gu, "");
  if (url.origin !== origin || url.protocol !== "http:" || !(host === "localhost" || host === "::1" || isIP(host) === 4 && host.startsWith("127."))) {
    throw new Error("The managed local probe origin is invalid.");
  }
  return new Promise(resolve => {
    const socket = createConnection({ host, port: Number(url.port || "80") });
    let settled = false;
    const finish = (absent: boolean) => { if (settled) return; settled = true; socket.destroy(); resolve(absent); };
    socket.once("connect", () => finish(false));
    socket.once("error", error => finish((error as NodeJS.ErrnoException).code === "ECONNREFUSED"));
    socket.setTimeout(2000, () => finish(false));
  });
}

/** These two bootstrap probes are local RPCs, independent of the runtime's
 * bundled fetch dispatcher and its process-wide connection pool. */
async function requestManagedOrchestratorJson(
  origin: string,
  method: string,
  authKey?: string
): Promise<{ readonly kind: "response"; readonly status: number; readonly body?: unknown }> {
  const target = new URL(origin);
  const hostname = target.hostname.replace(/^\[|\]$/gu, "");
  if (target.protocol !== "http:" || target.origin !== origin ||
    !(hostname === "localhost" || hostname === "::1" || (isIP(hostname) === 4 && hostname.startsWith("127.")))) {
    throw new Error("The managed local RPC origin is invalid.");
  }
  target.pathname = `/${method}`;
  return new Promise((resolvePromise, reject) => {
    let response: IncomingMessage | undefined;
    let finished = false;
    const finish = (body?: unknown, error?: unknown): void => {
      if (finished) return;
      finished = true;
      const status = response?.statusCode ?? 0;
      response?.destroy();
      outgoing.destroy();
      if (error !== undefined && response === undefined) {
        reject(error);
      } else {
        resolvePromise({ kind: "response", status, ...(body === undefined ? {} : { body }) });
      }
    };
    const outgoing = createHttpRequest(target, {
      method: "POST",
      agent: false,
      headers: {
        "content-type": "application/json",
        "connect-protocol-version": "1",
        ...(authKey === undefined ? {} : { authorization: `Bearer ${authKey}` })
      },
      signal: AbortSignal.timeout(2_000)
    }, (incoming) => {
      response = incoming;
      let text = "";
      incoming.setEncoding("utf8");
      incoming.on("data", (chunk: string) => { text += chunk; });
      incoming.once("error", (error) => finish(undefined, error));
      incoming.once("close", () => finish());
      incoming.once("end", () => {
        let body: unknown;
        try { body = JSON.parse(text); } catch { body = undefined; }
        finish(body);
      });
    });
    outgoing.once("error", (error) => finish(undefined, error));
    outgoing.end("{}");
  });
}

function connectionRefused(value: unknown): boolean {
  let current: unknown = value;
  for (let depth = 0; depth < 4 && typeof current === "object" && current !== null; depth += 1) {
    if ("code" in current && ["ECONNREFUSED", "ENOENT"].includes(String(current.code))) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function sendRequest(output: Writable, request: DesktopBootstrapRequest): Promise<void> {
  const frame = Buffer.from(encodeDesktopBootstrapRequestFrame(request));
  try {
    await new Promise<void>((resolvePromise, reject) => {
      const onError = (): void => reject(startupUnavailable());
      output.once("error", onError);
      output.write(frame, (error) => {
        output.off("error", onError);
        if (error === null || error === undefined) resolvePromise(); else reject(startupUnavailable());
      });
    });
  } finally {
    frame.fill(0);
  }
}

function receiveResponse(
  input: Readable,
  child: ChildProcess,
  timeoutMs: number
): Promise<DesktopBootstrapResponse> {
  return new Promise<DesktopBootstrapResponse>((resolvePromise, reject) => {
    const decoder = new DesktopBootstrapFrameDecoder();
    let settled = false;
    const timer = setTimeout(() => finish(), timeoutMs);
    timer.unref();
    const cleanup = (): void => {
      clearTimeout(timer);
      input.off("data", onData);
      input.off("error", onFailure);
      input.off("end", onEnd);
      child.off("error", onFailure);
      child.off("exit", onExit);
    };
    const finish = (response?: DesktopBootstrapResponse): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (response === undefined) reject(startupUnavailable()); else resolvePromise(response);
    };
    const onFailure = (): void => finish();
    const onEnd = (): void => finish();
    const onExit = (): void => finish();
    const onData = (chunk: Buffer | Uint8Array | string): void => {
      let payload: Uint8Array | undefined;
      try {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        [payload] = decoder.push(bytes);
        if (payload === undefined) return;
        decoder.finish();
        finish(decodeDesktopBootstrapResponsePayload(payload));
      } catch {
        finish();
      } finally {
        payload?.fill(0);
      }
    };
    input.on("data", onData);
    input.once("error", onFailure);
    input.once("end", onEnd);
    child.once("error", onFailure);
    child.once("exit", onExit);
  });
}

function sendCommit(output: Writable, commit: DesktopBootstrapCommit): Promise<void> {
  const frame = Buffer.from(encodeDesktopBootstrapCommitFrame(commit));
  return new Promise<void>((resolvePromise, reject) => {
    const onError = (): void => reject(startupUnavailable());
    output.once("error", onError);
    output.write(frame, (error) => {
      output.off("error", onError);
      frame.fill(0);
      if (error === null || error === undefined) resolvePromise(); else reject(startupUnavailable());
    });
  }).finally(() => frame.fill(0));
}

function receiveCommitted(
  input: Readable,
  child: ChildProcess,
  timeoutMs: number
): Promise<DesktopBootstrapCommitted> {
  return new Promise<DesktopBootstrapCommitted>((resolvePromise, reject) => {
    const decoder = new DesktopBootstrapFrameDecoder();
    let settled = false;
    const timer = setTimeout(() => finish(), timeoutMs);
    timer.unref();
    const cleanup = (): void => {
      clearTimeout(timer);
      input.off("data", onData);
      input.off("error", onFailure);
      input.off("end", onFailure);
      child.off("error", onFailure);
      child.off("exit", onFailure);
    };
    const finish = (committed?: DesktopBootstrapCommitted): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (committed === undefined) reject(startupUnavailable()); else resolvePromise(committed);
    };
    const onFailure = (): void => finish();
    const onData = (chunk: Buffer | Uint8Array | string): void => {
      let payload: Uint8Array | undefined;
      try {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        [payload] = decoder.push(bytes);
        if (payload === undefined) return;
        decoder.finish();
        finish(decodeDesktopBootstrapCommittedPayload(payload));
      } catch {
        finish();
      } finally {
        payload?.fill(0);
      }
    };
    input.on("data", onData);
    input.once("error", onFailure);
    input.once("end", onFailure);
    child.once("error", onFailure);
    child.once("exit", onFailure);
  });
}

function createProcessControl(child: ChildProcess, requestPipe: Writable, responsePipe: Readable,
  stopsOnPipeClose: () => boolean): {
  readonly release: () => void;
  readonly stop: () => Promise<void>;
} {
  let stopping: Promise<void> | undefined;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    requestPipe.destroy();
    responsePipe.destroy();
    child.unref();
  };
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      requestPipe.destroy();
      responsePipe.destroy();
      // A committed persistent service survives bootstrap pipe closure. Its
      // explicit stop must signal it instead of waiting for an unrelated EOF.
      await terminateManagedOrchestratorChild(child, !released && stopsOnPipeClose() ? 5_000 : 0);
    })().catch((error: unknown) => {
      stopping = undefined;
      throw error;
    });
    return stopping;
  };
  return { release, stop };
}

async function terminateManagedOrchestratorChild(child: ChildProcess, gracefulMs: number): Promise<void> {
  if (childExited(child)) return;
  if (gracefulMs > 0 && await waitForChildExit(child, gracefulMs)) return;
  try { child.kill("SIGTERM"); } catch { /* continue to the confirmed force phase */ }
  if (await waitForChildExit(child, MANAGED_ORCHESTRATOR_TERMINATION_CONFIRMATION_TIMEOUT_MS)) return;
  try { child.kill("SIGKILL"); } catch { /* the final observed-exit fence remains authoritative */ }
  if (await waitForChildExit(child, MANAGED_ORCHESTRATOR_TERMINATION_CONFIRMATION_TIMEOUT_MS)) return;
  throw shutdownUnavailable();
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (childExited(child)) return Promise.resolve(true);
  return new Promise<boolean>((resolvePromise) => {
    let settled = false;
    const finish = (exited: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      resolvePromise(exited || childExited(child));
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref();
    child.once("exit", onExit);
    if (childExited(child)) finish(true);
  });
}

function childExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function selectLoopbackPort(preferred: number, excluded: ReadonlySet<number> = new Set()): Promise<number> {
  const candidate = excluded.has(preferred) ? 0 : preferred;
  try {
    return await bindAvailablePort(candidate);
  } catch {
    if (candidate === 0) throw startupUnavailable();
    const selected = await bindAvailablePort(0);
    if (excluded.has(selected)) throw startupUnavailable();
    return selected;
  }
}

function bindAvailablePort(port: number): Promise<number> {
  return new Promise<number>((resolvePromise, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      const address = server.address();
      const selected = typeof address === "object" && address !== null ? address.port : undefined;
      server.close((error) => {
        if (error !== undefined) reject(error);
        else if (selected === undefined) reject(startupUnavailable());
        else resolvePromise(selected);
      });
    });
  });
}

async function assertRegularEntry(path: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || !samePath(await realpath(path), path)) throw startupUnavailable();
  } catch {
    throw startupUnavailable();
  }
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = resolve(left);
  const normalizedRight = resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function decodeUuid(bytes: Uint8Array): string {
  let value: string;
  try {
    value = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
  } catch {
    throw new Error("The managed Orchestrator Device identity is invalid.");
  }
  return normalizedUuid(value);
}

function normalizedUuid(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)) {
    throw new Error("The managed Orchestrator Device identity is invalid.");
  }
  return value.toLowerCase();
}

function validPort(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 65_535) throw startupUnavailable();
  return value;
}

function validPid(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 0xffff_ffff) throw startupUnavailable();
  return value;
}

function isWritable(value: unknown): value is Writable {
  return typeof value === "object" && value !== null && "write" in value && typeof value.write === "function";
}

function isReadable(value: unknown): value is Readable {
  return typeof value === "object" && value !== null && "on" in value && typeof value.on === "function";
}

function startupUnavailable(): Error {
  return new Error("The managed local Orchestrator service could not start securely.");
}

function shutdownUnavailable(): Error {
  return new Error("The managed local Orchestrator service did not stop after termination.");
}
