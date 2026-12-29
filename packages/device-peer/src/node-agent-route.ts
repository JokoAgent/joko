import { randomUUID } from "node:crypto";

import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient, type Interceptor, type Transport } from "@connectrpc/connect";
import { createConnectTransport, EndpointTrustError, isEndpointTrustError, normalizeEndpointPublicKey, requireEndpointTrust } from "@joko/connection-transport/node";
import { normalizeEndpointTransport, type EndpointTransport, type EndpointTransportKind } from "@joko/connection-transport/trust";
import {
  ConnectionService,
  CollaborationService,
  type ForwardPairedWorkerToolRequest,
  type ForwardPairedWorkerToolResponse,
  type ForwardTaskReplyRequest,
  type ForwardTaskReplyResponse,
  ConnectionState,
  DevicePeerAgentRouteAttachmentSchema,
  DevicePeerAgentHeartbeatSchema,
  DevicePeerAgentHelloSchema,
  DevicePeerCapabilityKind,
  type DevicePeerCommand,
  DevicePeerRetireReason,
  DevicePeerService,
  DeviceKind,
  DeviceNameSourceSchema,
  type OpenDevicePeerAgentCommandRouteResponse,
  OpenDevicePeerAgentCommandRouteRequestSchema,
  type OpenDevicePeerAgentRouteRequest,
  OpenDevicePeerAgentRouteRequestSchema,
  type OpenDevicePeerAgentRouteResponse,
  OpenDevicePeerAgentRouteResponseSchema,
  PublishDevicePeerAgentRouteRequestSchema
} from "@joko/contracts";

import type { NodeDevicePeerAgentExecutor } from "./node-agent-executor.js";
import { DEVICE_PEER_AGENT_AUTHORIZATION_HEADER } from "./protocol.js";
import { readWakeNetworkInterfaces } from "./wake-on-lan.js";

const MAXIMUM_ROUTE_REQUEST_IDS = 8_192;
const MAXIMUM_ACTIVE_COMMANDS = 256;
const MAXIMUM_OUTBOUND_FRAMES = 512;
const MAXIMUM_IDENTIFIER_LENGTH = 256;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const MINIMUM_HEARTBEAT_INTERVAL_MS = 10;
const MAXIMUM_HEARTBEAT_INTERVAL_MS = 60_000;

/** Sent only by the owning process on its explicit exit path. */
export const NATIVE_PROVIDER_SHUTDOWN = Symbol("native-provider-shutdown");

export interface NodeDevicePeerAgentConnection {
  readonly credentialId: string;
  readonly deviceId: string;
  readonly serverId: string;
  readonly origin: string;
  readonly endpointPublicKey?: string;
  readonly transportKind?: EndpointTransportKind;
  readonly endpointTransport?: EndpointTransport;
  readonly expectedDeviceKind: DeviceKind.DESKTOP | DeviceKind.SERVICE;
}

export type NodeDevicePeerAgentRetirementStage =
  | "cancel_received"
  | "split_downstream_retirement_started" | "split_downstream_retirement_completed"
  | "split_upload_retirement_started" | "split_upload_retirement_completed"
  | "task_drain_started" | "task_drain_completed"
  | "executor_retirement_started" | "executor_retirement_completed";

export interface NodeDevicePeerAgentRoutePort {
  /** Anonymous, credential-free stable identity probe. */
  readServerId(origin: string, signal: AbortSignal, endpointPublicKey?: string, endpoint?: NodeDevicePeerAgentTransport): Promise<string>;
  /** Authenticated proof that the credential owns the exact host Device kind. */
  verifyIdentity(
    origin: string,
    authKey: string,
    connection: NodeDevicePeerAgentConnection,
    signal: AbortSignal,
    endpointPublicKey?: string,
    endpoint?: NodeDevicePeerAgentTransport
  ): Promise<void>;
  /** The purpose-bound route authorization stays only in the transport closure. */
  open(
    origin: string,
    routeAuthorization: string,
    requests: AsyncIterable<OpenDevicePeerAgentRouteRequest>,
    signal: AbortSignal,
    endpointPublicKey?: string,
    observeRetirement?: (stage: NodeDevicePeerAgentRetirementStage) => void,
    endpoint?: NodeDevicePeerAgentTransport
  ): AsyncIterable<OpenDevicePeerAgentRouteResponse>;
}
type NodeDevicePeerAgentTransport = Pick<NodeDevicePeerAgentConnection, "transportKind" | "endpointTransport">;

