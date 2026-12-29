import { randomUUID } from "node:crypto";

import { clone, create, isMessage, fromBinary, toBinary } from "@bufbuild/protobuf";
import { DevicePeerAcknowledgementSchema, DevicePeerCommandSchema, DevicePeerCloseRemoteDesktopCredentialsActionSchema, DevicePeerStopRemoteDesktopActionSchema,
  DevicePeerCapabilityKind, DevicePeerFailureSchema, RemoteDesktopCredentialResultSchema, RemoteDesktopFailureReason, RemoteDesktopLeaseSchema,
  DevicePeerEffectKind as ContractDevicePeerEffectKind, ReplyAccessBlockReason, type DevicePeerCommand,
  CloseHostedAgentRequestSchema, CloseHostedAgentResponseSchema, HostedAgentPeerMethod, DevicePeerHostedAgentResultSchema,
  HostedAgentGuestRelayScopeSchema, HostedAgentGuestRelayRequestSchema } from "@joko/contracts";
import {
  DevicePeerRegistryError,
  isRemoteDesktopCredentialHandle,
  DevicePeerRouteRegistry,
  type DevicePeerAgentOutcome,
  type DevicePeerCapability,
  type DevicePeerEffectKind,
  type DevicePeerMultiplexEvent,
  type DevicePeerResponseFrame,
  type DevicePeerRouteLease,
  type DevicePeerRouteTransport,
  type RegisteredDevicePeerClaim
} from "@joko/device-peer";
import type {
  ConnectionRecord,
  DeviceControlRelationRecord,
  DeviceRecord,
  OperationalStore
} from "@joko/store";

const REQUIRED_SELECTION_CAPABILITIES = ["files", "process"] as const satisfies readonly DevicePeerCapability[];

export interface DevicePeerSelectionIdentity {
  readonly targetDeviceId: string;
  readonly targetDeviceRevision: bigint;
  readonly relationId: string;
  readonly relationRevision: bigint;
  readonly routeGeneration: number;
}

export interface DevicePeerSelectionView extends DevicePeerSelectionIdentity {
  readonly displayName: string;
  readonly kind: "desktop" | "service";
  readonly platform: string;
  readonly capabilities: readonly DevicePeerCapability[];
  readonly supportsMachineStatus?: boolean;
}

export interface DevicePeerAuthority {
  /** Present only for controller-facing selection/browse calls. */
  readonly controllerConnectionId?: string;
  readonly controllerDeviceId: string;
  readonly identity: DevicePeerSelectionIdentity;
  readonly capabilities: readonly DevicePeerCapability[];
  assertCurrent(requiredCapabilities?: readonly DevicePeerCapability[]): void;
}

/**
 * Keeps one accepted start-command claim alive while its process, PTY, or
 * forwarding stream is still emitting. Closing the lease retires only the
 * controller-side stream ownership; it never replays or cancels a target
 * effect implicitly.
 */
export interface DevicePeerStreamLease {
  readonly requestId: string;
  readonly response: DevicePeerResponseFrame;
  close(): void;
}

export class DevicePeerAuthorityError extends Error {
  constructor(
    readonly code:
      | "access_revoked"
      | "capability_unavailable"
      | "invalid_identity"
      | "route_unavailable"
      | "stale_authority",
    message: string
  ) {
    super(message);
    this.name = "DevicePeerAuthorityError";
  }
}

/**
 * The sole service-side owner of live Device peer routes. Durable product
 * entities remain in OperationalStore; this owner retains no credential,
 * Target, Workspace, Session, Event, or request payload after a claim ends.
 */
