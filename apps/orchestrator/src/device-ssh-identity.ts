import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Code, ConnectError } from "@connectrpc/connect";
import { endpointOrigin, normalizeEndpointPublicKey } from "@joko/connection-transport/node";
import type { SshDial } from "./device-ssh-dials.js";
import { deviceSshAddressAllowed, type PrepareDeviceSshIdentityRequest } from "@joko/contracts";
import { RemoteSshError, SshKeyError, type SshKeyManager, type AgentAuthConnectorPort,
  type ResolvedAgentAuthConnectorPort } from "@joko/remote-ssh";
import type { OperationalStore, RemoteHostRecord } from "@joko/store";
import type { DeviceSshTunnelRoutes } from "./device-ssh-tunnel-client.js";
import type { RemoteHostRegistry } from "./remote-host-registry.js";
import { deviceSshKey } from "./device-ssh-authorized-keys.js";

const SCOPE = "device-ssh-identity";
const HOSTS = "device-ssh-host";
type Hosts = Pick<RemoteHostRegistry, "get" | "disconnect" | "setAutoConnect" | "relocatePaired">;
interface Binding extends Identity {
  owner: string;
  localDeviceId: string;
  projectId: string;
  hostId: string;
  createdAt: number;
  hostname: string;
  user: string;
  port: number;
  algorithm: string;
  pin: string;
  active: boolean;
  renewal?: Pick<SshDial, "peer" | "peerServerId" | "controllerDeviceId" | "targetDeviceId">;
}