export interface NodeDevicePeerAgentRouteOptions {
  readonly bindWorkerBridge?: (forward: PairedWorkerToolForwarder) => () => void;
  readonly bindTaskReply?: (forward: TaskReplyForwarder) => () => void;
  readonly connection: NodeDevicePeerAgentConnection;
  readonly executor: Pick<NodeDevicePeerAgentExecutor, "capabilities" | "execute" | "retire">;
  readonly signal: AbortSignal;
  readonly readAuthKey: (credentialId: string) => Promise<string | undefined>;
  /** Read the current name in the trusted native host on every route attempt. */
  readonly readDefaultDeviceName: () => string;
  /** Desktop supplies its independent Main-only bootstrap authorization. */
  readonly readRouteAuthorization?: (credentialId: string) => Promise<string | undefined>;
  readonly isAuthorityCurrent: (
    connection: NodeDevicePeerAgentConnection
  ) => boolean | Promise<boolean>;
  readonly heartbeatIntervalMs?: number;
  readonly port?: NodeDevicePeerAgentRoutePort;
  /** Trusted-host diagnostics only; no payload, identity, or authority changes. */
  readonly observeRetirement?: (stage: NodeDevicePeerAgentRetirementStage) => void;
}

/**
 * Owns one authenticated target-agent route in a trusted Node host process.
 * Commands and results are deliberately transient: this boundary never logs,
 * persists, or exposes the credential or command payloads to a UI process.
 */
export type PairedWorkerToolForwarder = (request: ForwardPairedWorkerToolRequest, signal: AbortSignal) => Promise<ForwardPairedWorkerToolResponse>;
export type TaskReplyForwarder = (request: ForwardTaskReplyRequest, signal: AbortSignal) => Promise<ForwardTaskReplyResponse>;