export class DevicePeerOwner {
  readonly #store: OperationalStore;
  readonly #routes: DevicePeerRouteRegistry;
  readonly #available = new Set<(deviceId: string) => void>();
  readonly #offlineSince = new Map<string, number>();
  readonly #providerShutdown = new Map<string, { connectionId: string; connectionRevision: bigint; revision: bigint; at: number }>();
  offlineForMs(deviceId: string): number | undefined {
    const since = this.#offlineSince.get(deviceId);
    return since === undefined ? undefined : performance.now() - since;
  }
  /** Only a final frame from the current native route extends a reconnect wait. */
  retireProvider(connection: ConnectionRecord, generation: number): boolean {
    const current = this.#currentConnection(connection), route = this.#routes.getRoute(current.deviceId);
    if (!route || route.routeGeneration !== generation || !route.capabilities.includes("native_agents")) return false;
    const revision = this.#store.readRevision();
    if (!this.retireRoute(route, "connection_closed") || this.#routes.getRoute(current.deviceId)) return false;
    this.#providerShutdown.set(current.deviceId, { connectionId: current.id, connectionRevision: current.revision, revision, at: performance.now() });
    if (this.#providerShutdown.size > 256) this.#providerShutdown.delete(this.#providerShutdown.keys().next().value!);
    return true;
  }

  providerRestarting(controllerDeviceId: string, targetDeviceId: string): boolean {
    const notice = this.#providerShutdown.get(targetDeviceId);
    if (!notice) return false;
    if (performance.now() - notice.at >= 120_000) {
      this.#providerShutdown.delete(targetDeviceId);
      return false;
    }
    try {
      const { controller, target, relation } = originalDeviceControlRelation(this.#store, controllerDeviceId, targetDeviceId);
      const connection = this.#store.getConnection(notice.connectionId);
      return connection.state === "active" && connection.revision === notice.connectionRevision && connection.deviceId === target.id
        && controller.revision <= notice.revision && target.revision <= notice.revision && relation.revision <= notice.revision;
    } catch { return false; }
  }
  readonly #localDesktopChanged = new Set<() => void>();
  readonly #localDesktopHostConnection: ((connection: ConnectionRecord) => boolean) | undefined;
  readonly #onDeviceRevoked: ((deviceId: string, listener: () => void) => () => void) | undefined;
  readonly #localDesktopRoutes = new Map<string, { readonly connection: ConnectionRecord; readonly generation: number }>();
  readonly #pendingLocalDesktopRoutes = new Map<string, { readonly connection: ConnectionRecord; readonly generation: number }>();

  constructor(options: { readonly store: OperationalStore; readonly routes?: DevicePeerRouteRegistry;
    readonly localDesktopHostConnection?: (connection: ConnectionRecord) => boolean;
    readonly onDeviceRevoked?: (deviceId: string, listener: () => void) => () => void }) {
    this.#store = options.store;
    this.#routes = options.routes ?? new DevicePeerRouteRegistry();
    this.#localDesktopHostConnection = options.localDesktopHostConnection;
    this.#onDeviceRevoked = options.onDeviceRevoked;
  }

  registerRoute(
    connection: ConnectionRecord,
    transport: DevicePeerRouteTransport,
    options: { readonly deferredActivation?: boolean; readonly supportsMachineStatus?: boolean } = {}
  ): DevicePeerRouteLease {
    const current = this.#currentConnection(connection);
    const device = this.#store.getDevice(current.deviceId);
    requireAgentDevice(device);
    const lease = this.#routes.registerRoute(device.id, transport, options);
    this.#pendingLocalDesktopRoutes.delete(device.id);
    const proof = this.#localDesktopHostConnection?.(current) === true ? { connection: current, generation: lease.routeGeneration } : undefined;
    if (options.deferredActivation) {
      if (proof !== undefined) this.#pendingLocalDesktopRoutes.set(device.id, proof);
    } else {
      const hadLocalDesktop = this.#localDesktopRoutes.delete(device.id);
      if (proof !== undefined) this.#localDesktopRoutes.set(device.id, proof);
      if (hadLocalDesktop || proof) for (const listener of this.#localDesktopChanged) listener();
    }
    if (!options.deferredActivation) {
      this.#providerShutdown.delete(device.id);
      this.#offlineSince.delete(device.id);
      for (const listener of this.#available) listener(device.id);
    }
    return lease;
  }

  onRouteAvailable(listener: (deviceId: string) => void): () => void {
    this.#available.add(listener);
    return () => { this.#available.delete(listener); };
  }

  onLocalDesktopRouteChanged(listener: () => void): () => void {
    this.#localDesktopChanged.add(listener);
    return () => { this.#localDesktopChanged.delete(listener); };
  }

  /** Registered only from an independently authenticated managed Desktop agent;
   * never inferred from an SDP address, platform string or Desktop kind. */
  isLocalDesktopRoute(identity: Pick<DevicePeerSelectionIdentity, "targetDeviceId" | "routeGeneration">): boolean {
    const proof = this.#localDesktopRoutes.get(identity.targetDeviceId);
    if (!proof || proof.generation !== identity.routeGeneration || this.#routes.getRoute(identity.targetDeviceId)?.routeGeneration !== identity.routeGeneration) return false;
    try { return this.#localDesktopHostConnection?.(this.#currentConnection(proof.connection)) === true; }
    catch { return false; }
  }

  localDesktopRouteConnectionId(identity: Pick<DevicePeerSelectionIdentity, "targetDeviceId" | "routeGeneration">): string | undefined {
    return this.isLocalDesktopRoute(identity) ? this.#localDesktopRoutes.get(identity.targetDeviceId)?.connection.id : undefined;
  }

  captureLocalDesktopController(): { readonly connection: ConnectionRecord; readonly assertCurrent: () => void } | undefined {
    const routes = this.#routes.listRoutes([]).filter(route => this.isLocalDesktopRoute(route));
    if (routes.length !== 1) return undefined;
    const route = routes[0]!;
    const connection = this.#localDesktopRoutes.get(route.targetDeviceId)!.connection;
    return { connection, assertCurrent: () => {
      if (this.localDesktopRouteConnectionId(route) !== connection.id) throw staleAuthority();
    } };
  }

  captureDesktopSetup(controller: ConnectionRecord, expectedOwner?: string): DevicePeerAuthority | undefined {
    const current = this.#currentConnection(controller);
    const required = ["desktop_setup_settings"] as const;
    const routes = this.#routes.listRoutes(required).filter(route => this.isLocalDesktopRoute(route));
    if (routes.length !== 1) return undefined;
    const route = routes[0]!;
    if (expectedOwner !== undefined && expectedOwner !== route.targetDeviceId) return undefined;
    const target = this.#store.getDevice(route.targetDeviceId);
    if (target.kind !== "desktop" || target.state !== "active") return undefined;
    if (target.id !== current.deviceId) {
      const peer = this.listForCapabilities(current, required, { kind: "desktop" }).find(view => view.targetDeviceId === target.id);
      if (!peer) return undefined;
      const captured = this.capture(current, peer, required);
      return { ...captured, capabilities: required, assertCurrent: (requested = required) => {
        captured.assertCurrent(required);
        if (!hasCapabilities(required, requested) || !this.isLocalDesktopRoute(peer)) throw staleAuthority();
      } };
    }
    return this.#captureSelfDesktop(current, target, route, required);
  }

  captureLocalMachineStatus(controller: ConnectionRecord): DevicePeerAuthority | undefined {
    const current = this.#currentConnection(controller);
    const route = this.#routes.getRoute(current.deviceId);
    if (!route || !this.#routes.supportsMachineStatus(current.deviceId)) return undefined;
    return this.#captureSelfDesktop(current, this.#store.getDevice(current.deviceId), route, ["process"]);
  }

  #captureSelfDesktop(current: ConnectionRecord, target: DeviceRecord, route: DevicePeerRouteLease,
    required: readonly DevicePeerCapability[]): DevicePeerAuthority | undefined {
    if (target.kind !== "desktop" || target.state !== "active" || target.id !== current.deviceId
      || this.localDesktopRouteConnectionId(route) !== current.id || !hasCapabilities(route.capabilities, required)) return undefined;
    const identity = { targetDeviceId: target.id, targetDeviceRevision: target.revision,
      relationId: current.id, relationRevision: current.revision, routeGeneration: route.routeGeneration };
    return { controllerConnectionId: current.id, controllerDeviceId: current.deviceId, identity, capabilities: required,
      assertCurrent: (requested = required) => {
        this.#currentConnection(current);
        if (!hasCapabilities(required, requested) || this.localDesktopRouteConnectionId(route) !== current.id
          || this.#store.getDevice(target.id).revision !== target.revision) throw staleAuthority();
      } };
  }

  activateRoute(identity: Pick<DevicePeerRouteLease, "targetDeviceId" | "routeGeneration">): DevicePeerRouteLease {
    const lease = this.#routes.activateRoute(identity);
    this.#providerShutdown.delete(identity.targetDeviceId);
    this.#offlineSince.delete(identity.targetDeviceId);
    const proof = this.#pendingLocalDesktopRoutes.get(identity.targetDeviceId);
    this.#pendingLocalDesktopRoutes.delete(identity.targetDeviceId);
    const hadLocalDesktop = this.#localDesktopRoutes.delete(identity.targetDeviceId);
    if (proof?.generation === lease.routeGeneration) this.#localDesktopRoutes.set(identity.targetDeviceId, proof);
    if (hadLocalDesktop || proof?.generation === lease.routeGeneration) for (const listener of this.#localDesktopChanged) listener();
    for (const listener of this.#available) listener(identity.targetDeviceId);
    return lease;
  }

  retireRoute(
    identity: Pick<DevicePeerRouteLease, "targetDeviceId" | "routeGeneration">,
    reason: "replaced" | "connection_closed" | "authority_changed" | "shutdown"
  ): boolean {
    const retired = this.#routes.retireRoute(identity, reason);
    if (retired && !this.#routes.getRoute(identity.targetDeviceId)) this.#offlineSince.set(identity.targetDeviceId, performance.now());
    if (retired && this.#localDesktopRoutes.get(identity.targetDeviceId)?.generation === identity.routeGeneration) {
      this.#localDesktopRoutes.delete(identity.targetDeviceId);
      for (const listener of this.#localDesktopChanged) listener();
    }
    if (retired && this.#pendingLocalDesktopRoutes.get(identity.targetDeviceId)?.generation === identity.routeGeneration) this.#pendingLocalDesktopRoutes.delete(identity.targetDeviceId);
    return retired;
  }

  list(controller: ConnectionRecord): readonly DevicePeerSelectionView[] {
    return this.listForCapabilities(controller, REQUIRED_SELECTION_CAPABILITIES);
  }

  /**
   * Lists an independently scoped capability surface without weakening the
   * files+process selection semantics of list().
   */
  listForCapabilities(
    controller: ConnectionRecord,
    requiredCapabilities: readonly DevicePeerCapability[],
    options: { readonly kind?: "desktop" | "service" } = {}
  ): readonly DevicePeerSelectionView[] {
    const current = this.#currentConnection(controller);
    const controllerDevice = this.#store.getDevice(current.deviceId);
    if (controllerDevice.state !== "active") throw accessRevoked();
    const views: DevicePeerSelectionView[] = [];
    for (const route of this.#routes.listRoutes(requiredCapabilities)) {
      if (route.targetDeviceId === current.deviceId) {
        continue;
      }
      const target = this.#store.getDevice(route.targetDeviceId);
      if (options.kind !== undefined && target.kind !== options.kind) continue;
      const relation = this.#store.getDeviceControlRelation(current.deviceId, target.id);
      if (!relationIsEffective(controllerDevice, target, relation)) continue;
      views.push(Object.freeze({
        ...selectionIdentity(target, relation, route.routeGeneration),
        displayName: target.name,
        kind: target.kind as "desktop" | "service",
        platform: target.platform,
        capabilities: Object.freeze([...route.capabilities]),
        ...(this.#routes.supportsMachineStatus(target.id) ? { supportsMachineStatus: true } : {})
      }));
    }
    return Object.freeze(views.sort((left, right) => left.displayName.localeCompare(right.displayName)
      || left.targetDeviceId.localeCompare(right.targetDeviceId)));
  }

  capture(
    controller: ConnectionRecord,
    identity: DevicePeerSelectionIdentity,
    requiredCapabilities: readonly DevicePeerCapability[] = REQUIRED_SELECTION_CAPABILITIES
  ): DevicePeerAuthority {
    validateSelectionIdentity(identity);
    const current = this.#currentConnection(controller);
    if (current.deviceId !== controller.deviceId) throw staleAuthority();
    return this.#authority(controller, controller.deviceId, identity, requiredCapabilities);
  }

  /**
   * Re-resolves a durable Target/Session binding to the current route while
   * retaining the exact controller->target relation chosen at creation.
   * A Connection or route generation is deliberately not durable authority.
   */
  hasActiveRelation(controllerDeviceId: string, targetDeviceId: string): boolean {
    return hasEffectiveDeviceControlRelation(this.#store, controllerDeviceId, targetDeviceId);
  }

  hasExplicitInboundGrant(controllerDeviceId: string, targetDeviceId: string): boolean {
    return this.#store.hasExplicitDeviceControllerGrant(controllerDeviceId, targetDeviceId);
  }

  captureBinding(
    controllerDeviceId: string,
    targetDeviceId: string,
    requiredCapabilities: readonly DevicePeerCapability[] = REQUIRED_SELECTION_CAPABILITIES,
    expectedRelation?: { readonly relationId: string; readonly relationRevision: string }
  ): DevicePeerAuthority {
    const { controller, target, relation } = originalDeviceControlRelation(this.#store, controllerDeviceId, targetDeviceId, expectedRelation);
    const route = this.#routes.getRoute(target.id);
    if (route === undefined) throw routeUnavailable();
    if (!hasCapabilities(route.capabilities, requiredCapabilities)) throw capabilityUnavailable();
    return this.#authority(
      undefined,
      controller.id,
      selectionIdentity(target, relation, route.routeGeneration),
      requiredCapabilities
    );
  }

  #authority(
    controller: ConnectionRecord | undefined,
    controllerDeviceId: string,
    identity: DevicePeerSelectionIdentity,
    requiredCapabilities: readonly DevicePeerCapability[]
  ): DevicePeerAuthority {
    const capturedRoute = this.#routes.getRoute(identity.targetDeviceId);
    if (capturedRoute === undefined || capturedRoute.routeGeneration !== identity.routeGeneration) {
      throw routeUnavailable();
    }
    if (!hasCapabilities(capturedRoute.capabilities, requiredCapabilities)) throw capabilityUnavailable();
    const authority = Object.freeze({
      ...(controller === undefined ? {} : { controllerConnectionId: controller.id }),
      controllerDeviceId,
      identity: Object.freeze({ ...identity }),
      capabilities: Object.freeze([...capturedRoute.capabilities]),
      assertCurrent: (required: readonly DevicePeerCapability[] = requiredCapabilities): void => {
        const current = controller === undefined ? undefined : this.#currentConnection(controller);
        if (current !== undefined && current.deviceId !== controllerDeviceId) throw staleAuthority();
        const controllerDevice = this.#store.getDevice(controllerDeviceId);
        const target = this.#store.getDevice(identity.targetDeviceId);
        const relation = this.#store.getDeviceControlRelation(controllerDevice.id, target.id);
        if (target.revision !== identity.targetDeviceRevision || relation.revision !== identity.relationRevision
          || relationId(relation) !== identity.relationId) throw staleAuthority();
        if (!relationIsEffective(controllerDevice, target, relation)) throw accessRevoked();
        const route = this.#routes.getRoute(target.id);
        if (route === undefined || route.routeGeneration !== identity.routeGeneration) throw routeUnavailable();
        if (!hasCapabilities(route.capabilities, required)) throw capabilityUnavailable();
      }
    } satisfies DevicePeerAuthority);
    authority.assertCurrent(requiredCapabilities);
    return authority;
  }

  async dispatch(
    authority: DevicePeerAuthority,
    input: {
      readonly requestId?: string;
      readonly capability: DevicePeerCapability;
      readonly effectKind: DevicePeerEffectKind;
      readonly action: string;
      readonly payload: unknown;
      readonly signal?: AbortSignal;
    }
  ): Promise<DevicePeerResponseFrame> {
    authority.assertCurrent([input.capability]);
    const nativeCleanup = input.action === "requestRemoteDesktopCredentials"
      && isMessage(input.payload, DevicePeerCommandSchema)
      && input.payload.action.case === "requestRemoteDesktopCredentials"
      && input.payload.action.value.request.case === "open"
      ? this.captureRemoteDesktopCredentialCleanup(authority) : undefined;
    const leaseCleanup = input.action === "startRemoteDesktop" && isMessage(input.payload, DevicePeerCommandSchema)
      && input.payload.action.case === "startRemoteDesktop" ? this.captureRemoteDesktopLeaseCleanup(authority) : undefined;
    const claim = this.#routes.registerClaim({
      requestId: input.requestId ?? randomUUID(),
      controllerDeviceId: authority.controllerDeviceId,
      targetDeviceId: authority.identity.targetDeviceId,
      routeGeneration: authority.identity.routeGeneration,
      capability: input.capability,
      effectKind: input.effectKind,
      action: input.action,
      payload: injectControllerIdentity(input.payload, authority.controllerDeviceId)
    });
    let stopRevocation: (() => void) | undefined;
    try {
      let signal = input.signal;
      if ((input.capability === "files" && input.action === "renameFile" || input.capability === "desktop_setup_settings" || input.capability === "task_control"
        || input.capability === "provider_share_manage" || input.capability === "provider_settings_manage"
        || input.action === "requestRemoteDesktopConsent" || input.action === "wakePeerNetwork" || input.action === "readMachineStatus")
        && this.#onDeviceRevoked !== undefined) {
        const revoked = new AbortController();
        stopRevocation = this.#onDeviceRevoked(authority.controllerDeviceId, () => revoked.abort(accessRevoked()));
        signal = signal === undefined ? revoked.signal : AbortSignal.any([signal, revoked.signal]);
      }
      const response = await this.#routes.dispatch(claim, signal);
      try {
        authority.assertCurrent([input.capability]);
      } catch (error) {
        if (response.outcome === "outcome_unknown") return response;
        if (nativeCleanup !== undefined && response.outcome === "completed") {
          const payload = response.value as { readonly case?: unknown; readonly value?: unknown } | undefined;
          if (payload?.case === "remoteDesktopCredentials" && isMessage(payload.value, RemoteDesktopCredentialResultSchema)
            && payload.value.result.case === "opened" && isRemoteDesktopCredentialHandle(payload.value.result.value.handle)) {
            void nativeCleanup(payload.value.result.value.handle, AbortSignal.timeout(2_000)).catch(() => undefined);
          }
        }
        if (leaseCleanup !== undefined && response.outcome === "completed") {
          const payload = response.value as { readonly case?: unknown; readonly value?: unknown } | undefined;
          if (payload?.case === "remoteDesktopLease" && isMessage(payload.value, RemoteDesktopLeaseSchema)) {
            void leaseCleanup(payload.value.leaseId, AbortSignal.timeout(2_000)).catch(() => undefined);
          }
        }
        if (input.effectKind === "side_effect" && response.outcome !== "aborted") {
          return responseFromAuthorityLoss(authority, claim.requestId);
        }
        throw error;
      }
      return response;
    } finally {
      stopRevocation?.();
      try { this.#routes.forgetClaim(claim); } catch (error) {
        if (!(error instanceof DevicePeerRegistryError)) throw error;
      }
    }
  }

  /** Capture a handle close on the original authenticated target route. */
  captureRemoteDesktopCredentialCleanup(
    authority: DevicePeerAuthority
  ): (handle: string, signal?: AbortSignal) => Promise<void> {
    return this.#captureRemoteDesktopCleanup(authority, "closeRemoteDesktopCredentials");
  }

  /** Capture a plain lease stop on the original authenticated target route. */
  captureRemoteDesktopLeaseCleanup(authority: DevicePeerAuthority): (leaseId: string, signal?: AbortSignal) => Promise<void> {
    return this.#captureRemoteDesktopCleanup(authority, "stopRemoteDesktop");
  }

  #captureRemoteDesktopCleanup(authority: DevicePeerAuthority, action: "closeRemoteDesktopCredentials" | "stopRemoteDesktop"):
    (id: string, signal?: AbortSignal) => Promise<void> {
    authority.assertCurrent(["remote_desktop"]);
    const route = this.#routes.getRoute(authority.identity.targetDeviceId);
    if (route === undefined || route.routeGeneration !== authority.identity.routeGeneration) throw accessRevoked();
    const controllerDeviceId = authority.controllerDeviceId;
    return async (id, signal) => {
      const valid = action === "closeRemoteDesktopCredentials" ? isRemoteDesktopCredentialHandle(id)
        : id.length >= 1 && id.length <= 256 && id.trim() === id && !/[\u0000-\u001f\u007f]/u.test(id);
      if (!valid) throw new DevicePeerAuthorityError("invalid_identity", "Invalid Remote Desktop cleanup identity.");
      if (this.#routes.getRoute(route.targetDeviceId) !== route) {
        if (action === "stopRemoteDesktop") throw routeUnavailable();
        return;
      }
      const command = create(DevicePeerCommandSchema, {
        capability: DevicePeerCapabilityKind.REMOTE_DESKTOP,
        effect: ContractDevicePeerEffectKind.SIDE_EFFECT,
        action: action === "closeRemoteDesktopCredentials"
          ? { case: action, value: create(DevicePeerCloseRemoteDesktopCredentialsActionSchema, { handle: id }) }
          : { case: action, value: create(DevicePeerStopRemoteDesktopActionSchema, { leaseId: id }) }
      });
      const claim = this.#routes.registerClaim({
        requestId: randomUUID(), controllerDeviceId, targetDeviceId: route.targetDeviceId,
        routeGeneration: route.routeGeneration, capability: "remote_desktop", effectKind: "side_effect",
        action, payload: injectControllerIdentity(command, controllerDeviceId)
      });
      try {
        const response = await this.#routes.dispatch(claim, signal);
        if (action !== "stopRemoteDesktop") return;
        if (response.outcome === "completed") {
          const result = response.value as { readonly case?: unknown; readonly value?: unknown } | undefined;
          if (result?.case === "acknowledgement" && isMessage(result.value, DevicePeerAcknowledgementSchema)) return;
        } else if (response.outcome === "failed" && isMessage(response.failure, DevicePeerFailureSchema)) {
          const reason = response.failure.remoteDesktop?.reason;
          if (reason === RemoteDesktopFailureReason.STOPPED || reason === RemoteDesktopFailureReason.LEASE_EXPIRED) return;
        }
        throw routeUnavailable();
      }
      finally {
        try { this.#routes.forgetClaim(claim); }
        catch (error) { if (!(error instanceof DevicePeerRegistryError)) throw error; }
      }
    };
  }

  /** Exact native-run cleanup reserved while the ordinary relation is current.
   * Revocation cannot revive reads, prompts or settings; it can still close the
   * already owned native process on the same captured target route. */
  captureHostedAgentCleanup(authority: DevicePeerAuthority, runId: string, guestRelay?: { readonly scope: import("@joko/contracts").HostedAgentGuestRelayScope; readonly shouldPurge?: () => boolean }): (signal?: AbortSignal) => Promise<void> {
    authority.assertCurrent(["native_agents"]);
    if (!runId || runId.length > 512 || /[\0\r\n]/u.test(runId)) throw new DevicePeerAuthorityError("invalid_identity", "The native run identity is invalid.");
    const route = this.#routes.getRoute(authority.identity.targetDeviceId);
    if (route === undefined || route.routeGeneration !== authority.identity.routeGeneration) throw routeUnavailable();
    const guestScope = guestRelay === undefined ? undefined : clone(HostedAgentGuestRelayScopeSchema, guestRelay.scope);
    return async signal => {
      if (this.#routes.getRoute(route.targetDeviceId) !== route) throw routeUnavailable();
      const command = create(DevicePeerCommandSchema, { capability: DevicePeerCapabilityKind.NATIVE_AGENTS, effect: ContractDevicePeerEffectKind.SIDE_EFFECT,
        action: { case: "invokeHostedAgent", value: { method: guestScope === undefined ? HostedAgentPeerMethod.CLOSE : HostedAgentPeerMethod.GUEST_RELAY_CLOSE,
          requestBytes: guestScope === undefined ? toBinary(CloseHostedAgentRequestSchema, create(CloseHostedAgentRequestSchema, { format: 1, runId }))
            : toBinary(HostedAgentGuestRelayRequestSchema, create(HostedAgentGuestRelayRequestSchema, { scope: guestScope,
              requestBytes: toBinary(CloseHostedAgentRequestSchema, create(CloseHostedAgentRequestSchema, { format: 1, runId })), purge: guestRelay?.shouldPurge?.() === true })) } } });
      const claim = this.#routes.registerClaim({ requestId: randomUUID(), controllerDeviceId: authority.controllerDeviceId,
        targetDeviceId: route.targetDeviceId, routeGeneration: route.routeGeneration, capability: "native_agents", effectKind: "side_effect",
        action: "invokeHostedAgent", payload: injectControllerIdentity(command, authority.controllerDeviceId) });
      try {
        const response = await this.#routes.dispatch(claim, signal);
        const payload = response.outcome === "completed" ? response.value as { case?: unknown; value?: unknown } | undefined : undefined;
        if (payload?.case !== "hostedAgent" || !isMessage(payload.value, DevicePeerHostedAgentResultSchema)
          || fromBinary(CloseHostedAgentResponseSchema, payload.value.responseBytes).format !== 1) throw routeUnavailable();
      } finally {
        try { this.#routes.forgetClaim(claim); } catch (error) { if (!(error instanceof DevicePeerRegistryError)) throw error; }
      }
    };
  }

  async dispatchStream(
    authority: DevicePeerAuthority,
    input: {
      readonly requestId?: string;
      readonly capability: DevicePeerCapability;
      readonly effectKind: DevicePeerEffectKind;
      readonly action: string;
      readonly payload: unknown;
      readonly signal?: AbortSignal;
    },
    listener: (event: DevicePeerMultiplexEvent) => void
  ): Promise<DevicePeerStreamLease> {
    authority.assertCurrent([input.capability]);
    const claim = this.#routes.registerClaim({
      requestId: input.requestId ?? randomUUID(),
      controllerDeviceId: authority.controllerDeviceId,
      targetDeviceId: authority.identity.targetDeviceId,
      routeGeneration: authority.identity.routeGeneration,
      capability: input.capability,
      effectKind: input.effectKind,
      action: input.action,
      payload: injectControllerIdentity(input.payload, authority.controllerDeviceId)
    });
    let authorityLost = false;
    let subscription!: { dispose(): void };
    subscription = this.#routes.subscribe(authority.identity, (event) => {
      if (event.kind !== "route_closed" && event.requestId !== claim.requestId) return;
      try {
        authority.assertCurrent([input.capability]);
      } catch {
        if (event.kind === "route_closed") {
          listener(event);
          return;
        }
        if (authorityLost) return;
        authorityLost = true;
        subscription.dispose();
        try { this.#routes.suppressStreamClaim(claim); } catch (error) {
          if (!(error instanceof DevicePeerRegistryError)) throw error;
        }
        listener(routeClosedFromAuthorityLoss(authority));
        return;
      }
      listener(event);
    });
    let keepClaim = false;
    try {
      const response = await this.#routes.dispatch(claim, input.signal);
      try {
        authority.assertCurrent([input.capability]);
      } catch (error) {
        if (response.outcome !== "outcome_unknown" && input.effectKind === "side_effect"
          && response.outcome !== "aborted") {
          return this.#streamLease(
            claim,
            subscription,
            responseFromAuthorityLoss(authority, claim.requestId),
            false
          );
        }
        if (response.outcome !== "outcome_unknown") throw error;
      }
      keepClaim = response.outcome === "completed";
      return this.#streamLease(claim, subscription, response, keepClaim);
    } catch (error) {
      subscription.dispose();
      this.#suppressStreamClaim(claim);
      throw error;
    }
  }

  subscribe(
    authority: DevicePeerAuthority,
    listener: (event: DevicePeerMultiplexEvent) => void
  ): { dispose(): void } {
    authority.assertCurrent();
    return this.#routes.subscribe(authority.identity, listener);
  }

  shutdown(): void {
    this.#routes.shutdown();
    this.#providerShutdown.clear();
    this.#localDesktopRoutes.clear();
    this.#pendingLocalDesktopRoutes.clear();
  }

  #streamLease(
    claim: RegisteredDevicePeerClaim,
    subscription: { dispose(): void },
    response: DevicePeerResponseFrame,
    keepClaim: boolean
  ): DevicePeerStreamLease {
    if (!keepClaim) {
      subscription.dispose();
      this.#suppressStreamClaim(claim);
      return Object.freeze({ requestId: claim.requestId, response, close: () => undefined });
    }
    let closed = false;
    return Object.freeze({
      requestId: claim.requestId,
      response,
      close: (): void => {
        if (closed) return;
        closed = true;
        subscription.dispose();
        this.#suppressStreamClaim(claim);
      }
    });
  }

  #suppressStreamClaim(claim: RegisteredDevicePeerClaim): void {
    try { this.#routes.suppressStreamClaim(claim); } catch (error) {
      if (!(error instanceof DevicePeerRegistryError)) throw error;
    }
  }

  #currentConnection(expected: ConnectionRecord): ConnectionRecord {
    const current = this.#store.getConnection(expected.id);
    if (current.state !== "active" || current.deviceId !== expected.deviceId
      || current.authKeyDigest !== expected.authKeyDigest || current.revision !== expected.revision) {
      throw accessRevoked();
    }
    return current;
  }
}

function injectControllerIdentity(payload: unknown, controllerDeviceId: string): unknown {
  if (!isMessage(payload, DevicePeerCommandSchema)) return payload;
  const command = payload as DevicePeerCommand;
  if (command.controllerDeviceId !== "") {
    throw new DevicePeerAuthorityError(
      "invalid_identity",
      "A Device peer command cannot provide its controller Device identity."
    );
  }
  const injected = clone(DevicePeerCommandSchema, command);
  injected.controllerDeviceId = controllerDeviceId;
  return injected;
}

function selectionIdentity(
  target: DeviceRecord,
  relation: DeviceControlRelationRecord,
  routeGeneration: number
): DevicePeerSelectionIdentity {
  return {
    targetDeviceId: target.id,
    targetDeviceRevision: target.revision,
    relationId: relationId(relation),
    relationRevision: relation.revision,
    routeGeneration
  };
}

function validateSelectionIdentity(identity: DevicePeerSelectionIdentity): void {
  if (identity.targetDeviceId.trim() === "" || identity.targetDeviceId !== identity.targetDeviceId.trim()
    || identity.relationId.trim() === "" || identity.relationId !== identity.relationId.trim()
    || identity.targetDeviceRevision < 1n || identity.relationRevision < 0n
    || !Number.isSafeInteger(identity.routeGeneration) || identity.routeGeneration < 1) {
    throw new DevicePeerAuthorityError("invalid_identity", "The Device peer authority identity is invalid.");
  }
}

function requireAgentDevice(device: DeviceRecord): void {
  if (device.state !== "active" || (device.kind !== "desktop" && device.kind !== "service")) {
    throw new DevicePeerAuthorityError(
      "access_revoked",
      "A Device peer route requires one active Desktop or service Device."
    );
  }
}

export type DeviceInboundReplyBlockReason = "remote_control" | "controller_revoked";

/** Checks whether the peer device is currently blocked from initiating inbound replies to the controller device. */
export function deviceInboundReplyBlockReason(
  store: OperationalStore,
  controllerDeviceId: string,
  peerDeviceId: string
): DeviceInboundReplyBlockReason | undefined {
  if (controllerDeviceId === peerDeviceId) return undefined;
  try {
    const controller = store.getDevice(controllerDeviceId);
    if (controller.state !== "active") return undefined;
    if (!controller.remoteControlEnabled) return "remote_control";
    const reverse = store.getDeviceControlRelation(peerDeviceId, controllerDeviceId);
    if (!reverse.inboundAllowed) return "controller_revoked";
    return undefined;
  } catch {
    return undefined;
  }
}

export function toProtoReplyAccessBlockReason(reason: DeviceInboundReplyBlockReason | undefined): ReplyAccessBlockReason {
  if (reason === "remote_control") return ReplyAccessBlockReason.REMOTE_CONTROL;
  if (reason === "controller_revoked") return ReplyAccessBlockReason.CONTROLLER_REVOKED;
  return ReplyAccessBlockReason.UNSPECIFIED;
}

export function hasEffectiveDeviceControlRelation(
  store: OperationalStore,
  controllerDeviceId: string,
  targetDeviceId: string
): boolean {
  try {
    const controller = store.getDevice(controllerDeviceId);
    const target = store.getDevice(targetDeviceId);
    const relation = store.getDeviceControlRelation(controller.id, target.id);
    return relationIsEffective(controller, target, relation);
  } catch {
    return false;
  }
}

export function originalDeviceControlRelation(store: OperationalStore, controllerDeviceId: string, targetDeviceId: string,
  expected?: { readonly relationId: string; readonly relationRevision: string }) {
  const controller = store.getDevice(controllerDeviceId), target = store.getDevice(targetDeviceId);
  const relation = store.getDeviceControlRelation(controller.id, target.id);
  if (!relationIsEffective(controller, target, relation)) throw accessRevoked();
  if (expected && (relationId(relation) !== expected.relationId || relation.revision.toString() !== expected.relationRevision)) throw staleAuthority();
  return { controller, target, relation };
}

function relationIsEffective(
  controller: DeviceRecord,
  target: DeviceRecord,
  relation: DeviceControlRelationRecord
): boolean {
  return controller.state === "active" && target.state === "active"
    && target.id !== controller.id && (target.kind === "desktop" || target.kind === "service")
    && target.remoteControlEnabled && relation.controllerDeviceId === controller.id
    && relation.targetDeviceId === target.id && relation.outboundEnabled && relation.inboundAllowed;
}

function relationId(relation: DeviceControlRelationRecord): string {
  return `${relation.controllerDeviceId}:${relation.targetDeviceId}`;
}

function hasCapabilities(
  actual: readonly DevicePeerCapability[],
  required: readonly DevicePeerCapability[]
): boolean {
  return required.every((capability) => actual.includes(capability));
}

function responseFromAuthorityLoss(
  authority: DevicePeerAuthority,
  requestId: string
): DevicePeerResponseFrame {
  return Object.freeze({
    protocolVersion: 1,
    kind: "response",
    requestId,
    targetDeviceId: authority.identity.targetDeviceId,
    routeGeneration: authority.identity.routeGeneration,
    outcome: "outcome_unknown",
    errorCode: "authority_changed"
  });
}

function routeClosedFromAuthorityLoss(authority: DevicePeerAuthority): DevicePeerMultiplexEvent {
  return Object.freeze({
    protocolVersion: 1,
    kind: "route_closed",
    targetDeviceId: authority.identity.targetDeviceId,
    routeGeneration: authority.identity.routeGeneration,
    reason: "authority_changed"
  });
}

function accessRevoked(): DevicePeerAuthorityError {
  return new DevicePeerAuthorityError("access_revoked", "Device peer access is no longer authorized.");
}

function staleAuthority(): DevicePeerAuthorityError {
  return new DevicePeerAuthorityError("stale_authority", "Device peer authority changed. Refresh the selected Device.");
}

function routeUnavailable(): DevicePeerAuthorityError {
  return new DevicePeerAuthorityError("route_unavailable", "The selected Device peer route is unavailable.");
}

function capabilityUnavailable(): DevicePeerAuthorityError {
  return new DevicePeerAuthorityError("capability_unavailable", "The selected Device peer capability is unavailable.");
}
