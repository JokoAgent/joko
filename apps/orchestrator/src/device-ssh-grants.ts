import { createHash } from "node:crypto";
import { Code, ConnectError, type HandlerContext } from "@connectrpc/connect";
import type { OperationalStore } from "@joko/store";
import { ConnectionAuthenticationError, type ConnectionManager } from "./connection-manager.js";
import { DevicePeerAuthorityError, originalDeviceControlRelation, type DevicePeerOwner } from "./device-peer-owner.js";

export interface SshPermission {
  readonly deviceId: string;
  readonly connectionId: string;
  readonly authority: string;
}

function witness(parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function denied(): ConnectError {
  return new ConnectError("The original paired desktop SSH permission is unavailable.", Code.PermissionDenied);
}

// A pairing permits device control by default. It must never confer access
// to the login account without an explicit decision on the target Desktop.
export class DeviceSshGrants {
  readonly #listeners = new Map<string, () => void>();

  constructor(private readonly options: {
    readonly store: OperationalStore;
    readonly connections: ConnectionManager;
    readonly peers: DevicePeerOwner;
  }, private readonly onRevoke: () => void) {}

  close(): void {
    for (const unsubscribe of this.#listeners.values()) unsubscribe();
    this.#listeners.clear();
  }

  watch(permissions: readonly SshPermission[]): void {
    const ids = new Set(permissions.map(item => item.connectionId));
    for (const [id, unsubscribe] of this.#listeners) {
      if (!ids.has(id)) { unsubscribe(); this.#listeners.delete(id); }
    }
    for (const id of ids) {
      if (!this.#listeners.has(id)) this.#listeners.set(id, this.options.connections.onRevoked(id, this.onRevoke));
    }
  }

  candidates(targetId: string) {
    const { store } = this.options;
    const active = new Map<string, string | undefined>();
    for (const connection of store.listConnections()) {
      if (connection.state !== "active" || connection.deviceId === targetId) continue;
      // Do not guess which connection the owner meant if several share a device.
      active.set(connection.deviceId, active.has(connection.deviceId) ? undefined : connection.id);
    }
    const result = [];
    for (const [deviceId, connectionId] of active) {
      if (!connectionId) continue;
      try {
        const { controller, relation } = originalDeviceControlRelation(store, deviceId, targetId);
        if (controller.kind !== "desktop") continue;
        result.push({ deviceId, connectionId, name: controller.name,
          authority: witness([targetId, deviceId, connectionId, relation.revision.toString()]) });
      } catch (error) {
        if (!(error instanceof DevicePeerAuthorityError)) throw error;
      }
    }
    return result;
  }

  capture(targetId: string, context: HandlerContext, permissions: () => readonly SshPermission[]) {
    const { connections, peers } = this.options;
    const desktop = peers.captureLocalDesktopController();
    if (!desktop || desktop.connection.deviceId !== targetId) throw denied();
    try {
      const current = connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
      context.signal.throwIfAborted();
      const assertCurrent = () => {
        try {
          connections.fence(current);
          connections.fence(desktop.connection);
          desktop.assertCurrent();
        } catch { throw denied(); }
      };
      const check = () => {
        assertCurrent();
        const match = this.candidates(targetId).find(item => item.connectionId === current.id);
        if (!match || !permissions().some(item => item.authority === match.authority && item.deviceId === current.deviceId
          && item.connectionId === current.id)) throw denied();
        return match;
      };
      const candidate = check();
      const checkAuthority = () => {
        if (check().authority !== candidate.authority) throw denied();
      };
      return {
        ...candidate, checkAuthority, check: () => {
          context.signal.throwIfAborted();
          checkAuthority();
        },
        receipt: (revision: bigint) => witness([candidate.authority, desktop.connection.id, revision.toString()])
      };
    } catch (error) {
      if (error instanceof ConnectionAuthenticationError) throw new ConnectError("Device authorization is unavailable.", Code.Unauthenticated);
      throw error;
    }
  }
}