export async function runNodeDevicePeerAgentRoute(
  options: NodeDevicePeerAgentRouteOptions
): Promise<void> {
  let releaseBridge: (() => void) | undefined;
  let releaseReply: (() => void) | undefined;
  const origin = canonicalOrigin(options.connection.origin);
  const endpoint: NodeDevicePeerAgentTransport | undefined = options.connection.transportKind === undefined && options.connection.endpointTransport === undefined ? undefined : {
    ...(options.connection.transportKind === undefined ? {} : { transportKind: options.connection.transportKind }),
    ...(options.connection.endpointTransport === undefined ? options.connection.transportKind === "webrtc" ? { endpointTransport: { kind: "webrtc" } as const } : {}
      : { endpointTransport: normalizeEndpointTransport(options.connection.endpointTransport) })
  };
  if (endpoint?.transportKind !== undefined && !["https", "webrtc", "iroh", "tailcat", "http-connect"].includes(endpoint.transportKind)
    || endpoint?.endpointTransport !== undefined && endpoint.transportKind !== undefined && endpoint.transportKind !== endpoint.endpointTransport.kind
    || (endpoint?.transportKind === "iroh" || endpoint?.transportKind === "tailcat" || endpoint?.transportKind === "http-connect") && endpoint.endpointTransport === undefined
    || endpoint !== undefined && options.connection.endpointPublicKey === undefined) throw new EndpointTrustError();
  const endpointPublicKey = options.connection.endpointPublicKey === undefined ? requireEndpointTrust({ origin }) : normalizeEndpointPublicKey(options.connection.endpointPublicKey);
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  if (!Number.isSafeInteger(heartbeatIntervalMs)
    || heartbeatIntervalMs < MINIMUM_HEARTBEAT_INTERVAL_MS
    || heartbeatIntervalMs > MAXIMUM_HEARTBEAT_INTERVAL_MS) {
    throw new TypeError("Device peer heartbeat interval is invalid.");
  }
  validateIdentifier(options.connection.deviceId);
  validateIdentifier(options.connection.serverId);
  validateDeviceKind(options.connection.expectedDeviceKind);
  validateCapabilities(options.executor.capabilities);

  const routeController = new AbortController();
  const port = options.port ?? DEFAULT_NODE_DEVICE_PEER_AGENT_ROUTE_PORT;
  const queue = new BoundedAsyncQueue<OpenDevicePeerAgentRouteRequest>(MAXIMUM_OUTBOUND_FRAMES);
  const workSignal = AbortSignal.any([options.signal, routeController.signal]);
  let finalMarker: (() => void) | undefined, closeTimer: ReturnType<typeof setTimeout> | undefined;
  const abortRoute = (): void => {
    if (options.signal.reason === NATIVE_PROVIDER_SHUTDOWN && finalMarker && !routeController.signal.aborted) {
      try {
        // All command and bridge authority ends synchronously. Only the
        // already-authenticated transport can finish this final write.
        finalMarker();
        closeTimer = setTimeout(() => { queue.close(); routeController.abort(); }, 750);
        closeTimer.unref();
        return;
      } catch { /* A closed or full route is an ordinary disconnect. */ }
    }
    // A cancelled response may wait for its upload to finish before returning.
    // Release this owner's pending upload read before aborting its transport.
    queue.close();
    routeController.abort();
    observeRetirement(options.observeRetirement, "cancel_received");
  };
  options.signal.addEventListener("abort", abortRoute, { once: true });
  const commands = new Map<string, AbortController>();
  const commandRequestIds = new Set<string>();
  const tasks = new Set<Promise<void>>();
  const requestIds = new Set<string>();
  let fatal = false;
  let terminalFailure: unknown;
  let retired = false;
  let heartbeatTask: Promise<void> | undefined;
  let iterator: AsyncIterator<OpenDevicePeerAgentRouteResponse> | undefined;

  const failRoute = (): void => {
    if (fatal || retired || options.signal.aborted) return;
    fatal = true;
    for (const controller of commands.values()) controller.abort();
    queue.fail(routeFailure());
    routeController.abort();
  };

  try {
    await assertAuthority(options, routeController.signal);
    const serverId = await (endpoint === undefined ? port.readServerId(origin, routeController.signal, endpointPublicKey)
      : port.readServerId(origin, routeController.signal, endpointPublicKey, endpoint));
    if (serverId !== options.connection.serverId) throw new EndpointTrustError();
    await assertAuthority(options, routeController.signal);

    // Decrypt only after the anonymous endpoint proves the saved stable ID.
    // The value is never placed in a returned object, error, queue, or store.
    const authKey = await options.readAuthKey(options.connection.credentialId);
    if (!validAuthKey(authKey)) throw routeFailure();
    await assertAuthority(options, routeController.signal);
    await (endpoint === undefined ? port.verifyIdentity(origin, authKey, options.connection, routeController.signal, endpointPublicKey)
      : port.verifyIdentity(origin, authKey, options.connection, routeController.signal, endpointPublicKey, endpoint));
    await assertAuthority(options, routeController.signal);

    const routeAuthorization = options.connection.expectedDeviceKind === DeviceKind.DESKTOP
      ? await options.readRouteAuthorization?.(options.connection.credentialId)
      : authKey;
    if (!validAuthKey(routeAuthorization)
      || (options.connection.expectedDeviceKind === DeviceKind.DESKTOP && routeAuthorization === authKey)) {
      throw routeFailure();
    }
    await assertAuthority(options, routeController.signal);

    const defaultDisplayName = options.readDefaultDeviceName().trim();
    if (defaultDisplayName.length === 0 || defaultDisplayName.length > 128 || /[\u0000-\u001f\u007f]/u.test(defaultDisplayName)) {
      throw routeFailure();
    }
    const helloRequestId = freshRequestId(requestIds);
    queue.push(create(OpenDevicePeerAgentRouteRequestSchema, {
      targetDeviceId: options.connection.deviceId,
      routeGeneration: 0n,
      requestId: helloRequestId,
      payload: {
        case: "hello",
        value: create(DevicePeerAgentHelloSchema, {
          capabilities: options.executor.capabilities.filter(value => value !== DevicePeerCapabilityKind.DESKTOP_SETUP_SETTINGS),
          supportsDesktopSetupSettings: options.connection.expectedDeviceKind === DeviceKind.DESKTOP
            && options.executor.capabilities.includes(DevicePeerCapabilityKind.DESKTOP_SETUP_SETTINGS),
          supportsMachineStatus: true,
          wakeNetwork: { interfaces: readWakeNetworkInterfaces() },
          deviceNameSource: create(DeviceNameSourceSchema, { defaultDisplayName })
        })
      }
    }));

    const responses = endpoint !== undefined ? port.open(origin, routeAuthorization, queue, routeController.signal, endpointPublicKey, options.observeRetirement, endpoint) : options.observeRetirement === undefined
      ? port.open(origin, routeAuthorization, queue, routeController.signal, endpointPublicKey)
      : port.open(origin, routeAuthorization, queue, routeController.signal, endpointPublicKey, options.observeRetirement);
    iterator = responses[Symbol.asyncIterator]();
    const first = await iterator.next();
    if (first.done || first.value.payload.case !== "accepted") throw routeFailure();
    const negotiatedCapabilities = first.value.payload.value.capabilities;
    const generation = await acceptRoute(options, first.value, helloRequestId, routeController.signal);
    if (first.value.payload.value.supportsProviderShutdown && negotiatedCapabilities.includes(DevicePeerCapabilityKind.NATIVE_AGENTS)) {
      finalMarker = () => queue.push(create(OpenDevicePeerAgentRouteRequestSchema, {
        targetDeviceId: options.connection.deviceId,
        routeGeneration: generation,
        requestId: freshRequestId(requestIds, commandRequestIds, helloRequestId, commands),
        payload: { case: "heartbeat", value: create(DevicePeerAgentHeartbeatSchema, { providerShutdown: true }) }
      }));
    }
    if (options.bindTaskReply && negotiatedCapabilities.includes(DevicePeerCapabilityKind.TASK_CONTROL)) {
      const owner = createClient(DevicePeerService, createDevicePeerAgentTransport(origin, undefined, routeAuthorization, endpointPublicKey, endpoint));
      releaseReply = options.bindTaskReply(async (request, signal) => {
        const active = AbortSignal.any([signal, workSignal]);
        await assertAuthority(options, active);
        try { return await owner.forwardTaskReply({ ...request, routeGeneration: generation }, { signal: active }); }
        finally { await assertAuthority(options, active); }
      });
    }
    if (options.bindWorkerBridge) {
      const owner = createClient(CollaborationService, createDevicePeerAgentTransport(origin, undefined, routeAuthorization, endpointPublicKey, endpoint));
      releaseBridge = options.bindWorkerBridge(async (request, signal) => {
        const active = AbortSignal.any([signal, workSignal]);
        await assertAuthority(options, active);
        try { return await owner.forwardPairedWorkerTool(request, { signal: active }); }
        finally { await assertAuthority(options, active); }
      });
    }

    heartbeatTask = pumpHeartbeats({
      options,
      generation,
      intervalMs: heartbeatIntervalMs,
      queue,
      requestIds,
      commandRequestIds,
      helloRequestId,
      commands,
      signal: workSignal,
      failRoute
    });

    while (!routeController.signal.aborted) {
      const next = await iterator.next();
      if (next.done) break;
      if (workSignal.aborted) {
        if (next.value.payload.case === "retire") break;
        continue;
      }
      const response = next.value;
      validateRouteEnvelope(response, options.connection.deviceId, generation);
      await assertAuthority(options, workSignal);

      switch (response.payload.case) {
        case "command": {
          if (response.payload.value.capability === DevicePeerCapabilityKind.DESKTOP_SETUP_SETTINGS
              && !negotiatedCapabilities.includes(DevicePeerCapabilityKind.DESKTOP_SETUP_SETTINGS) || requestIds.has(response.requestId)
            || commands.size >= MAXIMUM_ACTIVE_COMMANDS) throw routeFailure();
          rememberRequestId(requestIds, commandRequestIds, helloRequestId, commands, response.requestId);
          commandRequestIds.add(response.requestId);
          const commandController = new AbortController();
          commands.set(response.requestId, commandController);
          const task = executeCommand({
            options,
            command: response.payload.value,
            requestId: response.requestId,
            generation,
            commandController,
            routeSignal: workSignal,
            queue
          }).catch(() => failRoute()).finally(() => {
            commands.delete(response.requestId);
          });
          tasks.add(task);
          void task.finally(() => tasks.delete(task));
          break;
        }
        case "abort": {
          if (!commandRequestIds.has(response.requestId)) throw routeFailure();
          commands.get(response.requestId)?.abort();
          break;
        }
        case "retire":
          if (response.requestId !== helloRequestId
            || response.payload.value.reason === DevicePeerRetireReason.UNSPECIFIED) throw routeFailure();
          retired = true;
          routeController.abort();
          break;
        case "accepted":
        case undefined:
          throw routeFailure();
      }
      if (retired) break;
    }

    if (!retired && !options.signal.aborted) throw routeFailure();
  } catch (error) {
    if (!retired && !options.signal.aborted) {
      fatal = true;
      if (isEndpointTrustError(error) || error instanceof ConnectError
        && (error.code === Code.Unauthenticated || error.code === Code.PermissionDenied)) terminalFailure = error;
    }
  } finally {
    clearTimeout(closeTimer);
    releaseReply?.();
    releaseBridge?.();
    options.signal.removeEventListener("abort", abortRoute);
    routeController.abort();
    for (const controller of commands.values()) controller.abort();
    queue.close();
    try { await iterator?.return?.(); }
    catch { if (!options.signal.aborted) fatal = true; }
    observeRetirement(options.observeRetirement, "task_drain_started");
    await Promise.allSettled([...tasks, ...(heartbeatTask === undefined ? [] : [heartbeatTask])]);
    observeRetirement(options.observeRetirement, "task_drain_completed");
    observeRetirement(options.observeRetirement, "executor_retirement_started");
    try { await options.executor.retire(); }
    catch { if (!options.signal.aborted) fatal = true; }
    observeRetirement(options.observeRetirement, "executor_retirement_completed");
  }

  if (terminalFailure !== undefined) throw terminalFailure;
  if (fatal) throw routeFailure();
}

