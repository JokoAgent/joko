import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { deviceSshAddressAllowed, PrepareDeviceSshIdentityRequestSchema, PrepareDeviceSshIdentityResponseSchema,
  type DeviceSshGrant, type DeviceSshHostKey } from "@joko/contracts";
import type { ConnectionProfile, OperationApi, RemoteHostView, TargetView } from "./model.js";
import { randomUuid, sha256HexSync } from "./web-crypto.js";

export interface PairedSshApi {
  readonly sources: readonly ConnectionProfile[];
  readonly localDeviceId: string;
  open(sourceId: string, signal: AbortSignal): PairedSshSession;
}

export interface PairedSshSession {
  readonly source: ConnectionProfile;
  assertCurrent(): void;
  tunnel?: (grant: DeviceSshGrant, pin: DeviceSshHostKey) => Promise<string | undefined>;
  request(target: string, change?: { authority: string; publicKey?: string }): Promise<DeviceSshGrant>;
}

type Hosts = Pick<OperationApi, "listRemoteHosts" | "createRemoteHost" | "updateRemoteHost" |
  "setRemoteHostAutoConnect" | "connectRemoteHost" | "disconnectRemoteHost">;

export class PairedSshError extends Error {
  constructor(readonly reason: "changed" | "conflict" | "pending" | "unavailable" | "repair" | "connection",
    readonly fingerprint?: string) {
    super("paired SSH " + reason);
  }
}

const fingerprint = /^SHA256:[A-Za-z0-9+/]{43}$/u;

function witness(parts: string[]) {
  return sha256HexSync(new TextEncoder().encode(JSON.stringify(parts)));
}

export function pairedHostId(source: ConnectionProfile, targetDeviceId: string): string {
  return "device-" + witness([source.serverId, source.deviceId, targetDeviceId]).slice(0, 24);
}

export function pairedTunnelHost(session: PairedSshSession, grant: DeviceSshGrant): string | undefined {
  return (session.tunnel || session.source.transportKind && session.source.transportKind !== "https")
    && session.source.endpointPublicKey ? pairedHostId(session.source, grant.targetDeviceId) + ".invalid" : undefined;
}

function checkPin(actual: RemoteHostView, pin: DeviceSshHostKey) {
  return actual.trust?.algorithm === pin.algorithm && actual.trust.sha256Fingerprint === pin.fingerprint;
}

function checkGrant(session: PairedSshSession, original: DeviceSshGrant, receipt: DeviceSshGrant) {
  session.assertCurrent();
  if (!receipt.authority || receipt.controllerDeviceId !== session.source.deviceId ||
    original.targetDeviceId !== receipt.targetDeviceId || receipt.controllerDeviceId !== original.controllerDeviceId) {
    throw new PairedSshError("changed");
  }
}

function checkEndpoint(session: PairedSshSession, grant: DeviceSshGrant, address: string, pin: DeviceSshHostKey) {
  const endpoint = grant.endpoint;
  if (!endpoint?.reachable || (!endpoint.addresses.includes(address) && address !== pairedTunnelHost(session, grant)) || endpoint.port < 1 || endpoint.port > 65535
    || !/^\w[\w.-]{0,63}$/u.test(endpoint.user) || !deviceSshAddressAllowed(address)
    || !fingerprint.test(pin.fingerprint) || !/^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa)$/u.test(pin.algorithm)
    || !endpoint.hostKeys.some(key => key.algorithm === pin.algorithm && key.fingerprint === pin.fingerprint)) {
    throw new PairedSshError("unavailable");
  }
  return endpoint;
}

export interface PairedSshReview {
  readonly session: PairedSshSession;
  readonly grant: DeviceSshGrant;
  readonly target: Pick<TargetView, "id" | "revision">;
  readonly hosts: Hosts;
  readonly reviewedHost?: RemoteHostView | null;
  readonly signal: AbortSignal;
}

