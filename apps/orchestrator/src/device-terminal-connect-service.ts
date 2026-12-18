import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import type { ConnectionRecord, OperationalStore } from "@joko/store";
import type { TerminalProvider, TerminalScope } from "@joko/tool-terminal";
import { ConnectionAuthenticationError, type ConnectionManager } from "./connection-manager.js";
import { DevicePeerAuthorityError, originalDeviceControlRelation, type DevicePeerOwner } from "./device-peer-owner.js";
import { createTerminalConnectService } from "./terminal-connect-service.js";

const SETTINGS_SCOPE = "device-terminal";
const MAXIMUM_OWNERS = 1_024;
const IDLE_TIMEOUT_MS = 60_000;
const SWEEP_INTERVAL_MS = 15_000;
export const DEVICE_TERMINAL_LIMITS = { maximumTerminals: 8, maximumTerminalsPerSession: 4, maximumColumns: 400, maximumRows: 200, maximumInputBytes: 16 * 1024 } as const;

interface DeviceTerminalAuthority {
  readonly scope: TerminalScope;
  readonly lifetime: AbortSignal;
  readonly assertCurrent: () => void;
  readonly stop: () => void;
  readonly lastUse: Map<string, number>;
  readonly expiring: Set<string>;
}

interface ClosingScope {
  readonly targetDeviceId: string;
  pending?: Promise<void>;
}

/** Owns native terminal leases for the exact paired connection and the Desktop that manages this service. */
export class DeviceTerminalOwner {
  readonly #scopes = new Map<string, DeviceTerminalAuthority>();
  readonly #closing = new Map<string, ClosingScope>();
  readonly #unwatchRoute: () => void;
  #service: ServiceImpl<typeof contract.DeviceTerminalService> | undefined;
  #sweepTimer: ReturnType<typeof setInterval> | undefined;
  #retired = false;

  constructor(private readonly options: {
    readonly store: OperationalStore;
    readonly connections: ConnectionManager;
    readonly peers: DevicePeerOwner;
    readonly terminals: TerminalProvider;
    readonly home?: string;
    readonly registerCleanup: (callback: () => void) => void;
  }) {
    this.#unwatchRoute = options.peers.onLocalDesktopRouteChanged(() => this.reconcileAuthorities());
  }

