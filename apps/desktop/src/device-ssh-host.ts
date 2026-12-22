import { setTimeout as delay } from "node:timers/promises";
import { createClient, type Transport } from "@connectrpc/connect";
import { createConnectTransport, endpointOrigin } from "@joko/connection-transport/node";
import { ConnectionService, DeviceSshService, type WatchDeviceSshDialsResponse } from "@joko/contracts";
import type { DesktopManagedOrchestratorConnection } from "./channels.js";
import { desktopEndpointTrust } from "./connection-transport.js";
import { withManagedDesktopHostAuthority } from "./managed-desktop-host-authority.js";

const unavailable = () => new Error("The paired SSH computer is unavailable.");
const valid = (value: string) => /^[A-Za-z0-9_-]{43}$/u.test(value);
type ReadSecret = (profileId: string) => Promise<string | undefined>;
const lifetime = 24 * 60 * 60_000;

// No renderer, Orchestrator or project receives a protected locator or a
// reusable bearer. Recheck the approved endpoint before reading a credential.
export async function relayDesktopSsh(dial: WatchDeviceSshDialsResponse, local: Transport, parent: AbortSignal,
  readSecret: ReadSecret, connect = createConnectTransport): Promise<void> {
  const { peer, hostKey, dialId, controllerDeviceId, targetDeviceId, fingerprint, peerServerId } = dial;
  const controller = createClient(DeviceSshService, local);
  const stop = new AbortController();
  const signal = AbortSignal.any([parent, stop.signal]);
  const startup = setTimeout(() => stop.abort(), 22_000);
  startup.unref();
  let accepted = false;
  try {
    signal.throwIfAborted();
    if (!peer || !hostKey || !valid(dialId) || !peerServerId || !controllerDeviceId || !targetDeviceId ||
      !peer.endpointPublicKey || endpointOrigin(peer.origin) !== peer.origin || !/^[a-zA-Z0-9_-]{1,128}$/u.test(peer.profileId)) throw unavailable();
    const kind = peer.transportKind;
    if (kind !== "https" && kind !== "iroh" && kind !== "tailcat" && kind !== "webrtc" && kind !== "http-connect") throw unavailable();
    const trust = await desktopEndpointTrust({ profileId: peer.profileId, origin: peer.origin, endpointPublicKey: peer.endpointPublicKey,
      serverId: peerServerId, transportKind: kind }, readSecret);
    signal.throwIfAborted();
    const transport = connect({ ...trust, baseUrl: peer.origin, httpVersion: "1.1", useBinaryFormat: true,
      readMaxBytes: 128 * 1024, writeMaxBytes: 128 * 1024 });
    const identity = await createClient(ConnectionService, transport).getServerInfo({}, { signal, timeoutMs: 7000 });
    signal.throwIfAborted();
    if (identity.server?.serverId !== peerServerId) throw unavailable();
    const key = await readSecret(peer.profileId);
    signal.throwIfAborted();
    if (!key || !valid(key)) throw unavailable();
    const remote = createClient(DeviceSshService, transport);
    const auth = { signal, headers: { authorization: "Bearer " + key }, timeoutMs: 7000 };
    const { grant } = await remote.readDeviceSshGrant({ targetDeviceId }, auth);
    const endpoint = grant?.endpoint;
    if (!grant?.authority || grant.controllerDeviceId !== controllerDeviceId || grant.targetDeviceId !== targetDeviceId ||
      grant.pendingReconciliation || grant.fingerprint !== fingerprint || !endpoint?.reachable || endpoint.user !== dial.user ||
      endpoint.port !== dial.port || !endpoint.hostKeys.some(pin => pin.algorithm === hostKey.algorithm &&
        pin.fingerprint === hostKey.fingerprint)) throw unavailable();
    const { ticket } = await remote.issueDeviceSshTunnel({ targetDeviceId, fingerprint, expectedAuthority: grant.authority,
      expectedPort: endpoint.port, hostKey }, auth);
    if (!valid(ticket)) throw unavailable();
    const upstream = remote.openDeviceSshTunnel({ ticket }, { signal, timeoutMs: lifetime })[Symbol.asyncIterator]();
    const opened = await upstream.next();
    if (opened.done || opened.value.event.case !== "streamToken" || !valid(opened.value.event.value)) throw unavailable();
    const streamToken = opened.value.event.value;
    const downstream = controller.acceptDeviceSshDial({ dialId, targetName: grant.targetName }, { signal, timeoutMs: lifetime })[Symbol.asyncIterator]();
    const first = await downstream.next();
    if (first.done || !first.value.ready || first.value.data.length) throw unavailable();
    accepted = true;
    clearTimeout(startup);
    // Each direction advances at most one frame ahead of its receiver.
    const toTarget = async () => {
      let sequence = 0n;
      while (!signal.aborted) {
        const input = await downstream.next();
        if (input.done) return;
        const { ready, data } = input.value;
        if (ready || !data.length || data.length > 65536) throw unavailable();
        const reply = await remote.writeDeviceSshTunnel({ streamToken, data, sequence: ++sequence }, { signal, timeoutMs: 15_000 });
        if (reply.sequence !== sequence) throw unavailable();
      }
    };
    const toController = async () => {
      let sequence = 0n;
      while (!signal.aborted) {
        const input = await upstream.next();
        if (input.done) return;
        const { event } = input.value;
        if (event.case !== "data" || !event.value.length || event.value.length > 65536) throw unavailable();
        const reply = await controller.writeDeviceSshDial({ dialId, data: event.value, sequence: ++sequence }, { signal, timeoutMs: 15_000 });
        if (reply.sequence !== sequence) throw unavailable();
      }
    };
    await Promise.race([toController(), toTarget()]);
  } finally {
    clearTimeout(startup);
    stop.abort();
    if (!accepted && !parent.aborted) {
      const refusal = controller.acceptDeviceSshDial({ dialId, refused: true }, { signal: parent, timeoutMs: 2000 });
      await refusal[Symbol.asyncIterator]().next().catch(() => undefined);
    }
  }
}

