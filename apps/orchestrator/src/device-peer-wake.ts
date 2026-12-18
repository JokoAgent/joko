import { create } from "@bufbuild/protobuf";
import { isDeepStrictEqual } from "node:util";
import { Code, ConnectError } from "@connectrpc/connect";
import { DevicePeerCapabilityKind, DevicePeerCommandSchema, DevicePeerEffectKind, DevicePeerWakeStatus as Status,
  type DevicePeerWakeTarget, type WakeDevicePeerResponse } from "@joko/contracts";
import { normalizeWakeNetworkInterfaces, readWakeNetworkInterfaces, selectWakeNetworkRoutes, sendWakeNetworkPacket,
  type WakeNetworkInterface, type WakeNetworkRoute } from "@joko/device-peer";
import { OperationConflictError, OperationInProgressError, OperationPreviouslyFailedError,
  type ConnectionRecord, type OperationalStore } from "@joko/store";
import type { CredentialVault, EncryptedCredential } from "./credential-vault.js";
import { hasEffectiveDeviceControlRelation, originalDeviceControlRelation, type DevicePeerOwner, type DevicePeerSelectionIdentity } from "./device-peer-owner.js";

const WAKE_PROFILE_SCOPE = "device-peer-wake-profile";
const WAKE_TIME_SCOPE = "device-peer-wake-time";
const WAKE_COOLDOWN_MS = 30_000;
type TargetView = Pick<DevicePeerWakeTarget, "deviceId" | "displayName" | "platform" | "status">;
type Receipt = Pick<WakeDevicePeerResponse, "targetDeviceId" | "status" | "packetsSent" | "retryAfterMs">;
interface WakeProfile {
  readonly deviceRevision: string;
  readonly connectionId: string;
  readonly interfaces: WakeNetworkInterface[];
}
interface PairedRelay {
  readonly route: DevicePeerSelectionIdentity;
  readonly targets: WakeNetworkInterface[];
}

export class DevicePeerWake {
  readonly #interfaces: () => readonly WakeNetworkInterface[];
  readonly #send: typeof sendWakeNetworkPacket;
  readonly #now: () => number;
  readonly #pendingRelays = new Map<AbortController, () => void>();

  constructor(private readonly options: {
    readonly store: OperationalStore;
    readonly owner: Pick<DevicePeerOwner, "listForCapabilities" | "capture" | "dispatch">;
    readonly vault: Pick<CredentialVault, "seal" | "open">;
    readonly interfaces?: () => readonly WakeNetworkInterface[];
    readonly send?: typeof sendWakeNetworkPacket;
    readonly now?: () => number;
    readonly onDeviceRevoked?: (deviceId: string, listener: () => void) => () => void;
  }) {
    this.#interfaces = options.interfaces ?? readWakeNetworkInterfaces;
    this.#send = options.send ?? sendWakeNetworkPacket;
    this.#now = options.now ?? Date.now;
  }

  reconcileAuthorities(): void {
    for (const [abort, assertCurrent] of this.#pendingRelays) {
      try { assertCurrent(); } catch { abort.abort(); }
    }
  }

