import { DevicePeerCapabilityKind, HostedAgentPeerMethod } from "@joko/contracts";
import type { DevicePeerEffectKind } from "./protocol.js";
export const DEVICE_PEER_NATIVE_AGENT_MAXIMUM_BYTES = 66 * 1024 * 1024;

export function devicePeerNativeAgentMethodCapability(method: HostedAgentPeerMethod): DevicePeerCapabilityKind {
  if (method === HostedAgentPeerMethod.WORKER_CATALOG || method === HostedAgentPeerMethod.WORKER_COMMAND
    || method === HostedAgentPeerMethod.WORKER_SETTLEMENT) return DevicePeerCapabilityKind.COLLABORATION_WORKERS;
  if (method === HostedAgentPeerMethod.EXTENSION_SYNC) return DevicePeerCapabilityKind.EXTENSION_SYNC;
  if (method === HostedAgentPeerMethod.HISTORY_QUERY) return DevicePeerCapabilityKind.HISTORY_READ;
  if (method === HostedAgentPeerMethod.TASK_CONTROL) return DevicePeerCapabilityKind.TASK_CONTROL;
  if (method === HostedAgentPeerMethod.PROVIDER_SCRIPT_READ) return DevicePeerCapabilityKind.PROVIDER_SCRIPT_READ;
  if (method === HostedAgentPeerMethod.PROVIDER_SETTINGS_REVIEW || method === HostedAgentPeerMethod.PROVIDER_SETTINGS_APPLY) {
    return DevicePeerCapabilityKind.PROVIDER_SETTINGS_MANAGE;
  }
  if (method === HostedAgentPeerMethod.PROVIDER_SHARE_MANAGE) return DevicePeerCapabilityKind.PROVIDER_SHARE_MANAGE;
  return DevicePeerCapabilityKind.NATIVE_AGENTS;
}

/** Every model mutation remains a side-effecting Device command even when the
 * nested native call happens to be an observation. Unknown delivery is never
 * converted into permission to dispatch another native turn. */
export function devicePeerNativeAgentMethodEffect(method: HostedAgentPeerMethod): DevicePeerEffectKind | undefined {
  switch (method) {
    case HostedAgentPeerMethod.WORKER_CATALOG:
    case HostedAgentPeerMethod.WORKER_SETTLEMENT:
    case HostedAgentPeerMethod.GET_CATALOG:
    case HostedAgentPeerMethod.GET_SETTINGS:
    case HostedAgentPeerMethod.PROVIDER_SETTINGS_REVIEW:
    case HostedAgentPeerMethod.PROVIDER_SCRIPT_READ:
    case HostedAgentPeerMethod.GROUP_GET:
    case HostedAgentPeerMethod.GROUP_USAGE:
    case HostedAgentPeerMethod.GROUP_SCHEDULING_STATE:
    case HostedAgentPeerMethod.GUEST_RELAY_CATALOG:
    case HostedAgentPeerMethod.GUEST_RELAY_POLL:
    case HostedAgentPeerMethod.GUEST_RELAY_READ_ARTIFACT:
    case HostedAgentPeerMethod.POLL:
    case HostedAgentPeerMethod.READ_ARTIFACT:
    case HostedAgentPeerMethod.HISTORY_QUERY: return "read_only";
    case HostedAgentPeerMethod.UPDATE_SETTINGS:
    case HostedAgentPeerMethod.PROVIDER_SETTINGS_APPLY:
    case HostedAgentPeerMethod.PROVIDER_SHARE_MANAGE:
    case HostedAgentPeerMethod.TASK_CONTROL:
    case HostedAgentPeerMethod.WORKER_COMMAND:
    case HostedAgentPeerMethod.GROUP_PICK:
    case HostedAgentPeerMethod.GROUP_COOL:
    case HostedAgentPeerMethod.GROUP_LEASES:
    case HostedAgentPeerMethod.GROUP_USAGE_REPORT:
    case HostedAgentPeerMethod.GUEST_RELAY_OPEN:
    case HostedAgentPeerMethod.GUEST_RELAY_CALL:
    case HostedAgentPeerMethod.GUEST_RELAY_REPLY:
    case HostedAgentPeerMethod.GUEST_RELAY_CLOSE:
    case HostedAgentPeerMethod.EXTENSION_SYNC:
    case HostedAgentPeerMethod.OPEN:
    case HostedAgentPeerMethod.CALL:
    case HostedAgentPeerMethod.REPLY:
    case HostedAgentPeerMethod.CLOSE: return "side_effect";
    default: return undefined;
  }
}