function digest(parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function matches(item: Binding, host: RemoteHostRecord) {
  return item.projectId === host.targetId && item.hostId === host.id && host.createdAt === item.createdAt
    && host.source === "manual" && host.authenticationMode === "node_key" && !host.agentProxy
    && host.hostname === item.hostname && host.user === item.user && host.port === item.port
    && host.trust?.algorithm === item.algorithm && host.trust.fingerprint === item.pin
    && host.nodeKey?.id === item.keyId && host.nodeKey.expectedFingerprint === item.fingerprint;
}

// Display names follow the peer only while the project still uses the
// published value. A stable host ID keeps existing project references intact.
const LABELS = "device-ssh-label";
interface Label { readonly owner: string; readonly createdAt: number; readonly published: string; readonly desired: string }

function rememberName(store: OperationalStore, binding: Binding, key: string, host: RemoteHostRecord, targetName: string) {
  const desired = targetName.trim().slice(0, 128);
  if (!desired || desired === host.id || /[\u0000-\u001f\u007f]/u.test(desired) || !matches(binding, host)) return;
  const previous = store.findSetting<Label>("service", LABELS, key)?.value;
  const known = previous?.owner === binding.owner && previous.createdAt === binding.createdAt ? previous : undefined;
  const published = known?.published ?? desired;
  if (host.displayName !== published || known?.desired === desired) return;
  store.setSetting("service", LABELS, key, { owner: binding.owner, createdAt: binding.createdAt, published, desired });
}

export function refreshPairedSshName(store: OperationalStore, host: RemoteHostRecord): RemoteHostRecord {
  if (!host.nodeKey?.id.startsWith("joko-device-") || !["failed", "disconnected"].includes(host.status.state)) return host;
  if (!deviceSshAddressAllowed(host.hostname)) return host;
  const key = digest([host.targetId, host.id]);
  const label = store.findSetting<Label>("service", LABELS, key)?.value;
  if (!label || label.createdAt !== host.createdAt || label.published !== host.displayName || label.published === label.desired) return host;
  const binding = store.findSetting<Binding>("service", HOSTS, key)?.value;
  if (!binding?.active || binding.owner !== label.owner || !matches(binding, host)) return host;
  return store.transaction(current => {
    const updated = current.updateRemoteHost({ ownerId: host.ownerId, targetId: host.targetId, id: host.id,
      expectedRevision: host.revision, displayName: label.desired });
    current.setSetting("service", LABELS, key, { ...label, published: label.desired });
    return updated;
  });
}

export function pairedSshConnector(
  store: OperationalStore, manager: Pick<SshKeyManager, "connectPaired">, connector: ResolvedAgentAuthConnectorPort,
  host: RemoteHostRecord, ordinary: AgentAuthConnectorPort, routes?: DeviceSshTunnelRoutes
): AgentAuthConnectorPort {
  if (!host.nodeKey?.id.startsWith("joko-device-")) return ordinary;
  const key = digest([host.targetId, host.id]);
  return { connect: async request => {
    if (!deviceSshAddressAllowed(host.hostname) || !deviceSshAddressAllowed(request.hostname)) {
      throw new RemoteSshError("NODE_KEY_CHANGED", "Refresh paired SSH access.", false);
    }
    const saved = store.findSetting<Binding>("service", HOSTS, key);
    if (!saved || saved.value.keyId !== request.nodeKey?.id) return ordinary.connect(request);
    const binding = saved.value;
    const check = () => {
      const current = store.findSetting<Binding>("service", HOSTS, key);
      const identity = store.findSetting<Identity>("service", SCOPE, binding.owner)?.value;
      if (!binding.active || current?.revision !== saved.revision || identity?.keyId !== binding.keyId
        || identity.fingerprint !== binding.fingerprint || store.getDevice(binding.localDeviceId).state !== "active"
        || !matches(binding, host) || !matches(binding, store.getRemoteHost(host.ownerId, host.targetId, host.id))
        || request.nodeKey?.expectedFingerprint !== binding.fingerprint || request.hostname !== binding.hostname
        || request.user !== binding.user || request.port !== binding.port) {
        throw new RemoteSshError("NODE_KEY_CHANGED", "Refresh paired SSH access.", false);
      }
    };
    check();
    const renewal = binding.renewal ? { check,
      remember: (name: string) => rememberName(store, binding, key, store.getRemoteHost(host.ownerId, host.targetId, host.id), name),
      spec: {
      ...binding.renewal, localDeviceId: binding.localDeviceId, fingerprint: binding.fingerprint,
      hostKey: { algorithm: binding.algorithm, fingerprint: binding.pin }, user: binding.user, port: binding.port
    } } : undefined;
    const socket = await routes?.take(key, saved.revision, request.hostname, request.port, request.signal, renewal);
    try {
      check();
      return await manager.connectPaired(request, socket ? { capabilities: connector.capabilities,
        connect: resolved => connector.connect({ ...resolved, socket }) } : connector, check);
    } catch (error) {
      socket?.destroy();
      if (!(error instanceof SshKeyError)) throw error;
      const changed = ["key_changed", "not_found", "invalid_key"].includes(error.code);
      throw new RemoteSshError(changed ? "NODE_KEY_CHANGED" : "NODE_KEY_UNAVAILABLE", "Check the dedicated paired key.", false);
    }
  } };
}

async function withdraw(store: OperationalStore, hosts: Hosts, owner: string, fingerprint: string, check: () => void) {
  const affected = store.listSettings("service", HOSTS).flatMap(row => {
    const binding = row.value as Binding;
    return binding.owner === owner && binding.fingerprint === fingerprint ? [{ binding, key: row.key }] : [];
  });
  // Revoke signing across all affected projects before waiting for a single
  // disconnect. A stale record must never stop an unrelated replacement.
  store.transaction(current => {
    for (const { binding, key } of affected) {
      current.setSetting("service", HOSTS, key, { ...binding, active: false });
    }
  });
  const results = await Promise.allSettled(affected.map(async ({ binding }) => {
    check();
    const { projectId: targetId, hostId: id } = binding;
    let host: RemoteHostRecord;
    try { host = hosts.get(targetId, id); }
    catch { return; }
    if (!matches(binding, host)) return;
    if (host.autoConnect) host = hosts.setAutoConnect({ targetId, id, expectedRevision: host.revision,
      expectedAutoConnectRevision: host.autoConnectRevision, enabled: false });
    if (host.status.state !== "disconnected") await hosts.disconnect(targetId, id, host.revision);
  }));
  check();
  if (results.some(result => result.status === "rejected")) throw new ConnectError("Check the saved paired hosts.", Code.Aborted);
  return { withdrawnHosts: affected.length, fingerprint, active: false };
}

interface Identity { readonly keyId: string; readonly fingerprint: string }

// Only the private Desktop RPC calls this function. Key filenames, comments
// and private material never come from the peer or renderer.
export async function prepareDeviceSshIdentity(
  store: OperationalStore, keys: Pick<SshKeyManager, "generate" | "readPublic">,
  input: PrepareDeviceSshIdentityRequest, signal: AbortSignal, check: () => void, hosts?: Hosts, routes?: DeviceSshTunnelRoutes
) {
  check();
  const parts = [input.localDeviceId, input.peerServerId, input.controllerDeviceId, input.targetDeviceId];
  if (parts.some(id => !/^[A-Za-z0-9][A-Za-z0-9_:.-]{0,255}$/u.test(id)) || input.controllerDeviceId === input.targetDeviceId) {
    throw new ConnectError("Choose a paired SSH computer.", Code.InvalidArgument);
  }
  const owner = digest(parts);
  const saved = store.findSetting<Identity>("service", SCOPE, owner)?.value;
  if (input.operation.case !== undefined) {
    if (!hosts || input.replaceFingerprint) throw new ConnectError("Choose a paired SSH host.", Code.InvalidArgument);
    if (input.operation.case === "withdrawFingerprint") {
      const fingerprint = input.operation.value;
      if (!/^SHA256:[A-Za-z0-9+/]{43}$/u.test(fingerprint)) throw new ConnectError("Invalid SSH key.", Code.InvalidArgument);
      return withdraw(store, hosts, owner, fingerprint, check);
    }
    const selected = input.operation.value;
    if (!deviceSshAddressAllowed(selected.hostname)) throw new ConnectError("Refresh the paired SSH address.", Code.Aborted);
    const hostId = "device-" + digest(parts.slice(1)).slice(0, 24);
    const host = hosts.get(selected.projectId, hostId);
    if (input.operation.case === "relocate") {
      const key = digest([selected.projectId, hostId]);
      const previous = store.findSetting<Binding>("service", HOSTS, key)?.value;
      if (!saved || !previous || previous.owner !== owner || !matches(previous, host)
        || host.revision !== selected.expectedHostRevision || previous.fingerprint !== selected.fingerprint
        || previous.pin !== selected.hostKey?.fingerprint || previous.algorithm !== selected.hostKey.algorithm
        || selected.user !== previous.user || !selected.hostname || !selected.port || selected.tunnel || selected.peer) {
        throw new ConnectError("Refresh the original paired SSH endpoint.", Code.Aborted);
      }
      check();
      hosts.relocatePaired(host, selected.hostname, selected.port, selected.expectedProjectRevision, updated => {
        check();
        const moved = { ...previous, active: false, hostname: selected.hostname, port: selected.port };
        if (!matches(moved, updated)) throw new ConnectError("Refresh the paired SSH address.", Code.Aborted);
        store.setSetting("service", HOSTS, key, moved);
      });
      routes?.set(key, 0n, input.peerServerId);
      return { active: false, boundFingerprint: previous.fingerprint };
    }
    if (!saved || saved.fingerprint !== selected.fingerprint || !selected.hostKey || host.revision !== selected.expectedHostRevision) {
      throw new ConnectError("Refresh the paired SSH identity.", Code.Aborted);
    }
    const binding: Binding = { ...saved, owner, localDeviceId: input.localDeviceId, projectId: selected.projectId,
      hostId, createdAt: host.createdAt, hostname: selected.hostname, port: selected.port, user: selected.user,
      algorithm: selected.hostKey.algorithm, pin: selected.hostKey.fingerprint, active: true };
    if (selected.peer) {
      const { profileId, origin, endpointPublicKey, transportKind } = selected.peer;
      if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(profileId) || origin.length > 2048 || endpointOrigin(origin) !== origin
        || normalizeEndpointPublicKey(endpointPublicKey) !== endpointPublicKey
        || !["https", "iroh", "tailcat", "webrtc", "http-connect"].includes(transportKind)
        || selected.tunnel && (transportKind !== "https" || selected.tunnel.origin !== origin || selected.tunnel.endpointPublicKey !== endpointPublicKey)) {
        throw new ConnectError("Refresh the paired SSH computer.", Code.InvalidArgument);
      }
      binding.renewal = { peer: { profileId, origin, endpointPublicKey, transportKind }, peerServerId: input.peerServerId,
        controllerDeviceId: input.controllerDeviceId, targetDeviceId: input.targetDeviceId };
    }
    if (!matches(binding, host)) throw new ConnectError("Refresh the verified SSH endpoint.", Code.Aborted);
    const key = digest([selected.projectId, hostId]);
    store.transaction(current => {
      const previous = current.findSetting<Binding>("service", HOSTS, key);
      // Re-reading an identical grant while connected must not retire its
      // signing generation, even when the computer has just changed its name.
      const same = previous && isDeepStrictEqual(previous.value, binding);
      if (!same && !["disconnected", "failed"].includes(host.status.state)) {
        throw new ConnectError("Disconnect the previous paired SSH route first.", Code.FailedPrecondition);
      }
      const row = same ? previous : current.setSetting("service", HOSTS, key, binding);
      rememberName(current, binding, key, host, selected.targetName);
      routes?.set(key, row.revision, input.peerServerId, host.status.state === "ready" ? undefined : selected.tunnel);
    });
    return { keyId: saved.keyId, fingerprint: saved.fingerprint, active: true };
  }
  if (input.replaceFingerprint && saved?.fingerprint !== input.replaceFingerprint) {
    throw new ConnectError("The SSH key changed. Refresh the paired computer.", Code.Aborted);
  }

  const boundFingerprint = () => {
    if (!hosts || !input.projectId) return "";
    const hostId = "device-" + digest(parts.slice(1)).slice(0, 24);
    const previous = store.findSetting<Binding>("service", HOSTS, digest([input.projectId, hostId]))?.value;
    if (previous?.owner !== owner) return "";
    try { return matches(previous, hosts.get(input.projectId, hostId)) ? previous.fingerprint : ""; }
    catch { return ""; }
  };
  const read = async (item: Identity) => {
    const key = deviceSshKey(await keys.readPublic(item.keyId, item.fingerprint, signal), "");
    check();
    if (key.fingerprint !== item.fingerprint) throw new SshKeyError("key_changed");
    return { ...item, publicKey: key.identity, needsRepair: false, boundFingerprint: boundFingerprint() };
  };
  if (saved) {
    try { return await read(saved); }
    catch (error) {
      check();
      if (!(error instanceof SshKeyError) || !["not_found", "key_changed", "invalid_key"].includes(error.code)) throw error;
      if (!input.replaceFingerprint) return { ...saved, publicKey: "", needsRepair: true };
      if (hosts) await withdraw(store, hosts, owner, saved.fingerprint, check);
    }
  }

  check();
  const key = await keys.generate({ name: "joko-device-" + owner.slice(0, 24), comment: "Joko paired computer" }, signal);
  const identity = { keyId: key.id, fingerprint: key.sha256Fingerprint };
  // Once exclusive creation completes, keep its receipt even if the initiating
  // window closes. A later retry can reuse the same public identity.
  store.setSetting("service", SCOPE, owner, identity);
  check();
  return await read(identity);
}