interface ExecuteCommandOptions {
  readonly options: NodeDevicePeerAgentRouteOptions;
  readonly command: DevicePeerCommand;
  readonly requestId: string;
  readonly generation: bigint;
  readonly commandController: AbortController;
  readonly routeSignal: AbortSignal;
  readonly queue: BoundedAsyncQueue<OpenDevicePeerAgentRouteRequest>;
}

async function executeCommand(input: ExecuteCommandOptions): Promise<void> {
  const abortCommand = (): void => input.commandController.abort();
  input.routeSignal.addEventListener("abort", abortCommand, { once: true });
  let sequence = 0n;
  try {
    await assertAuthority(input.options, input.routeSignal);
    await input.options.executor.execute(input.command, input.commandController.signal, async (result) => {
      if (input.routeSignal.aborted) throw routeFailure();
      await assertAuthority(input.options, input.routeSignal);
      if (result.sequence !== sequence + 1n
        || result.sequence > BigInt(Number.MAX_SAFE_INTEGER)) throw routeFailure();
      sequence = result.sequence;
      input.queue.push(create(OpenDevicePeerAgentRouteRequestSchema, {
        targetDeviceId: input.options.connection.deviceId,
        routeGeneration: input.generation,
        requestId: input.requestId,
        payload: { case: "result", value: result }
      }));
    });
  } finally {
    input.routeSignal.removeEventListener("abort", abortCommand);
  }
}

