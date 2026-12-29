import type { DevicePeerRouteIdentity } from "@joko/contracts";

export function remoteDesktopPeerKey(peer: DevicePeerRouteIdentity | undefined): string | undefined {
  const targetRevision = peer?.targetDeviceRevision;
  const relationRevision = peer?.relationRevision;
  if (!peer?.targetDeviceId || !peer.relationId || !targetRevision || !relationRevision
    || targetRevision.value < 1n || relationRevision.value < 0n || peer.routeGeneration < 1n) return undefined;
  return JSON.stringify([
    peer.targetDeviceId, peer.relationId,
    targetRevision.value.toString(10), targetRevision.etag,
    relationRevision.value.toString(10), relationRevision.etag,
    peer.routeGeneration.toString(10)
  ]);
}