// No remote write occurs until the pinned local host has been admitted by
// the original project. A retry can recover a partial enrollment by its ID.
export async function connectPairedSsh(review: PairedSshReview, selection: {
  localDeviceId: string; address: string; pin: DeviceSshHostKey;
  prepare: (bytes: Uint8Array) => Promise<Uint8Array>; replaceFingerprint?: string;
}): Promise<RemoteHostView> {
  const { session, grant, target, hosts, signal } = review;
  const { localDeviceId, address, pin } = selection;
  const { serverId, deviceId } = session.source;
  const original = checkEndpoint(session, grant, address, pin);
  const check = () => { signal.throwIfAborted(); session.assertCurrent(); };
  const reread = async (previous: DeviceSshGrant) => {
    check();
    const current = await session.request(grant.targetDeviceId);
    checkGrant(session, grant, current);
    const endpoint = checkEndpoint(session, current, address, pin);
    if (current.authority !== previous.authority || current.fingerprint !== previous.fingerprint ||
      endpoint.user !== original.user || endpoint.port !== original.port) throw new PairedSshError("changed");
    return current;
  };
  const id = pairedHostId(session.source, grant.targetDeviceId);
  const keyPrefix = "joko-device-" + witness([localDeviceId, serverId, deviceId, grant.targetDeviceId]).slice(0, 24);
  await reread(grant);
  const catalog = await hosts.listRemoteHosts(target.id, signal);
  check();
  let host = catalog.find(item => item.id === id);
  if (review.reviewedHost !== undefined && (review.reviewedHost?.id !== host?.id || review.reviewedHost?.revision !== host?.revision)) {
    throw new PairedSshError("changed");
  }
  const samePeer = (entry: RemoteHostView) => entry.targetId === target.id && entry.id === id
    && entry.source === "manual" && entry.user === original.user && entry.authentication === "nodeKey" && !entry.agentProxy && checkPin(entry, pin);
  const compatible = (entry: RemoteHostView) => samePeer(entry) && entry.hostname === address && entry.port === original.port;
  if (host && !samePeer(host) || catalog.some(item => item.hostname === address && item.port === original.port && item.trust && !checkPin(item, pin))) {
    throw new PairedSshError("conflict");
  }

  const bytes = toBinary(PrepareDeviceSshIdentityRequestSchema, create(PrepareDeviceSshIdentityRequestSchema, {
    localDeviceId, peerServerId: serverId, controllerDeviceId: deviceId, targetDeviceId: grant.targetDeviceId,
    replaceFingerprint: selection.replaceFingerprint ?? "", projectId: target.id
  }));
  const key = fromBinary(PrepareDeviceSshIdentityResponseSchema, await selection.prepare(bytes));
  check();
  if (key.needsRepair) throw new PairedSshError("repair", key.fingerprint);
  if (!key.keyId.startsWith(keyPrefix) || !fingerprint.test(key.fingerprint)
    || !/^ssh-ed25519 [A-Za-z0-9+/]{68}$/u.test(key.publicKey)) throw new PairedSshError("changed");
  const matchesIdentity = (row: RemoteHostView) => row.nodeKey?.id === key.keyId && row.nodeKey.expectedFingerprint === key.fingerprint;
  if (host && !compatible(host)) {
    if (!key.boundFingerprint || !host.nodeKey?.id.startsWith(keyPrefix)
      || host.nodeKey.expectedFingerprint !== key.boundFingerprint) throw new PairedSshError("conflict");
    const previous = host;
    const refreshed = (await hosts.listRemoteHosts(target.id, signal)).find(row => row.id === id);
    check();
    if (!refreshed || !samePeer(refreshed) || refreshed.hostname !== previous.hostname || refreshed.port !== previous.port
      || refreshed.nodeKey?.id !== previous.nodeKey?.id || refreshed.nodeKey?.expectedFingerprint !== key.boundFingerprint
      || !["failed", "disconnected"].includes(refreshed.status.state)) throw new PairedSshError("conflict");
    await reread(grant);
    const moved = fromBinary(PrepareDeviceSshIdentityResponseSchema, await selection.prepare(
      toBinary(PrepareDeviceSshIdentityRequestSchema, create(PrepareDeviceSshIdentityRequestSchema, {
        localDeviceId, peerServerId: serverId, controllerDeviceId: deviceId, targetDeviceId: grant.targetDeviceId,
        operation: { case: "relocate", value: { projectId: target.id, expectedProjectRevision: target.revision,
          expectedHostRevision: refreshed.revision, user: original.user, hostname: address, port: original.port,
          hostKey: pin, fingerprint: key.boundFingerprint } }
      }))
    ));
    check();
    if (moved.active || moved.boundFingerprint !== key.boundFingerprint) throw new PairedSshError("changed");
    host = (await hosts.listRemoteHosts(target.id, signal)).find(row => row.id === id);
    check();
    if (!host || !compatible(host) || host.nodeKey?.id !== refreshed.nodeKey?.id
      || host.nodeKey?.expectedFingerprint !== key.boundFingerprint) throw new PairedSshError("changed");
  }
  const draft = { id, hostname: address, user: original.user, port: original.port, authentication: "nodeKey" as const,
    nodeKey: { id: key.keyId, expectedFingerprint: key.fingerprint } };
  if (!host) {
    host = await hosts.createRemoteHost(target.id, { ...draft, displayName: grant.targetName.trim().slice(0, 128),
      reviewedTrust: { algorithm: pin.algorithm, sha256Fingerprint: pin.fingerprint, expectedTargetRevision: target.revision,
        requestId: randomUuid() } });
  } else if (!matchesIdentity(host)) {
    // A replacement may have disconnected this host and changed its
    // revision. Never derive ownership from a name or the peer's key alone.
    const refreshed = (await hosts.listRemoteHosts(target.id, signal)).find(row => row.id === id);
    check();
    if (!refreshed || !compatible(refreshed) || !key.boundFingerprint
      || !refreshed.nodeKey?.id.startsWith(keyPrefix) || refreshed.nodeKey.expectedFingerprint !== key.boundFingerprint
      || !["failed", "disconnected"].includes(refreshed.status.state)) throw new PairedSshError("conflict");
    host = refreshed;
    host = await hosts.updateRemoteHost(target.id, id, host.revision, { ...draft, displayName: host.displayName });
  }
  check();
  if (!compatible(host) || !matchesIdentity(host)) throw new PairedSshError("changed");

  let current = await reread(grant);
  if (current.fingerprint !== key.fingerprint || current.pendingReconciliation) {
    const saved = await session.request(grant.targetDeviceId, { authority: current.authority, publicKey: key.publicKey });
    checkGrant(session, grant, saved);
    if (saved.fingerprint !== key.fingerprint) throw new PairedSshError("changed");
    if (saved.pendingReconciliation) throw new PairedSshError("pending");
    current = await reread(saved);
  }
  if (current.pendingReconciliation) throw new PairedSshError("pending");
  check();
  const ticket = await session.tunnel?.(current, pin);
  check();
  if (!ticket && session.tunnel && address === pairedTunnelHost(session, grant)) throw new PairedSshError("unavailable");
  const tunnel = ticket && session.source.endpointPublicKey
    ? { ticket, origin: session.source.origin, endpointPublicKey: session.source.endpointPublicKey } : undefined;
  const peer = session.source.endpointPublicKey ? { profileId: session.source.id, origin: session.source.origin,
    endpointPublicKey: session.source.endpointPublicKey, transportKind: session.source.transportKind ?? "https" } : undefined;
  const authorized = fromBinary(PrepareDeviceSshIdentityResponseSchema, await selection.prepare(
    toBinary(PrepareDeviceSshIdentityRequestSchema, create(PrepareDeviceSshIdentityRequestSchema, {
      localDeviceId, peerServerId: serverId, controllerDeviceId: deviceId, targetDeviceId: grant.targetDeviceId,
      operation: { case: "activate", value: { projectId: target.id, expectedHostRevision: host.revision, user: host.user,
        hostname: host.hostname, port: host.port, hostKey: pin, fingerprint: key.fingerprint, tunnel, peer, targetName: current.targetName } }
    }))
  ));
  check();
  if (!authorized.active || authorized.keyId !== key.keyId || authorized.fingerprint !== key.fingerprint) throw new PairedSshError("changed");
  if (!host.autoConnect) host = await hosts.setRemoteHostAutoConnect(target.id, id, host.revision, host.autoConnectRevision, true);
  check();
  if (!compatible(host) || !matchesIdentity(host) || !host.autoConnect) throw new PairedSshError("changed");
  if (host.status.state !== "ready") host = await hosts.connectRemoteHost(target.id, id, host.revision);
  check();
  if (host.status.state !== "ready" || !compatible(host) || !matchesIdentity(host)) throw new PairedSshError("connection");
  return host;
}

