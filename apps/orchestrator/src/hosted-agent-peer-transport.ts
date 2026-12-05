import { create, fromBinary, isMessage, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError, type Transport } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { JokoError } from "@joko/core";
import { devicePeerNativeAgentMethodEffect, DEVICE_PEER_NATIVE_AGENT_MAXIMUM_BYTES } from "@joko/device-peer";
import type { DevicePeerAuthority, DevicePeerOwner } from "./device-peer-owner.js";
import { hostedAgentPeerMethod } from "./hosted-agent-peer-port.js";
import { hostedAgentGuestPeerMethod } from "./hosted-agent-guest-peer.js";

/** Uses the exact captured Device relation/route and a generated native-only
 * command. It never starts a local SDK or infers a URL from a model name. */
export function createHostedAgentPeerTransport(options: { readonly owner: DevicePeerOwner; readonly authority: DevicePeerAuthority;
  readonly guestRelay?: { readonly scope: contract.HostedAgentGuestRelayScope; readonly shouldPurge?: () => boolean } }): Transport {
  return {
    unary: async (method, signal, timeoutMs, _header, input) => {
      options.authority.assertCurrent(["native_agents"]);
      const kind = options.guestRelay ? hostedAgentGuestPeerMethod(method) : hostedAgentPeerMethod(method), effect = devicePeerNativeAgentMethodEffect(kind);
      if (effect === undefined) throw new ConnectError("Native Agent method is unsupported.", Code.Unimplemented);
      const nestedBytes = toBinary(method.input, create(method.input, input));
      const requestBytes = options.guestRelay ? toBinary(contract.HostedAgentGuestRelayRequestSchema, create(contract.HostedAgentGuestRelayRequestSchema,
        { scope: options.guestRelay.scope, requestBytes: nestedBytes, purge: kind === contract.HostedAgentPeerMethod.GUEST_RELAY_CLOSE && options.guestRelay.shouldPurge?.() === true })) : nestedBytes;
      if (requestBytes.byteLength > DEVICE_PEER_NATIVE_AGENT_MAXIMUM_BYTES) throw new ConnectError("Native Agent request exceeds its limit.", Code.ResourceExhausted);
      const deadline = timeoutMs !== undefined && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
      const active = signal && deadline ? AbortSignal.any([signal, deadline]) : signal ?? deadline ?? new AbortController().signal;
      active.throwIfAborted();
      const response = await options.owner.dispatch(options.authority, { capability: "native_agents", effectKind: effect, action: "invokeHostedAgent", signal: active,
        payload: create(contract.DevicePeerCommandSchema, { capability: contract.DevicePeerCapabilityKind.NATIVE_AGENTS,
          effect: effect === "read_only" ? contract.DevicePeerEffectKind.READ_ONLY : contract.DevicePeerEffectKind.SIDE_EFFECT,
          action: { case: "invokeHostedAgent", value: { method: kind, requestBytes } } }) });
      if (response.outcome === "outcome_unknown") throw new JokoError({ code: "NATIVE_DISPATCH_UNKNOWN",
        message: "The original native Agent delivery could not be confirmed.", phase: "transport", retryable: false, stateMayHaveChanged: true,
        recovery: "Inspect the original native task before retrying." });
      if (response.outcome !== "completed") throw new ConnectError("The native Agent node is unavailable.",
        response.outcome === "aborted" ? Code.Canceled : Code.Unavailable);
      options.authority.assertCurrent(["native_agents"]); active.throwIfAborted();
      const payload = response.value as { case?: unknown; value?: unknown } | undefined;
      if (payload?.case !== "hostedAgent" || !isMessage(payload.value, contract.DevicePeerHostedAgentResultSchema)
        || payload.value.responseBytes.byteLength > DEVICE_PEER_NATIVE_AGENT_MAXIMUM_BYTES) throw new ConnectError("The native Agent reply is invalid.", Code.DataLoss);
      return { stream: false, service: method.parent, method, header: new Headers(), trailer: new Headers(), message: fromBinary(method.output, payload.value.responseBytes) };
    },
    stream: async () => { throw new ConnectError("The private native protocol uses unary methods.", Code.Unimplemented); }
  };
}
