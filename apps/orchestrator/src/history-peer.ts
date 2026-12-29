import { create, isMessage } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import type { DevicePeerNativeAgentPort } from "@joko/device-peer";
import type { OperationalStore } from "@joko/store";
import { DevicePeerAuthorityError, type DevicePeerOwner } from "./device-peer-owner.js";

export type HistoryQueryTool = "get_task_digest" | "list_tasks" | "list_teammates" | "list_sessions" | "search_chat_history" | "get_chat_history";

export interface HistoryDevice {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly local: boolean;
  readonly available: boolean;
  readonly unavailableReason?: "REMOTE_DEVICE_OFFLINE" | "REMOTE_DISABLED" | "REMOTE_UNSUPPORTED";
}

export interface SessionHelperHistoryRemote {
  listDevices(): Promise<readonly HistoryDevice[]>;
  query(
    deviceId: string,
    tool: HistoryQueryTool,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal
  ): Promise<Readonly<Record<string, unknown>>>;
}

export const HISTORY_PEER_REQUEST_MAX_BYTES = 32 * 1024;
export const HISTORY_PEER_RESPONSE_SOFT_BYTES = 64 * 1024;
export const HISTORY_PEER_RESPONSE_HARD_BYTES = 256 * 1024;
const HISTORY_PEER_TIMEOUT_MS = 30_000;
const HISTORY_CAPABILITIES = ["history_read"] as const;

interface HistoryPeerRequestEnvelope {
  readonly version: 1;
  readonly tool: HistoryQueryTool;
  readonly args: Readonly<Record<string, unknown>>;
}

function isHistoryQueryTool(value: unknown): value is HistoryQueryTool {
  return value === "get_task_digest" || value === "list_tasks" || value === "list_teammates" || value === "list_sessions" || value === "search_chat_history" || value === "get_chat_history";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function encodePayload(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function decodeRequest(bytes: Uint8Array): HistoryPeerRequestEnvelope | undefined {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > HISTORY_PEER_REQUEST_MAX_BYTES) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed) || parsed["version"] !== 1 || !isHistoryQueryTool(parsed["tool"]) || !isPlainObject(parsed["args"])) {
    return undefined;
  }
  return {
    version: 1,
    tool: parsed["tool"],
    args: parsed["args"]
  };
}

/**
 * Wraps a DevicePeerNativeAgentPort to serve strictly read-only, local-only
 * owner history queries over the authenticated Device Peer route.
 */
export function withHistoryReadPeerPort(
  base: DevicePeerNativeAgentPort,
  options: {
    readonly execute: (
      tool: HistoryQueryTool,
      args: Readonly<Record<string, unknown>>,
      signal: AbortSignal
    ) => Promise<Readonly<Record<string, unknown>>>;
    readonly assertCurrent?: () => void;
  }
): DevicePeerNativeAgentPort {
  const lifetime = new AbortController();
  return {
    supportsExtensionSync: base.supportsExtensionSync,
    supportsCollaborationWorkers: base.supportsCollaborationWorkers,
    supportsHistoryRead: true,
    supportsProviderScriptRead: base.supportsProviderScriptRead,
    supportsProviderShareManage: base.supportsProviderShareManage,
    supportsProviderSettingsManage: base.supportsProviderSettingsManage,
    async invoke(method, request, signal, principal) {
      if (method !== contract.HostedAgentPeerMethod.HISTORY_QUERY) {
        return base.invoke(method, request, signal, principal);
      }
      lifetime.signal.throwIfAborted();
      signal.throwIfAborted();
      options.assertCurrent?.();
      const envelope = decodeRequest(request);
      if (envelope === undefined) {
        return encodePayload({
          ok: false,
          errorCode: "INVALID_ARGS",
          message: "History query request envelope is invalid."
        });
      }
      const combined = AbortSignal.any([lifetime.signal, signal]);
      const result = await options.execute(envelope.tool, envelope.args, combined);
      lifetime.signal.throwIfAborted();
      signal.throwIfAborted();
      options.assertCurrent?.();
      const bytes = encodePayload(result);
      if (bytes.byteLength > HISTORY_PEER_RESPONSE_HARD_BYTES) {
        return encodePayload({
          ok: false,
          errorCode: "REMOTE_PAYLOAD_TOO_LARGE",
          message: "History response exceeds the transfer size limit; retry with a smaller limit and continue from nextCursor."
        });
      }
      return bytes;
    },
    retire() {
      lifetime.abort();
      return base.retire();
    }
  };
}