export async function withdrawPairedSsh({ session, grant, signal }: PairedSshReview,
  localDeviceId: string, prepare: (bytes: Uint8Array) => Promise<Uint8Array>): Promise<void> {
  signal.throwIfAborted();
  session.assertCurrent();
  if (!fingerprint.test(grant.fingerprint)) throw new PairedSshError("changed");
  // Stop local signing and active project routes first. A failed remote
  // withdrawal remains retryable with the original grant.
  const receipt = fromBinary(PrepareDeviceSshIdentityResponseSchema, await prepare(
    toBinary(PrepareDeviceSshIdentityRequestSchema, create(PrepareDeviceSshIdentityRequestSchema, {
      localDeviceId, peerServerId: session.source.serverId, controllerDeviceId: session.source.deviceId,
      targetDeviceId: grant.targetDeviceId, operation: { case: "withdrawFingerprint", value: grant.fingerprint }
    }))
  ));
  signal.throwIfAborted();
  session.assertCurrent();
  if (receipt.active || receipt.fingerprint !== grant.fingerprint) throw new PairedSshError("changed");
  const saved = await session.request(grant.targetDeviceId, { authority: grant.authority });
  checkGrant(session, grant, saved);
  if (saved.fingerprint) throw new PairedSshError("changed");
  if (saved.pendingReconciliation) throw new PairedSshError("pending");
}
