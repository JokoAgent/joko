import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import type { SshKeyManager } from "@joko/remote-ssh";
import type { OperationalStore } from "@joko/store";
import { ConnectionAuthenticationError, type ConnectionManager } from "./connection-manager.js";
import type { DevicePeerOwner } from "./device-peer-owner.js";
import type { SshEndpoint } from "./device-ssh-endpoint.js";
import type { RemoteHostRegistry } from "./remote-host-registry.js";
import { prepareDeviceSshIdentity } from "./device-ssh-identity.js";
import type { DeviceSshTunnelRoutes } from "./device-ssh-tunnel-client.js";
import { DeviceSshTunnels } from "./device-ssh-tunnel.js";
import { DeviceSshGrants, type SshPermission } from "./device-ssh-grants.js";
import { DeviceSshSessions, type SshSessionCleanup } from "./device-ssh-sessions.js";
import { deviceSshKey, publishDeviceSshKeys, type DeviceSshKey } from "./device-ssh-authorized-keys.js";

const SCOPE = "device-ssh-access";

interface Settings {
  readonly enabled: boolean;
  readonly keys: readonly DeviceSshKey[];
  readonly pending: boolean;
  readonly permissions?: readonly SshPermission[];
  readonly published?: readonly string[];
}

export class DeviceSshOwner {
  #tail = Promise.resolve();
  #closed = false;
  readonly #unwatch: () => void;
  readonly #grants: DeviceSshGrants;
  readonly #tunnels = new DeviceSshTunnels();
  readonly #home?: string;
  readonly #sessions: Pick<DeviceSshSessions, "end" | "byKey" | "supported">;
  readonly #reports = new Map<string, SshSessionCleanup>();