/**
 * Discovers authorized peer computers from DevicePeerOwner and dispatches
 * read-only cross-machine history queries. Never reads offline caches or
 * unauthorized/revoked peers.
 */
export function createDevicePeerHistoryRemote(options: {
  readonly store: OperationalStore;
  readonly peers: DevicePeerOwner;
  readonly localDeviceName?: () => string;
}): SessionHelperHistoryRemote {
  const localName = () => {
    const local = options.peers.captureLocalDesktopController();
    if (local !== undefined) {
      try {
        const record = options.store.getDevice(local.connection.deviceId);
        if (record.name.trim().length > 0) return record.name;
      } catch { /* fall back */ }
    }
    return options.localDeviceName?.() || "Local";
  };

  return {
    async listDevices(): Promise<readonly HistoryDevice[]> {
      const devices: HistoryDevice[] = [
        { deviceId: "local", deviceName: localName(), local: true, available: true }
      ];
      const local = options.peers.captureLocalDesktopController();
      if (local === undefined) return devices;
      local.assertCurrent();
      const controllerDeviceId = local.connection.deviceId;
      const relationsByTarget = new Map(
        options.store.listDeviceControlRelations(controllerDeviceId)
          .filter(relation => relation.controllerDeviceId === controllerDeviceId)
          .map(relation => [relation.targetDeviceId, relation] as const)
      );
      const historyCapable = new Set(
        options.peers.listForCapabilities(local.connection, HISTORY_CAPABILITIES)
          .filter(peer => !options.peers.isLocalDesktopRoute(peer))
          .map(peer => peer.targetDeviceId)
      );
      const anyOnlineRoute = new Set(
        options.peers.listForCapabilities(local.connection, ["files"])
          .filter(peer => !options.peers.isLocalDesktopRoute(peer))
          .map(peer => peer.targetDeviceId)
      );
      const peers = options.store.listDevices()
        .filter(device => device.state === "active" && device.id !== controllerDeviceId && (device.kind === "desktop" || device.kind === "service"))
        .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
      for (const device of peers) {
        const relation = relationsByTarget.get(device.id);
        const authorized = relation !== undefined && relation.outboundEnabled && relation.inboundAllowed;
        if (!authorized) {
          devices.push({
            deviceId: device.id,
            deviceName: device.name,
            local: false,
            available: false,
            unavailableReason: "REMOTE_DISABLED"
          });
          continue;
        }
        if (historyCapable.has(device.id)) {
          devices.push({
            deviceId: device.id,
            deviceName: device.name,
            local: false,
            available: true
          });
          continue;
        }
        devices.push({
          deviceId: device.id,
          deviceName: device.name,
          local: false,
          available: false,
          unavailableReason: anyOnlineRoute.has(device.id) ? "REMOTE_UNSUPPORTED" : "REMOTE_DEVICE_OFFLINE"
        });
      }
      local.assertCurrent();
      return devices;
    },

    async query(deviceId, tool, args, signal): Promise<Readonly<Record<string, unknown>>> {
      const local = options.peers.captureLocalDesktopController();
      if (local === undefined) {
        return { ok: false, errorCode: "REMOTE_UNSUPPORTED", message: "Cross-device history access is unavailable on this host." };
      }
      local.assertCurrent();
      const controllerDeviceId = local.connection.deviceId;
      const relation = options.store.listDeviceControlRelations(controllerDeviceId)
        .find(item => item.controllerDeviceId === controllerDeviceId && item.targetDeviceId === deviceId);
      if (relation === undefined || !relation.outboundEnabled || !relation.inboundAllowed) {
        return { ok: false, errorCode: "REMOTE_DISABLED", message: "Remote history access is disabled for this device." };
      }
      const peer = options.peers.listForCapabilities(local.connection, HISTORY_CAPABILITIES)
        .find(item => item.targetDeviceId === deviceId && !options.peers.isLocalDesktopRoute(item));
      if (peer === undefined) {
        const onlineWithoutHistory = options.peers.listForCapabilities(local.connection, ["files"])
          .some(item => item.targetDeviceId === deviceId && !options.peers.isLocalDesktopRoute(item));
        return {
          ok: false,
          errorCode: onlineWithoutHistory ? "REMOTE_UNSUPPORTED" : "REMOTE_DEVICE_OFFLINE",
          message: onlineWithoutHistory
            ? "The remote computer does not support cross-device history queries."
            : "The remote computer is currently offline."
        };
      }
      let authority;
      try {
        authority = options.peers.capture(local.connection, peer, HISTORY_CAPABILITIES);
      } catch (error) {
        return classifyPeerAuthorityError(error);
      }
      // Implicit "mine" must bind to the controller captured for this exact route.
      // An identically named origin on the other computer is a different task.
      const requestArgs = tool === "list_tasks" && args["scope"] === "mine"
        ? { ...args, scope: undefined, origin_session_id: controllerDeviceId + "::" + String(args["origin_session_id"]) }
        : args;
      const requestBytes = encodePayload({ version: 1, tool, args: requestArgs } satisfies HistoryPeerRequestEnvelope);
      if (requestBytes.byteLength > HISTORY_PEER_REQUEST_MAX_BYTES) {
        return { ok: false, errorCode: "INVALID_ARGS", message: "History query request exceeds maximum payload size." };
      }
      const timeout = AbortSignal.timeout(HISTORY_PEER_TIMEOUT_MS);
      const activeSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
      try {
        local.assertCurrent();
        authority.assertCurrent(HISTORY_CAPABILITIES);
        const response = await options.peers.dispatch(authority, {
          capability: "history_read",
          effectKind: "read_only",
          action: "invokeHostedAgent",
          signal: activeSignal,
          payload: create(contract.DevicePeerCommandSchema, {
            capability: contract.DevicePeerCapabilityKind.HISTORY_READ,
            effect: contract.DevicePeerEffectKind.READ_ONLY,
            action: {
              case: "invokeHostedAgent",
              value: {
                method: contract.HostedAgentPeerMethod.HISTORY_QUERY,
                requestBytes
              }
            }
          })
        });
        local.assertCurrent();
        authority.assertCurrent(HISTORY_CAPABILITIES);
        if (response.outcome !== "completed") {
          return { ok: false, errorCode: "REMOTE_UNAVAILABLE", message: "The remote computer could not complete the history query." };
        }
        const payload = response.value as { readonly case?: unknown; readonly value?: unknown } | undefined;
        if (payload?.case !== "hostedAgent" || !isMessage(payload.value, contract.DevicePeerHostedAgentResultSchema)) {
          return { ok: false, errorCode: "REMOTE_INVALID_RESPONSE", message: "The remote computer returned an invalid history response." };
        }
        if (payload.value.responseBytes.byteLength > HISTORY_PEER_RESPONSE_HARD_BYTES) {
          return {
            ok: false,
            errorCode: "REMOTE_PAYLOAD_TOO_LARGE",
            message: "Remote history response exceeded size limit; retry with a smaller limit and continue from nextCursor."
          };
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload.value.responseBytes));
        } catch {
          return { ok: false, errorCode: "REMOTE_INVALID_RESPONSE", message: "The remote computer returned malformed history JSON." };
        }
        if (!isPlainObject(parsed) || typeof parsed["ok"] !== "boolean") {
          return { ok: false, errorCode: "REMOTE_INVALID_RESPONSE", message: "The remote computer returned an unexpected history payload." };
        }
        return parsed;
      } catch (error) {
        if (error instanceof DevicePeerAuthorityError) return classifyPeerAuthorityError(error);
        if (timeout.aborted && !(signal?.aborted)) {
          return { ok: false, errorCode: "REMOTE_TIMEOUT", message: "Remote history query timed out." };
        }
        return { ok: false, errorCode: "REMOTE_UNAVAILABLE", message: "Remote history query failed." };
      }
    }
  };
}

function classifyPeerAuthorityError(error: unknown): Readonly<Record<string, unknown>> {
  if (error instanceof DevicePeerAuthorityError) {
    if (error.code === "access_revoked" || error.code === "stale_authority") {
      return { ok: false, errorCode: "REMOTE_ACCESS_REVOKED", message: "Device access was revoked or changed." };
    }
    if (error.code === "capability_unavailable") {
      return { ok: false, errorCode: "REMOTE_UNSUPPORTED", message: "The remote computer does not advertise history_read." };
    }
    if (error.code === "route_unavailable") {
      return { ok: false, errorCode: "REMOTE_DEVICE_OFFLINE", message: "The remote computer is offline." };
    }
  }
  return { ok: false, errorCode: "REMOTE_UNAVAILABLE", message: "Remote history route is unavailable." };
}
