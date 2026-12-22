import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import type { OperationalStore } from "@joko/store";
import { ConnectionAuthenticationError, type ConnectionManager } from "./connection-manager.js";
import type { DevicePeerOwner } from "./device-peer-owner.js";
import { DeviceSshSessions, type SshSessionCleanup } from "./device-ssh-sessions.js";
import { deviceSshKey, publishDeviceSshKeys, type DeviceSshKey } from "./device-ssh-authorized-keys.js";

const SCOPE = "device-ssh-access";

interface Settings {
  readonly enabled: boolean;
  readonly keys: readonly DeviceSshKey[];
  readonly pending: boolean;
  readonly published?: readonly string[];
}

export class DeviceSshOwner {
  #tail = Promise.resolve();
  #closed = false;
  readonly #unwatch: () => void;
  readonly #home?: string;
  readonly #sessions: Pick<DeviceSshSessions, "end" | "byKey" | "supported">;
  readonly #reports = new Map<string, SshSessionCleanup>();

  constructor(private readonly options: {
    readonly store: OperationalStore;
    readonly connections: ConnectionManager;
    readonly peers: DevicePeerOwner;
    readonly home?: string;
    readonly platform?: NodeJS.Platform;
    readonly sessions?: Pick<DeviceSshSessions, "end" | "byKey" | "supported">;
  }) {
    const platform = options.platform ?? process.platform;
    if (platform === "darwin" || platform === "linux") this.#home = options.home;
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
    await this.#tail;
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
      return { id: desktop.deviceId, check };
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

  #view(id: string) {
    const { revision, state, remote } = this.#read(id);
    return {
      targetDeviceId: id, revision, supported: this.#home !== undefined, remoteControlEnabled: remote,
      enabled: state.enabled, pendingReconciliation: state.pending,
      canEndSessions: this.#sessions.supported, canEndKeySessions: this.#sessions.byKey, lastCleanup: this.#reports.get(id),
      keys: state.keys.map(key => ({ label: key.label, fingerprint: key.fingerprint, controllerDeviceId: key.deviceId ?? "" }))
    };
  }

  async #publish(id: string, revision: bigint, check: () => void): Promise<void> {
    if (!this.#home) throw new ConnectError("SSH access is unavailable on this computer.", Code.Unimplemented);
    const { state, remote } = this.#read(id);
    const current = () => {
      check();
      const latest = this.#read(id);
      if (latest.remote !== remote || latest.revision !== revision || this.#closed) {
        throw new ConnectError("SSH access changed during publication.", Code.Aborted);
      }
    };
    const next = remote && state.enabled ? state.keys : [];
    const published = next.map(key => key.fingerprint);
    const lost = new Set(state.published?.filter(value => !published.includes(value)));
    try {
      await publishDeviceSshKeys(this.#home, id, next, current);
      current();
    } catch (error) {
      if (this.#read(id).revision === revision && !state.pending) {
        this.options.store.setSetting("service", SCOPE, id, { ...state, pending: true });
      }
      if (error instanceof ConnectError || error instanceof ConnectionAuthenticationError) throw error;
      return;
    }
    if (state.pending || lost.size || published.length !== (state.published?.length ?? 0)) {
      this.options.store.setSetting("service", SCOPE, id, { ...state, published, pending: false });
    }
    if (lost.size && this.#sessions.byKey) {
      this.#reports.set(id, await this.#sessions.end(lost, () => {
        check();
        if (this.#closed || this.#read(id).remote !== remote) throw new ConnectError("SSH access changed.", Code.Aborted);
      }));
    }
  }

  reconcileAuthorities(): void {
    if (!this.#home || this.#closed) return;
    void this.#serial(async () => {
      if (this.#closed) return;
      const desktop = this.options.peers.captureLocalDesktopController();
      for (const row of this.options.store.listSettings("service", SCOPE)) {
        const { state, remote, revision } = this.#read(row.key);
        const allow = remote && state.enabled;
        if (allow && desktop?.connection.deviceId !== row.key) continue;
        await this.#publish(row.key, revision, () => {
          if (allow) desktop!.assertCurrent();
        }).catch(() => undefined);
      }
    });
  }

  service(): ServiceImpl<typeof contract.DeviceSshService> {
    return {
      readDeviceSshAccess: (_request, context) => {
        const { id, check } = this.#capture(context);
        return this.#serial(async () => { check(); return this.#view(id); });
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
          let enabled = state.enabled, keys = state.keys;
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
            case "removeFingerprint":
              keys = keys.filter(key => key.fingerprint !== change.value);
              if (keys.length === state.keys.length) throw new ConnectError("Refresh the SSH key list.", Code.NotFound);
              break;
            case "endAllSessions": {
              if (!change.value || !this.#sessions.supported) throw new ConnectError("Session cleanup is unavailable.", Code.FailedPrecondition);
              this.#reports.set(id, await this.#sessions.end("all", check));
              check();
              this.options.store.setSetting("service", SCOPE, id, state);
              return this.#view(id);
            }
            case "retry":
              if (!change.value) throw new ConnectError("Confirm the SSH retry.", Code.InvalidArgument);
              break;
            default: throw new ConnectError("Choose an SSH access change.", Code.InvalidArgument);
          }
          // Persist intent before touching authorized_keys. A failed removal must survive restart.
          const saved = this.options.store.setSetting("service", SCOPE, id, { ...state, enabled, keys, pending: true });
          await this.#publish(id, saved.revision, check);
          check();
          return this.#view(id);
        });
      }
    };
  }
}