  /** Receives only a native agent's own network profile on its active, authenticated route. */
  report(connection: ConnectionRecord, interfaces: readonly WakeNetworkInterface[]): void {
    const { store, vault } = this.options;
    const current = store.authorizeConnection(connection.id, connection.authKeyDigest);
    const device = store.getDevice(current.deviceId);
    if (device.kind !== "desktop" && device.kind !== "service") return;
    const next = { deviceRevision: device.revision.toString(), connectionId: current.id,
      interfaces: normalizeWakeNetworkInterfaces(interfaces) } satisfies WakeProfile;
    if (!isDeepStrictEqual(this.#profile(current.deviceId), next)) {
      store.setSetting("service", WAKE_PROFILE_SCOPE, current.deviceId,
        vault.seal(JSON.stringify(next), this.#profileReference(current.deviceId)));
    }
  }

  list(connection: ConnectionRecord): TargetView[] {
    const { store, owner } = this.options;
    store.authorizeConnection(connection.id, connection.authKeyDigest);
    const online = new Set(owner.listForCapabilities(connection, []).map(peer => peer.targetDeviceId));
    const relayCandidates = owner.listForCapabilities(connection, ["process"]);
    const local = this.#interfaces();
    return store.listDevices().filter(device => hasEffectiveDeviceControlRelation(store, connection.deviceId, device.id)).map(device => {
      const routes = this.#routes(device.id, local);
      const relay = routes?.length === 0 ? this.#pairedRelay(device.id, relayCandidates) : undefined;
      return { deviceId: device.id, displayName: device.name, platform: device.platform,
        status: online.has(device.id) ? Status.ONLINE : relay ? Status.READY : statusForRoutes(routes) };
    }).sort((left, right) => left.displayName.localeCompare(right.displayName) || left.deviceId.localeCompare(right.deviceId));
  }

  read(connection: ConnectionRecord, targetDeviceId: string, requestId: string): Receipt | undefined {
    const { store } = this.options;
    const current = store.authorizeConnection(connection.id, connection.authKeyDigest);
    originalDeviceControlRelation(store, current.deviceId, targetDeviceId);
    const operation = store.findOperation<Receipt>(`wake-device-peer:${requestId}`);
    if (!operation) return undefined;
    if (operation.connectionId !== current.id || operation.kind !== "wake_device_peer"
      || !isDeepStrictEqual(operation.body, { targetDeviceId })) {
      throw new ConnectError("The wake request does not belong to this connection and target.", Code.PermissionDenied);
    }
    if (operation.status !== "completed") {
      return { targetDeviceId, status: Status.OUTCOME_UNKNOWN, packetsSent: 0, retryAfterMs: 0 };
    }
    if (operation.response?.targetDeviceId !== targetDeviceId) {
      throw new ConnectError("Invalid wake receipt.", Code.DataLoss);
    }
    return operation.response;
  }

  async wake(connection: ConnectionRecord, targetDeviceId: string, requestId: string, signal: AbortSignal,
    assertCaller?: () => void): Promise<Receipt> {
    const { store, owner } = this.options;
    const original = originalDeviceControlRelation(store, connection.deviceId, targetDeviceId);
    const operationId = `wake-device-peer:${requestId}`;
    const reply = (status: Status, packetsSent = 0, retryAfterMs = 0): Receipt => ({ targetDeviceId, status, packetsSent, retryAfterMs });
    const assertAuthorized = () => {
      signal.throwIfAborted();
      assertCaller?.();
      store.authorizeConnection(connection.id, connection.authKeyDigest);
      const current = originalDeviceControlRelation(store, connection.deviceId, targetDeviceId);
      if (current.target.revision !== original.target.revision || current.relation.revision !== original.relation.revision) {
        throw new ConnectError("The target device or its permission has changed.", Code.PermissionDenied);
      }
    };
    const online = () => owner.listForCapabilities(connection, []).some(peer => peer.targetDeviceId === targetDeviceId);
    assertAuthorized();
    let routes: WakeNetworkRoute[] = [];
    let relay: PairedRelay | undefined;
    let result: Receipt = reply(Status.FAILED);
    const claim = (() => {
      try {
        return store.claimAuthorizedDeferredEffectOperation<Receipt>(connection.id, connection.authKeyDigest,
          { id: operationId, kind: "wake_device_peer", body: { targetDeviceId } }, () => {
            assertAuthorized();
            if (online()) { result = reply(Status.ONLINE); return; }
            const available = this.#routes(targetDeviceId, this.#interfaces());
            relay = available?.length === 0 ? this.#pairedRelay(targetDeviceId, owner.listForCapabilities(connection, ["process"])) : undefined;
            const status = relay ? Status.READY : statusForRoutes(available);
            if (status !== Status.READY) { result = reply(status); return; }
            const now = this.#now();
            const last = store.findSetting<number>("service", WAKE_TIME_SCOPE, targetDeviceId)?.value;
            if (last !== undefined && now - last < WAKE_COOLDOWN_MS) {
              result = reply(Status.RATE_LIMITED, 0, Math.min(WAKE_COOLDOWN_MS, WAKE_COOLDOWN_MS - (now - last)));
              return;
            }
            routes = available ?? [];
            store.setSetting("service", WAKE_TIME_SCOPE, targetDeviceId, now);
          });
      } catch (error) {
        if (error instanceof OperationInProgressError || error instanceof OperationPreviouslyFailedError) return undefined;
        if (error instanceof OperationConflictError) throw new ConnectError("The wake request ID belongs to another action.", Code.AlreadyExists);
        throw error;
      }
    })();
    if (claim === undefined) return reply(Status.OUTCOME_UNKNOWN);
    if (!claim.claimed) return claim.value;

    let packetsSent = 0;
    let uncertain = false;
    if (relay) {
      assertAuthorized();
      if (online()) result = reply(Status.ONLINE);
      else if (!isDeepStrictEqual(this.#pairedRelay(targetDeviceId, [relay.route]), relay)) result = reply(Status.NO_SAME_NETWORK_RELAY);
      else {
        const authority = owner.capture(connection, relay.route, ["process"]);
        const payload = create(DevicePeerCommandSchema, { capability: DevicePeerCapabilityKind.PROCESS,
          effect: DevicePeerEffectKind.SIDE_EFFECT, action: { case: "wakePeerNetwork", value: { interfaces: relay.targets } } });
        const abort = new AbortController();
        const stop = this.options.onDeviceRevoked?.(targetDeviceId, () => abort.abort());
        this.#pendingRelays.set(abort, () => { assertAuthorized(); authority.assertCurrent(["process"]); });
        try {
          const response = await owner.dispatch(authority, { capability: "process", action: "wakePeerNetwork",
            effectKind: "side_effect", payload, signal: AbortSignal.any([signal, abort.signal]) });
          if (response.outcome === "completed") {
            const value = response.value as { case?: unknown; value?: { packetsSent?: number } } | undefined;
            const sent = value?.case === "wakePeerNetwork" ? value.value?.packetsSent : undefined;
            if (sent !== undefined && Number.isSafeInteger(sent) && sent > 0 && sent <= 16) packetsSent = sent;
            else uncertain = true;
          } else uncertain = response.outcome === "outcome_unknown";
        } catch { uncertain = true; }
        finally { this.#pendingRelays.delete(abort); stop?.(); }
      }
    }
    for (const route of routes) {
      let sending = false;
      let stale = false;
      try {
        await this.#send(route, () => {
          stale = true;
          assertAuthorized();
          if (online()) { result = reply(Status.ONLINE); throw new Error("The target has reconnected."); }
          if (!this.#routes(targetDeviceId, this.#interfaces())?.some(candidate => isDeepStrictEqual(candidate, route))) {
            result = reply(Status.NO_SAME_NETWORK_RELAY);
            throw new Error("The same-network relay changed.");
          }
          stale = false;
          sending = true;
        }, signal);
        packetsSent++;
      } catch {
        uncertain ||= sending;
        if (stale || signal.aborted) break;
      }
    }
    if (packetsSent > 0) result = reply(Status.SENT, packetsSent);
    else if (uncertain) result = reply(Status.OUTCOME_UNKNOWN);
    assertAuthorized();
    return store.completeAuthorizedDeferredEffectOperation<Receipt>(connection.id, connection.authKeyDigest,
      operationId, claim.operation.bodyHash, () => result).value;
  }

  #routes(deviceId: string, local: readonly WakeNetworkInterface[]): WakeNetworkRoute[] | undefined {
    const interfaces = this.#currentInterfaces(deviceId);
    return interfaces && selectWakeNetworkRoutes(local, interfaces);
  }

  #pairedRelay(deviceId: string, candidates: readonly DevicePeerSelectionIdentity[]): PairedRelay | undefined {
    const targets = this.#currentInterfaces(deviceId);
    if (!targets) return;
    for (const route of candidates) {
      if (route.targetDeviceId === deviceId) continue;
      const local = this.#currentInterfaces(route.targetDeviceId);
      if (local && selectWakeNetworkRoutes(local, targets).length > 0) return { route, targets };
    }
  }

  #currentInterfaces(deviceId: string): WakeNetworkInterface[] | undefined {
    const profile = this.#profile(deviceId);
    if (!profile || profile.interfaces.length === 0) return;
    const { store } = this.options;
    const device = store.getDevice(deviceId);
    const publisher = store.getConnection(profile.connectionId);
    if (profile.deviceRevision !== device.revision.toString() || publisher.deviceId !== device.id || publisher.state !== "active") return;
    return profile.interfaces;
  }

  #profile(deviceId: string): WakeProfile | undefined {
    const { vault, store } = this.options;
    const record = store.findSetting<EncryptedCredential>("service", WAKE_PROFILE_SCOPE, deviceId);
    if (!record) return;
    try { return JSON.parse(vault.open(record.value, this.#profileReference(deviceId))) as WakeProfile; }
    catch { return undefined; }
  }

  #profileReference(deviceId: string): string { return `device-peer-wake:v1:${deviceId}`; }
}

function statusForRoutes(routes: readonly WakeNetworkRoute[] | undefined): Status {
  return routes === undefined ? Status.PROFILE_UNAVAILABLE : routes.length === 0 ? Status.NO_SAME_NETWORK_RELAY : Status.READY;
}