interface HeartbeatOptions {
  readonly options: NodeDevicePeerAgentRouteOptions;
  readonly generation: bigint;
  readonly intervalMs: number;
  readonly queue: BoundedAsyncQueue<OpenDevicePeerAgentRouteRequest>;
  readonly requestIds: Set<string>;
  readonly commandRequestIds: Set<string>;
  readonly helloRequestId: string;
  readonly commands: ReadonlyMap<string, AbortController>;
  readonly signal: AbortSignal;
  readonly failRoute: () => void;
}

async function pumpHeartbeats(input: HeartbeatOptions): Promise<void> {
  try {
    while (!input.signal.aborted) {
      await abortableDelay(input.intervalMs, input.signal);
      if (input.signal.aborted || input.commands.size > 0 || input.queue.size > 0) continue;
      await assertAuthority(input.options, input.signal);
      const requestId = freshRequestId(input.requestIds, input.commandRequestIds, input.helloRequestId, input.commands);
      input.queue.push(create(OpenDevicePeerAgentRouteRequestSchema, {
        targetDeviceId: input.options.connection.deviceId,
        routeGeneration: input.generation,
        requestId,
        payload: {
          case: "heartbeat",
          value: create(DevicePeerAgentHeartbeatSchema, { wakeNetwork: { interfaces: readWakeNetworkInterfaces() } })
        }
      }));
    }
  } catch {
    if (!input.signal.aborted) input.failRoute();
  }
}

async function acceptRoute(
  options: NodeDevicePeerAgentRouteOptions,
  response: OpenDevicePeerAgentRouteResponse,
  helloRequestId: string,
  signal: AbortSignal
): Promise<bigint> {
  validateIdentifier(response.requestId);
  if (response.targetDeviceId !== options.connection.deviceId
    || response.requestId !== helloRequestId
    || response.routeGeneration < 1n
    || response.routeGeneration > BigInt(Number.MAX_SAFE_INTEGER)
    || response.payload.case !== "accepted"
    || !sameCapabilities(response.payload.value.capabilities, options.executor.capabilities)
      && !sameCapabilities(response.payload.value.capabilities, options.executor.capabilities.filter(value => value !== DevicePeerCapabilityKind.DESKTOP_SETUP_SETTINGS))) {
    throw routeFailure();
  }
  await assertAuthority(options, signal);
  return response.routeGeneration;
}