export class DesktopDeviceSshHost {
  #connection?: DesktopManagedOrchestratorConnection;
  #lifetime = new AbortController();
  readonly #active = new Map<string, { profileId: string; abort: AbortController }>();
  constructor(private readonly options: {
    readAuthKey: ReadSecret;
    readHostKey: ReadSecret;
    isAuthorityCurrent: (connection: DesktopManagedOrchestratorConnection) => boolean;
  }) {}

  close() { this.setConnection(undefined); }
  retire(profileId: string) {
    for (const stream of this.#active.values()) if (stream.profileId === profileId) stream.abort.abort();
  }

  setConnection(connection: DesktopManagedOrchestratorConnection | undefined) {
    if (this.#connection === connection) return;
    this.#lifetime.abort();
    this.#connection = connection;
    if (!connection) return;
    this.#lifetime = new AbortController();
    void this.#listen(connection, this.#lifetime.signal);
  }

  async #listen(connection: DesktopManagedOrchestratorConnection, signal: AbortSignal) {
    const { readAuthKey, readHostKey, isAuthorityCurrent } = this.options;
    let retry = 500;
    while (!signal.aborted && isAuthorityCurrent(connection)) {
      try {
        const hostKey = await readHostKey(connection.profileId);
        if (!hostKey) throw unavailable();
        await withManagedDesktopHostAuthority({ connection, signal, readAuthKey, readDesktopHostAuthKey: () => hostKey,
          isAuthorityCurrent }, async transport => {
          const client = createClient(DeviceSshService, transport);
          for await (const dial of client.watchDeviceSshDials({}, { signal, timeoutMs: lifetime })) {
            if (signal.aborted || !isAuthorityCurrent(connection)) return;
            retry = 500;
            if (!dial.peer || dial.peer.profileId === connection.profileId || dial.peerServerId === connection.serverId
              || this.#active.has(dial.dialId)) continue;
            const abort = new AbortController();
            this.#active.set(dial.dialId, { profileId: dial.peer.profileId, abort });
            void relayDesktopSsh(dial, transport, AbortSignal.any([signal, abort.signal]), readAuthKey)
              .catch(() => undefined).finally(() => this.#active.delete(dial.dialId));
          }
        });
      } catch { /* Retry only the local inbox. Never replay a remote login. */ }
      if (signal.aborted) return;
      await delay(retry, undefined, { signal, ref: false }).catch(() => undefined);
      retry = Math.min(30_000, retry * 2);
    }
  }
}
