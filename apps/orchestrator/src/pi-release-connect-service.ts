import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";
import { GetPiReleaseStateResponseSchema, PiReleaseService, SelectPiReleaseResponseSchema } from "@joko/contracts";
import type { OrchestratorApplication } from "./application.js";
import type { PiReleaseAuthority, PiReleaseManager } from "./pi-release-manager.js";

export function createPiReleaseConnectService(application: Pick<OrchestratorApplication, "connections" | "store" | "piReleases" | "devicePeers">): ServiceImpl<typeof PiReleaseService> {
  const { connections, store, piReleases, devicePeers } = application;
  async function withAuthority<T>(context: HandlerContext, targetDeviceId: string,
    action: (manager: PiReleaseManager, authority: PiReleaseAuthority) => Promise<T>): Promise<T> {
    const connection = connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
    if (!piReleases) throw new ConnectError("Pi version management is unavailable.", Code.Unimplemented);
    const original = store.getDevice(connection.deviceId);
    if (original.kind !== "desktop" && original.kind !== "mobile") {
      throw new ConnectError("A paired Desktop or phone is required to manage Pi versions.", Code.PermissionDenied);
    }
    const target = targetDeviceId === "" ? undefined : devicePeers?.captureLocalDesktopController();
    if (targetDeviceId && (!target || target.connection.deviceId !== targetDeviceId)) {
      throw new ConnectError("The selected computer does not own this node's Pi runtime.", Code.NotFound);
    }
    const revoked = new AbortController();
    const stop = connections.onRevoked(connection.id, () => revoked.abort());
    const signal = AbortSignal.any([context.signal, revoked.signal]);
    const assertCurrent = () => {
      signal.throwIfAborted();
      connections.fence(connection);
      const current = store.getDevice(original.id);
      if (current.state !== "active" || current.kind !== original.kind) throw new ConnectError("The paired device is no longer authorized.", Code.PermissionDenied);
      if (target) {
        target.assertCurrent();
        if (targetDeviceId !== original.id && !devicePeers?.hasActiveRelation(original.id, targetDeviceId)) {
          throw new ConnectError("The selected computer no longer permits device control.", Code.PermissionDenied);
        }
      }
    };
    try { assertCurrent(); const result = await action(piReleases, { signal, assertCurrent }); assertCurrent(); return result; }
    catch (error) {
      if (error instanceof ConnectError) throw error;
      if (signal.aborted) throw new ConnectError("The Pi version request was cancelled.", Code.Canceled);
      throw new ConnectError("The Pi version request failed on this node.", Code.Unavailable);
    } finally { stop(); }
  }
  return {
    getPiReleaseState: (request, context) => withAuthority(context, request.targetDeviceId, async manager =>
      create(GetPiReleaseStateResponseSchema, { ...await manager.state(), $typeName: undefined })),
    checkPiReleases: (request, context) => withAuthority(context, request.targetDeviceId, (manager, authority) => manager.check(authority)),
    selectPiRelease: (request, context) => withAuthority(context, request.targetDeviceId, async (manager, authority) =>
      create(SelectPiReleaseResponseSchema, { ...await manager.select(request.version, request.expectedSelectionRevision, authority), $typeName: undefined }))
  };
}