function validateRouteEnvelope(
  response: OpenDevicePeerAgentRouteResponse,
  deviceId: string,
  generation: bigint
): void {
  validateIdentifier(response.requestId);
  if (response.targetDeviceId !== deviceId || response.routeGeneration !== generation) throw routeFailure();
}

async function assertAuthority(
  options: NodeDevicePeerAgentRouteOptions,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted || options.signal.aborted || !await options.isAuthorityCurrent(options.connection)) {
    throw routeFailure();
  }
}

function validateCapabilities(values: readonly DevicePeerCapabilityKind[]): void {
  if (values.length < 1 || new Set(values).size !== values.length
    || values.some((value) => value !== DevicePeerCapabilityKind.FILES
      && value !== DevicePeerCapabilityKind.PROCESS
      && value !== DevicePeerCapabilityKind.TERMINAL
      && value !== DevicePeerCapabilityKind.FORWARDING
      && value !== DevicePeerCapabilityKind.REMOTE_DESKTOP
      && value !== DevicePeerCapabilityKind.NATIVE_AGENTS && value !== DevicePeerCapabilityKind.EXTENSION_SYNC
      && value !== DevicePeerCapabilityKind.COLLABORATION_WORKERS && value !== DevicePeerCapabilityKind.DESKTOP_SETUP_SETTINGS
      && value !== DevicePeerCapabilityKind.HISTORY_READ && value !== DevicePeerCapabilityKind.PROVIDER_SCRIPT_READ
      && value !== DevicePeerCapabilityKind.TASK_CONTROL && value !== DevicePeerCapabilityKind.PROVIDER_SHARE_MANAGE
      && value !== DevicePeerCapabilityKind.PROVIDER_SETTINGS_MANAGE)) throw routeFailure();
}

function validateDeviceKind(value: DeviceKind): void {
  if (value !== DeviceKind.DESKTOP && value !== DeviceKind.SERVICE) throw routeFailure();
}

function sameCapabilities(
  left: readonly DevicePeerCapabilityKind[],
  right: readonly DevicePeerCapabilityKind[]
): boolean {
  return left.length === right.length && left.every((value) => right.includes(value));
}

function rememberRequestId(
  requestIds: Set<string>,
  commandRequestIds: Set<string>,
  helloRequestId: string,
  commands: ReadonlyMap<string, AbortController>,
  requestId: string
): void {
  while (requestIds.size >= MAXIMUM_ROUTE_REQUEST_IDS) {
    let evicted = false;
    for (const existing of requestIds) {
      if (existing === helloRequestId || commands.has(existing)) continue;
      requestIds.delete(existing);
      commandRequestIds.delete(existing);
      evicted = true;
      break;
    }
    if (!evicted) throw routeFailure();
  }
  requestIds.add(requestId);
}

function freshRequestId(
  requestIds: Set<string>,
  commandRequestIds?: Set<string>,
  helloRequestId?: string,
  commands?: ReadonlyMap<string, AbortController>
): string {
  let requestId = randomUUID();
  while (requestIds.has(requestId)) requestId = randomUUID();
  if (commandRequestIds !== undefined && helloRequestId !== undefined && commands !== undefined) {
    rememberRequestId(requestIds, commandRequestIds, helloRequestId, commands, requestId);
  } else {
    if (requestIds.size >= MAXIMUM_ROUTE_REQUEST_IDS) throw routeFailure();
    requestIds.add(requestId);
  }
  return requestId;
}

function validateIdentifier(value: string): void {
  if (value.length < 1 || value.length > MAXIMUM_IDENTIFIER_LENGTH
    || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) throw routeFailure();
}

function canonicalOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw routeFailure(); }
  if (url.origin !== value || (url.protocol !== "http:" && url.protocol !== "https:")) throw routeFailure();
  return url.origin;
}

function validAuthKey(value: string | undefined): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value);
}

function routeFailure(): Error {
  return new Error("Device peer agent route is unavailable.");
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolveDelay) => {
    const timer = setTimeout(finish, milliseconds);
    timer.unref();
    signal.addEventListener("abort", finish, { once: true });
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolveDelay();
    }
  });
}