  reconcileAuthorities(): void {
    for (const [id, scope] of this.#scopes) {
      try { scope.assertCurrent(); } catch { this.#retire(id); }
    }
    for (const [id, scope] of this.#closing) this.#close(id, scope);
  }

  async dispose(): Promise<void> {
    this.#retired = true;
    this.#unwatchRoute();
    clearInterval(this.#sweepTimer);
    for (const id of this.#scopes.keys()) this.#retire(id);
    await Promise.all([...this.#closing.values()].map(item => item.pending));
    await this.options.terminals.dispose();
  }

  service(): ServiceImpl<typeof contract.DeviceTerminalService> {
    return this.#service ??= this.#connectService();
  }

  #connectService(): ServiceImpl<typeof contract.DeviceTerminalService> {
    const { store, connections, terminals, registerCleanup } = this.options;
    const authenticate = (context: HandlerContext) => {
      try { return connections.authenticate(context.requestHeader.get("authorization") ?? undefined); }
      catch (error) {
        if (error instanceof ConnectionAuthenticationError) throw new ConnectError("The paired connection is unavailable.", Code.Unauthenticated);
        throw error;
      }
    };
    const deviceAuthority = (context: HandlerContext, targetDeviceId: string) => this.#authority(authenticate(context), targetDeviceId);
    const device = createTerminalConnectService({ store, terminals, authenticate, registerCleanup,
      onRevoked: (connectionId, close) => connections.onRevoked(connectionId, close),
      deviceAuthority
    });
    return {
      getDeviceTerminalSettings: (_request, context) => create(contract.GetDeviceTerminalSettingsResponseSchema,
        { settings: this.#settings(this.#desktop(context)) }),
      setDeviceTerminalSettings: async (request, context) => {
        const desktop = this.#desktop(context);
        const current = this.#settings(desktop);
        if (request.expectedRevision !== current.revision) throw new ConnectError("Device terminal settings changed. Refresh them first.", Code.Aborted);
        if (request.enabled && !current.remoteControlEnabled) throw new ConnectError("Enable Remote Desktop before allowing device terminals.", Code.FailedPrecondition);
        if (request.enabled && current.closingTerminals) throw new ConnectError("Previous device terminals are still closing.", Code.FailedPrecondition);
        if (request.enabled !== current.enabled) store.setSetting("service", SETTINGS_SCOPE, desktop.deviceId, request.enabled);
        this.reconcileAuthorities();
        if (!request.enabled) {
          await Promise.all([...this.#closing.values()].filter(scope => scope.targetDeviceId === desktop.deviceId).map(scope => scope.pending));
        }
        return create(contract.SetDeviceTerminalSettingsResponseSchema, { settings: this.#settings(this.#desktop(context)) });
      },
      getDeviceTerminalCapabilities: async (request, context) => create(contract.GetDeviceTerminalCapabilitiesResponseSchema, {
        ...await device.getTerminalCapabilities(create(contract.GetTerminalCapabilitiesRequestSchema, { sessionId: request.targetDeviceId }), context),
        $typeName: undefined,
        maximumTerminals: DEVICE_TERMINAL_LIMITS.maximumTerminalsPerSession, maximumInputBytes: DEVICE_TERMINAL_LIMITS.maximumInputBytes,
        maximumColumns: DEVICE_TERMINAL_LIMITS.maximumColumns, maximumRows: DEVICE_TERMINAL_LIMITS.maximumRows
      }),
      listDeviceTerminals: async (request, context) => create(contract.ListDeviceTerminalsResponseSchema, {
        terminals: (await device.listTerminals(create(contract.ListTerminalsRequestSchema, { sessionId: request.targetDeviceId }), context)).terminals
      }),
      createDeviceTerminal: async (request, context) => {
        dimensions(request.columns, request.rows);
        const reply = await device.createTerminal(create(contract.CreateTerminalRequestSchema, {
          sessionId: request.targetDeviceId, requestId: request.requestId, shellId: request.shellId, columns: request.columns,
          rows: request.rows, initialPalette: request.initialPalette
        }), context);
        return create(contract.CreateDeviceTerminalResponseSchema, { terminal: reply.terminal });
      },
      watchDeviceTerminal: async function* (request, context) {
        for await (const update of device.watchTerminal(create(contract.WatchTerminalRequestSchema,
          { ...reference(request.terminal), afterSequence: request.afterSequence, appearance: request.appearance }), context)) {
          yield create(contract.WatchDeviceTerminalResponseSchema, { update });
        }
      },
      keepDeviceTerminalAlive: (request, context) => {
        const original = reference(request.terminal);
        const authority = deviceAuthority(context, original.sessionId);
        const terminal = terminals.list(authority.scope).find(item => item.id === original.terminalId && BigInt(item.generation) === original.generation);
        if (!terminal || authority.expiring.has(terminal.id)) throw new ConnectError("The original device terminal has ended.", Code.NotFound);
        authority.lastUse.set(terminal.id, Date.now());
        return create(contract.KeepDeviceTerminalAliveResponseSchema);
      },
      claimDeviceTerminalView: async (request, context) => create(contract.ClaimDeviceTerminalViewResponseSchema, {
        ...await device.updateTerminalAppearance(create(contract.UpdateTerminalAppearanceRequestSchema,
          { ...reference(request.terminal), expectedAppearanceRevision: request.expectedAppearanceRevision, appearance: request.appearance, claimFocus: true }), context),
        $typeName: undefined
      }),
      writeDeviceTerminal: async (request, context) => {
        if (Buffer.byteLength(request.data) > DEVICE_TERMINAL_LIMITS.maximumInputBytes) throw new ConnectError("Device terminal input exceeds the advertised limit.", Code.InvalidArgument);
        const reply = await device.writeTerminal(create(contract.WriteTerminalRequestSchema,
          { ...reference(request.terminal), data: request.data, writerId: request.writerId, inputSequence: request.inputSequence }), context);
        return create(contract.WriteDeviceTerminalResponseSchema, { nextInputSequence: reply.nextInputSequence });
      },
      resizeDeviceTerminal: async (request, context) => {
        dimensions(request.columns, request.rows);
        const reply = await device.resizeTerminal(create(contract.ResizeTerminalRequestSchema,
          { ...reference(request.terminal), columns: request.columns, rows: request.rows, viewId: request.viewId }), context);
        return create(contract.ResizeDeviceTerminalResponseSchema, { terminal: reply.terminal });
      },
      restartDeviceTerminal: async (request, context) => {
        const reply = await device.restartTerminal(create(contract.RestartTerminalRequestSchema,
          { ...reference(request.terminal), requestId: request.requestId }), context);
        return create(contract.RestartDeviceTerminalResponseSchema, { terminal: reply.terminal });
      },
      closeDeviceTerminal: async (request, context) => {
        await device.closeTerminal(create(contract.CloseTerminalRequestSchema, reference(request.terminal)), context);
        return create(contract.CloseDeviceTerminalResponseSchema);
      }
    };
  }

  #desktop(context: HandlerContext): ConnectionRecord {
    const { connections } = this.options;
    try {
      const connection = connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
      return connections.authenticateDesktopHost(connection, context.requestHeader.get(DESKTOP_HOST_AUTHORIZATION_HEADER) ?? undefined);
    } catch (error) {
      if (error instanceof ConnectionAuthenticationError) throw new ConnectError("Desktop host authorization is unavailable.", Code.Unauthenticated);
      throw error;
    }
  }

  #settings(desktop: ConnectionRecord) {
    const { store } = this.options;
    const setting = store.findSetting<boolean>("service", SETTINGS_SCOPE, desktop.deviceId);
    return create(contract.DeviceTerminalSettingsSchema, { enabled: setting?.value === true, revision: setting?.revision ?? 0n,
      remoteControlEnabled: store.getDevice(desktop.deviceId).remoteControlEnabled,
      closingTerminals: [...this.#closing.values()].some(scope => scope.targetDeviceId === desktop.deviceId) });
  }

  #authority(controller: ConnectionRecord, targetDeviceId: string): DeviceTerminalAuthority {
    const { connections, store, peers, home } = this.options;
    if (this.#retired || !home) throw new ConnectError("The desktop terminal runtime is unavailable.", Code.Unavailable);
    const desktop = peers.captureLocalDesktopController();
    if (!desktop || desktop.connection.deviceId !== targetDeviceId || controller.deviceId === targetDeviceId) {
      throw new ConnectError("The selected computer has no local terminal route on this node.", Code.NotFound);
    }
    const readGrant = () => {
      try {
        desktop.assertCurrent();
        return originalDeviceControlRelation(store, controller.deviceId, targetDeviceId);
      } catch (error) {
        if (error instanceof DevicePeerAuthorityError) throw new ConnectError("The original device terminal grant retired.", Code.PermissionDenied);
        throw error;
      }
    };
    const grant = readGrant();
    const settings = this.#settings(desktop.connection);
    if (!settings.enabled || settings.closingTerminals) throw new ConnectError("Device terminals are disabled or closing on this computer.", Code.PermissionDenied);
    const id = `device-terminal:${createHash("sha256").update(JSON.stringify([controller.id, desktop.connection.id, targetDeviceId,
      grant.target.revision.toString(), grant.relation.revision.toString(), settings.revision.toString()])).digest("hex")}`;
    const existing = this.#scopes.get(id);
    if (existing) { existing.assertCurrent(); return existing; }
    if (this.#scopes.size >= MAXIMUM_OWNERS) throw new ConnectError("Device terminal owner capacity reached.", Code.ResourceExhausted);
    const assertCurrent = () => {
      connections.fence(controller);
      connections.fence(desktop.connection);
      const current = readGrant();
      const live = this.#settings(desktop.connection);
      if (!live.enabled || live.revision !== settings.revision || current.target.revision !== grant.target.revision
        || current.relation.revision !== grant.relation.revision) throw new ConnectError("The original device terminal grant retired.", Code.PermissionDenied);
    };
    assertCurrent();
    const controllerStop = connections.onRevoked(controller.id, () => this.#retire(id));
    const targetStop = connections.onRevoked(desktop.connection.id, () => this.#retire(id));
    const lifetime = new AbortController();
    const admitted = { scope: { sessionId: id, targetId: targetDeviceId, workspaceRoot: home }, assertCurrent, lifetime: lifetime.signal,
      stop: () => { lifetime.abort(); controllerStop(); targetStop(); }, lastUse: new Map<string, number>(), expiring: new Set<string>() };
    this.#scopes.set(id, admitted);
    this.#sweepTimer ??= setInterval(() => this.#sweep(), SWEEP_INTERVAL_MS).unref();
    return admitted;
  }

  #retire(id: string): void {
    const scope = this.#scopes.get(id);
    if (!scope) return;
    this.#scopes.delete(id);
    scope.stop();
    const closing: ClosingScope = { targetDeviceId: scope.scope.targetId };
    this.#closing.set(id, closing);
    this.#close(id, closing);
  }

  #close(id: string, scope: ClosingScope): void {
    if (scope.pending) return;
    scope.pending = this.options.terminals.closeSession(id).then(() => { this.#closing.delete(id); }, () => {
      scope.pending = undefined;
    });
  }

  #sweep(): void {
    this.reconcileAuthorities();
    const { terminals } = this.options;
    for (const holder of this.#scopes.values()) {
      const known = terminals.list(holder.scope);
      const activeIds = new Set(known.map(item => item.id));
      for (const id of holder.lastUse.keys()) if (!activeIds.has(id)) holder.lastUse.delete(id);
      for (const item of known) {
        if (holder.expiring.has(item.id) || Date.now() - (holder.lastUse.get(item.id) ?? Date.parse(item.createdAt)) < IDLE_TIMEOUT_MS) continue;
        holder.expiring.add(item.id);
        void terminals.close({ ...holder.scope, id: item.id, generation: item.generation }).catch(() => undefined)
          .finally(() => { holder.expiring.delete(item.id); });
      }
    }
  }
}

function dimensions(columns: number, rows: number): void {
  if (columns > DEVICE_TERMINAL_LIMITS.maximumColumns || rows > DEVICE_TERMINAL_LIMITS.maximumRows) {
    throw new ConnectError("Device terminal dimensions exceed the advertised limits.", Code.InvalidArgument);
  }
}

function reference(value: contract.DeviceTerminalReference | undefined) {
  if (!value) throw new ConnectError("The device terminal reference is required.", Code.InvalidArgument);
  return { sessionId: value.targetDeviceId, terminalId: value.terminalId, generation: value.generation };
}