  constructor(private readonly options: {
    readonly store: OperationalStore;
    readonly connections: ConnectionManager;
    readonly peers: DevicePeerOwner;
    readonly home?: string;
    readonly routes?: DeviceSshTunnelRoutes;
    readonly hosts?: Pick<RemoteHostRegistry, "get" | "disconnect" | "setAutoConnect" | "relocatePaired">;
    readonly identities?: Pick<SshKeyManager, "generate" | "readPublic">;
    readonly endpoint?: () => Promise<SshEndpoint | undefined>;
    readonly platform?: NodeJS.Platform;
    readonly sessions?: Pick<DeviceSshSessions, "end" | "byKey" | "supported">;
  }) {
    const platform = options.platform ?? process.platform;
    if (platform === "darwin" || platform === "linux") this.#home = options.home;
    this.#grants = new DeviceSshGrants(options, () => this.reconcileAuthorities());
    this.#sessions = options.sessions ?? new DeviceSshSessions();
    this.#unwatch = options.peers.onLocalDesktopRouteChanged(() => this.reconcileAuthorities());
  }

  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation);
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }

  async dispose(): Promise<void> {
    this.#closed = true;
    this.#unwatch();
    this.#tunnels.close();
    this.options.routes?.close();
    await this.#tail;
    this.#grants.close();
  }

  #capture(context: HandlerContext) {
    const { connections } = this.options;
    try {
      const connection = connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
      const desktop = connections.authenticateDesktopHost(connection, context.requestHeader.get(DESKTOP_HOST_AUTHORIZATION_HEADER) ?? undefined);
      const check = () => {
        context.signal.throwIfAborted();
        connections.fence(desktop);
        if (this.#closed || !connections.isLocalDesktopHostConnection(desktop)) {
          throw new ConnectError("The original Desktop connection is unavailable.", Code.PermissionDenied);
        }
      };
      check();
      return { id: desktop.deviceId, connectionId: desktop.id, check };
    } catch (error) {
      if (error instanceof ConnectionAuthenticationError) throw new ConnectError("Desktop authorization is unavailable.", Code.Unauthenticated);
      throw error;
    }
  }

  #read(id: string) {
    const setting = this.options.store.findSetting<Settings>("service", SCOPE, id);
    const device = this.options.store.getDevice(id);
    return { revision: setting?.revision ?? 0n, remote: device.state === "active" && device.remoteControlEnabled,
      state: setting?.value ?? { enabled: false, keys: [], pending: false } };
  }

  #permissions(id: string, state: Settings, remote: boolean): readonly SshPermission[] {
    if (!remote || !state.enabled || !state.permissions?.length) return [];
    const candidates = this.#grants.candidates(id);
    return state.permissions.filter(item => candidates.some(candidate =>
      candidate.deviceId === item.deviceId && candidate.connectionId === item.connectionId && candidate.authority === item.authority));
  }

  #pendingEndpoint?: Promise<SshEndpoint | undefined>;

  #endpoint() {
    if (!this.options.endpoint || this.#closed || !this.#home) return undefined;
    // Concurrent status reads share only the in-flight probe, never cached pins.
    this.#pendingEndpoint ??= this.options.endpoint().catch(() => undefined).finally(() => { this.#pendingEndpoint = undefined; });
    return this.#pendingEndpoint;
  }

  async #view(id: string, check: () => void) {
    const before = this.#read(id);
    const endpoint = before.remote && before.state.enabled ? await this.#endpoint() : undefined;
    check();
    const { revision, state, remote } = this.#read(id);
    return {
      targetDeviceId: id, revision, supported: this.#home !== undefined, remoteControlEnabled: remote,
      enabled: state.enabled, pendingReconciliation: state.pending,
      endpoint: remote && state.enabled ? endpoint : undefined,
      canEndSessions: this.#sessions.supported, canEndKeySessions: this.#sessions.byKey, lastCleanup: this.#reports.get(id),
      controllers: remote && state.enabled ? this.#grants.candidates(id).map(({ deviceId, name, authority }) => ({
        deviceId, name, authority, allowed: state.permissions?.some(item => item.authority === authority) ?? false
      })) : [],
      keys: state.keys.map(key => ({ label: key.label, fingerprint: key.fingerprint, controllerDeviceId: key.deviceId ?? "" }))
    };
  }

  async #publish(id: string, revision: bigint, check: () => void, revocationOnly = false): Promise<void> {
    if (!this.#home) throw new ConnectError("SSH access is unavailable on this computer.", Code.Unimplemented);
    const { state, remote } = this.#read(id);
    this.#tunnels.reconcile();
    const permissions = this.#permissions(id, state, remote);
    const keys = state.keys.filter(key => !key.deviceId || permissions.some(item => item.deviceId === key.deviceId));
    const pruned = keys.length !== state.keys.length || permissions.length !== (state.permissions?.length ?? 0);
    const watch = () => this.#grants.watch(this.options.store.listSettings("service", SCOPE)
      .flatMap(row => this.#read(row.key).state.permissions ?? []));
    watch();
    const current = () => {
      check();
      const latest = this.#read(id);
      if (latest.remote !== remote || latest.revision !== revision || this.#closed
        || this.#permissions(id, state, remote).length !== permissions.length) {
        throw new ConnectError("SSH access changed during publication.", Code.Aborted);
      }
    };
    const next = remote && state.enabled
      ? keys.filter(key => !revocationOnly || state.published?.includes(key.fingerprint)) : [];
    let published: readonly string[];
    try {
      published = await publishDeviceSshKeys(this.#home, id, next, current, revocationOnly);
      current();
    } catch (error) {
      if (this.#read(id).revision === revision && (!state.pending || pruned)) {
        this.options.store.setSetting("service", SCOPE, id, { ...state, keys, permissions, pending: true });
      }
      watch();
      if (error instanceof ConnectError || error instanceof ConnectionAuthenticationError) throw error;
      return;
    }
    const lost = new Set(state.published?.filter(value => !published.includes(value)));
    if (pruned || state.pending || lost.size || published.length !== (state.published?.length ?? 0)) {
      this.options.store.setSetting("service", SCOPE, id, { ...state, keys, permissions, published, pending: revocationOnly && published.length !== keys.length });
    }
    watch();
    if (lost.size && this.#sessions.byKey) {
      this.#reports.set(id, await this.#sessions.end(lost, () => {
        check();
        if (this.#closed || this.#read(id).remote !== remote) throw new ConnectError("SSH access changed.", Code.Aborted);
      }));
    }
  }

  reconcileAuthorities(): void {
    if (!this.#home || this.#closed) return;
    this.#tunnels.reconcile();
    // Capture a committed opt-out before another control mutation can re-enable
    // the device. File I/O is serialized and may still be waiting on a prior write.
    for (const row of this.options.store.listSettings("service", SCOPE)) {
      const { state, remote } = this.#read(row.key);
      if (remote || !state.permissions?.length) continue;
      this.options.store.setSetting("service", SCOPE, row.key, { ...state, permissions: [],
        keys: state.keys.filter(key => !key.deviceId), pending: true });
    }
    void this.#serial(async () => {
      if (this.#closed) return;
      const desktop = this.options.peers.captureLocalDesktopController();
      for (const row of this.options.store.listSettings("service", SCOPE)) {
        const { state, remote, revision } = this.#read(row.key);
        const allow = remote && state.enabled;
        const revocationOnly = allow && desktop?.connection.deviceId !== row.key;
        if (revocationOnly && !state.permissions?.length && !state.pending) continue;
        await this.#publish(row.key, revision, () => {
          if (allow && !revocationOnly) desktop!.assertCurrent();
        }, revocationOnly).catch(() => undefined);
      }
    });
  }

  #grant(id: string, context: HandlerContext) {
    if (this.#closed || !this.#home) throw new ConnectError("Desktop SSH is unavailable.", Code.Unavailable);
    const grant = this.#grants.capture(id, context, () => {
      const { state, remote } = this.#read(id);
      return remote && state.enabled ? state.permissions ?? [] : [];
    });
    const view = () => {
      grant.check();
      const { state, revision } = this.#read(id);
      return { targetDeviceId: id, targetName: this.options.store.getDevice(id).name,
        controllerDeviceId: grant.deviceId, authority: grant.receipt(revision),
        fingerprint: state.keys.find(key => key.deviceId === grant.deviceId)?.fingerprint ?? "",
        pendingReconciliation: state.pending };
    };
    return { ...grant, view };
  }

  service(): ServiceImpl<typeof contract.DeviceSshService> {
    const dials = () => {
      if (!this.options.routes) throw new ConnectError("Desktop SSH is unavailable.", Code.Unimplemented);
      return this.options.routes.dials;
    };
    return {
      watchDeviceSshDials: (_, context) => dials().watch(this.#capture(context), context),
      acceptDeviceSshDial: (request, context) => dials().accept(this.#capture(context), request, context),
      writeDeviceSshDial: (request, context) => dials().write(this.#capture(context), request),
      openDeviceSshTunnel: (request, context) => this.#tunnels.open(request, context),
      writeDeviceSshTunnel: (request, context) => this.#tunnels.write(request, context),
      issueDeviceSshTunnel: async (request, context) => {
        const { targetDeviceId: id, expectedAuthority, expectedPort: port, fingerprint, hostKey } = request;
        const grant = this.#grant(id, context);
        const check = () => {
          grant.checkAuthority();
          const { state, remote } = this.#read(id);
          if (!remote || !state.enabled || !state.published?.includes(fingerprint)
            || !state.keys.some(key => key.deviceId === grant.deviceId && key.fingerprint === fingerprint)) {
            throw new ConnectError("The paired SSH key is no longer authorized.", Code.PermissionDenied);
          }
        };
        const verifyEndpoint = async () => {
          const endpoint = await this.#endpoint();
          if (!endpoint?.reachable || !hostKey || port !== endpoint.port || !endpoint.hostKeys.some(key =>
            key.algorithm === hostKey.algorithm && key.fingerprint === hostKey.fingerprint)) {
            throw new ConnectError("The local SSH endpoint changed.", Code.FailedPrecondition);
          }
        };
        check();
        await verifyEndpoint();
        const snapshot = grant.view();
        if (snapshot.pendingReconciliation || snapshot.authority !== expectedAuthority) throw new ConnectError("Refresh the SSH permission.", Code.Aborted);
        return this.#tunnels.issue({ connectionId: grant.connectionId, port, check, verifyEndpoint });
      },
      prepareDeviceSshIdentity: (request, context) => {
        const { id, check } = this.#capture(context);
        const { store, identities } = this.options;
        if (!identities) throw new ConnectError("The SSH key service is unavailable.", Code.Unimplemented);
        if (request.localDeviceId !== id) throw new ConnectError("Refresh the local Desktop.", Code.Aborted);
        return this.#serial(() => prepareDeviceSshIdentity(store, identities, request, context.signal, check, this.options.hosts, this.options.routes));
      },
      readDeviceSshGrant: async ({ targetDeviceId }, context) => {
        const id = targetDeviceId || this.options.peers.captureLocalDesktopController()?.connection.deviceId;
        if (!id) throw new ConnectError("Desktop SSH is unavailable.", Code.Unavailable);
        const grant = this.#grant(id, context);
        const endpoint = await this.#endpoint();
        return this.#serial(async () => ({ grant: { ...grant.view(), endpoint } }));
      },
      changeDeviceSshGrant: ({ targetDeviceId: id, expectedAuthority, change }, context) => {
        const grant = this.#grant(id, context);
        return this.#serial(async () => {
          if (expectedAuthority !== grant.view().authority) throw new ConnectError("Refresh the SSH permission.", Code.Aborted);
          const { state } = this.#read(id);
          const keys = state.keys.filter(key => key.deviceId !== grant.deviceId);
          if (change.case === "publicKey") {
            let incoming: DeviceSshKey;
            try { incoming = deviceSshKey(change.value, grant.name, grant.deviceId); }
            catch { throw new ConnectError("Enter one Ed25519 public key.", Code.InvalidArgument); }
            if (keys.some(key => key.fingerprint === incoming.fingerprint)) throw new ConnectError("Key already registered.", Code.AlreadyExists);
            if (change.value !== incoming.identity) throw new ConnectError("Enter a key without a comment.", Code.InvalidArgument);
            if (!state.pending && state.keys.some(key => key.deviceId === grant.deviceId && key.identity === incoming.identity)) {
              return { grant: grant.view() };
            }
            if (keys.filter(key => key.deviceId).length >= 64) throw new ConnectError("Remove a paired key first.", Code.ResourceExhausted);
            keys.push(incoming);
          } else if (change.case !== "withdraw" || !change.value) {
            throw new ConnectError("Choose a device key change.", Code.InvalidArgument);
          } else if (!state.pending && keys.length === state.keys.length) {
            return { grant: grant.view() };
          }
          const saved = this.options.store.setSetting("service", SCOPE, id, { ...state, keys, pending: true });
          await this.#publish(id, saved.revision, grant.check);
          return { grant: grant.view() };
        });
      },
      readDeviceSshAccess: (_request, context) => {
        const { id, check } = this.#capture(context);
        return this.#serial(async () => { check(); return this.#view(id, check); });
      },
      changeDeviceSshAccess: (request, context) => {
        const { id, check } = this.#capture(context);
        return this.#serial(async () => {
          check();
          if (!this.#home) throw new ConnectError("SSH access is unavailable on this computer.", Code.Unimplemented);
          const { state, revision, remote } = this.#read(id);
          if (request.targetDeviceId !== id || request.expectedRevision !== revision) {
            throw new ConnectError("Refresh SSH access before making changes.", Code.Aborted);
          }
          let enabled = state.enabled, permissions = this.#permissions(id, state, remote);
          let keys: readonly DeviceSshKey[] = state.keys.filter(key => !key.deviceId || permissions.some(item => item.deviceId === key.deviceId));
          const change = request.change;
          switch (change.case) {
            case "enabled":
              if (change.value && !remote) throw new ConnectError("Enable remote control first.", Code.FailedPrecondition);
              enabled = change.value;
              break;
            case "add": {
              if (!remote || !enabled) throw new ConnectError("SSH access is disabled.", Code.FailedPrecondition);
              let incoming: DeviceSshKey;
              try { incoming = deviceSshKey(change.value.publicKey, change.value.label); }
              catch { throw new ConnectError("Enter one Ed25519 public key.", Code.InvalidArgument); }
              if (keys.some(key => key.fingerprint === incoming.fingerprint)) throw new ConnectError("Key already registered.", Code.AlreadyExists);
              if (keys.filter(key => !key.deviceId).length >= 32) throw new ConnectError("Remove a manual key first.", Code.ResourceExhausted);
              keys = [...keys, incoming];
              break;
            }
            case "controller": {
              if (!remote || !enabled) throw new ConnectError("SSH access is disabled.", Code.FailedPrecondition);
              const { deviceId, authority, allowed } = change.value;
              const selected = this.#grants.candidates(id).find(item => item.deviceId === deviceId && item.authority === authority);
              if (!selected) throw new ConnectError("Refresh paired desktops.", Code.Aborted);
              permissions = permissions.filter(item => item.deviceId !== deviceId);
              if (allowed) permissions = [...permissions, { deviceId, authority, connectionId: selected.connectionId }];
              else keys = keys.filter(key => key.deviceId !== deviceId);
              break;
            }
            case "removeFingerprint": {
              const removed = keys.find(key => key.fingerprint === change.value);
              if (!removed) throw new ConnectError("Refresh the SSH key list.", Code.NotFound);
              keys = keys.filter(key => key !== removed);
              if (removed.deviceId) permissions = permissions.filter(item => item.deviceId !== removed.deviceId);
              break;
            }
            case "endAllSessions": {
              if (!change.value || !this.#sessions.supported) throw new ConnectError("Session cleanup is unavailable.", Code.FailedPrecondition);
              this.#reports.set(id, await this.#sessions.end("all", check));
              check();
              this.options.store.setSetting("service", SCOPE, id, state);
              return this.#view(id, check);
            }
            case "retry":
              if (!change.value) throw new ConnectError("Confirm the SSH retry.", Code.InvalidArgument);
              break;
            default: throw new ConnectError("Choose an SSH access change.", Code.InvalidArgument);
          }
          // Persist intent before touching authorized_keys. A failed removal must survive restart.
          const saved = this.options.store.setSetting("service", SCOPE, id, { ...state, enabled, keys, permissions, pending: true });
          await this.#publish(id, saved.revision, check);
          check();
          return this.#view(id, check);
        });
      }
    };
  }
}