class BoundedAsyncQueue<T> implements AsyncIterable<T>, AsyncIterator<T> {
  readonly #values: T[] = [];
  readonly #waiters: Array<{
    readonly resolve: (result: IteratorResult<T>) => void;
    readonly reject: (error: unknown) => void;
  }> = [];
  readonly #maximumSize: number;
  #closed = false;
  #error: Error | undefined;

  constructor(maximumSize: number) {
    this.#maximumSize = maximumSize;
  }

  get size(): number { return this.#values.length; }

  [Symbol.asyncIterator](): AsyncIterator<T> { return this; }

  push(value: T): void {
    if (this.#closed) throw routeFailure();
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) {
      waiter.resolve({ done: false, value });
      return;
    }
    if (this.#values.length >= this.#maximumSize) throw routeFailure();
    this.#values.push(value);
  }

  next(): Promise<IteratorResult<T>> {
    const value = this.#values.shift();
    if (value !== undefined) return Promise.resolve({ done: false, value });
    if (this.#error !== undefined) return Promise.reject(this.#error);
    if (this.#closed) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }));
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter.resolve({ done: true, value: undefined });
  }

  fail(error: Error): void {
    if (this.#closed) return;
    this.#error = error;
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }
}

export function createNodeDevicePeerAgentRoutePort(): NodeDevicePeerAgentRoutePort {
  return Object.freeze({
    async readServerId(origin: string, signal: AbortSignal, endpointPublicKey?: string, endpoint?: NodeDevicePeerAgentTransport) {
      const response = await createClient(
        ConnectionService,
        createDevicePeerAgentTransport(origin, undefined, undefined, endpointPublicKey, endpoint)
      ).getServerInfo({}, { signal });
      const serverId = response.server?.serverId;
      if (serverId === undefined) throw routeFailure();
      return serverId;
    },
    async verifyIdentity(
      origin: string,
      authKey: string,
      connection: NodeDevicePeerAgentConnection,
      signal: AbortSignal,
      endpointPublicKey?: string,
      endpoint?: NodeDevicePeerAgentTransport
    ) {
      validateDeviceKind(connection.expectedDeviceKind);
      const client = createClient(ConnectionService, createDevicePeerAgentTransport(origin, authKey, undefined, endpointPublicKey ?? connection.endpointPublicKey, endpoint));
      const [connectionResponse, deviceResponse] = await Promise.all([
        client.getConnection({ connectionId: connection.credentialId }, { signal }),
        client.getDevice({ deviceId: connection.deviceId }, { signal })
      ]);
      const authenticatedConnection = connectionResponse.connection;
      const device = deviceResponse.device;
      if (authenticatedConnection === undefined || device === undefined
        || authenticatedConnection.connectionId !== connection.credentialId
        || authenticatedConnection.deviceId !== connection.deviceId
        || authenticatedConnection.state !== ConnectionState.CONNECTED
        || device.deviceId !== connection.deviceId
        || device.kind !== connection.expectedDeviceKind
        || device.revoked
        || !device.connectionIds.includes(connection.credentialId)) {
        throw new ConnectError("The Device peer connection requires explicit authorization recovery.", Code.PermissionDenied);
      }
    },
    open(
      origin: string,
      routeAuthorization: string,
      requests: AsyncIterable<OpenDevicePeerAgentRouteRequest>,
      signal: AbortSignal,
      endpointPublicKey?: string,
      observeRetirement?: (stage: NodeDevicePeerAgentRetirementStage) => void,
      endpoint?: NodeDevicePeerAgentTransport
    ) {
      const client = createClient(
        DevicePeerService,
        createDevicePeerAgentTransport(origin, undefined, routeAuthorization, endpointPublicKey, endpoint)
      );
      return openSplitDevicePeerAgentRoute(client, requests, signal, observeRetirement);
    }
  });
}

export const DEFAULT_NODE_DEVICE_PEER_AGENT_ROUTE_PORT = createNodeDevicePeerAgentRoutePort();

function createDevicePeerAgentTransport(
  origin: string,
  authKey?: string,
  routeAuthorization?: string,
  endpointPublicKey?: string,
  endpoint?: NodeDevicePeerAgentTransport
): Transport {
  const interceptors: Interceptor[] = [];
  if (authKey !== undefined || routeAuthorization !== undefined) interceptors.push((next) => (request) => {
    if (authKey !== undefined) request.header.set("authorization", `Bearer ${authKey}`);
    if (routeAuthorization !== undefined) {
      request.header.set(DEVICE_PEER_AGENT_AUTHORIZATION_HEADER, `Bearer ${routeAuthorization}`);
    }
    return next(request);
  });
  return createConnectTransport({
    baseUrl: origin,
    endpointPublicKey,
    ...endpoint,
    httpVersion: "1.1",
    useBinaryFormat: true,
    interceptors
  });
}

function openSplitDevicePeerAgentRoute(
  client: ReturnType<typeof createClient<typeof DevicePeerService>>,
  requests: AsyncIterable<OpenDevicePeerAgentRouteRequest>,
  signal: AbortSignal,
  observer?: (stage: NodeDevicePeerAgentRetirementStage) => void
): AsyncIterable<OpenDevicePeerAgentRouteResponse> {
  return (async function* () {
    const routeController = new AbortController();
    const abortRoute = (): void => routeController.abort();
    signal.addEventListener("abort", abortRoute, { once: true });
    const input = requests[Symbol.asyncIterator]();
    let downstream: AsyncIterator<OpenDevicePeerAgentCommandRouteResponse> | undefined;
    let upload: Promise<unknown> | undefined;
    try {
      const firstRequest = await input.next();
      if (firstRequest.done || firstRequest.value.payload.case !== "hello") throw routeFailure();
      downstream = client.openDevicePeerAgentCommandRoute(
        create(OpenDevicePeerAgentCommandRouteRequestSchema, {
          targetDeviceId: firstRequest.value.targetDeviceId,
          routeGeneration: firstRequest.value.routeGeneration,
          requestId: firstRequest.value.requestId,
          payload: firstRequest.value.payload
        }),
        { signal: routeController.signal }
      )[Symbol.asyncIterator]();
      const firstResponse = await downstream.next();
      if (firstResponse.done) throw routeFailure();

      const upstream = (async function* () {
        yield create(PublishDevicePeerAgentRouteRequestSchema, {
          targetDeviceId: firstResponse.value.targetDeviceId,
          routeGeneration: firstResponse.value.routeGeneration,
          requestId: firstResponse.value.requestId,
          payload: {
            case: "attachment",
            value: create(DevicePeerAgentRouteAttachmentSchema)
          }
        });
        for (;;) {
          const next = await input.next();
          if (next.done) return;
          if (next.value.payload.case !== "result" && next.value.payload.case !== "heartbeat") {
            throw routeFailure();
          }
          yield create(PublishDevicePeerAgentRouteRequestSchema, {
            targetDeviceId: next.value.targetDeviceId,
            routeGeneration: next.value.routeGeneration,
            requestId: next.value.requestId,
            payload: next.value.payload
          });
        }
      })();
      upload = client.publishDevicePeerAgentRoute(upstream, { signal: routeController.signal });
      const uploadClosed = upload.then(
        () => ({ case: "uploadClosed" as const }),
        (error: unknown) => ({ case: "uploadFailed" as const, error })
      );

      yield create(OpenDevicePeerAgentRouteResponseSchema, {
        targetDeviceId: firstResponse.value.targetDeviceId,
        routeGeneration: firstResponse.value.routeGeneration,
        requestId: firstResponse.value.requestId,
        payload: firstResponse.value.payload
      });
      for (;;) {
        const next = await Promise.race([
          downstream.next().then((value) => ({ case: "downstream" as const, value })),
          uploadClosed
        ]);
        if (next.case === "uploadClosed") throw routeFailure();
        if (next.case === "uploadFailed") throw next.error;
        if (next.value.done) return;
        yield create(OpenDevicePeerAgentRouteResponseSchema, {
          targetDeviceId: next.value.value.targetDeviceId,
          routeGeneration: next.value.value.routeGeneration,
          requestId: next.value.value.requestId,
          payload: next.value.value.payload
        });
      }
    } finally {
      signal.removeEventListener("abort", abortRoute);
      routeController.abort();
      observeRetirement(observer, "split_downstream_retirement_started");
      try { await downstream?.return?.(); } catch { /* The route is already closed. */ }
      observeRetirement(observer, "split_downstream_retirement_completed");
      observeRetirement(observer, "split_upload_retirement_started");
      if (upload !== undefined) await Promise.allSettled([upload]);
      observeRetirement(observer, "split_upload_retirement_completed");
    }
  })();
}

function observeRetirement(
  observer: ((stage: NodeDevicePeerAgentRetirementStage) => void) | undefined,
  stage: NodeDevicePeerAgentRetirementStage
): void {
  try { observer?.(stage); } catch { /* Diagnostics never own route retirement. */ }
}
