import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import type { AppDefaultModelCoordinator } from "./app-default-model.js";
import type { ConnectionManager } from "./connection-manager.js";
import type { RendererSettingsCoordinator } from "./renderer-settings.js";

function route(value: contract.AppDefaultModelRoute | undefined): contract.AppDefaultModelRouteValue | undefined {
  if (value === undefined) return undefined;
  if ([value.backendId, value.providerId, value.modelId].some(part => !part.trim() || part !== part.trim() || part.length > 512 || /[\u0000-\u001f\u007f]/u.test(part))
    || value.effort.length > 64 || /[\u0000-\u001f\u007f]/u.test(value.effort)) throw new ConnectError("Invalid UI model route.", Code.InvalidArgument);
  return { backendId: value.backendId, providerId: value.providerId, modelId: value.modelId, effort: value.effort, fastMode: contract.decodeModelSpeed(value) };
}
export function createAppDefaultModelConnectService(defaults: AppDefaultModelCoordinator | undefined, connections: ConnectionManager,
  rendererSettings?: RendererSettingsCoordinator): ServiceImpl<typeof contract.AppDefaultModelService> {
  const owner = () => { if (!defaults) throw new ConnectError("The application default-model bridge is unavailable.", Code.Unavailable); return defaults; };
  return {
    watchAppDefaultModel: async function* (request, context) {
      const connection = connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
      const messages: { ready: boolean; requestId: string }[] = [];
      let wake: (() => void) | undefined, closed = context.signal.aborted;
      const close = () => { closed = true; wake?.(); };
      const stopRevocation = connections.onRevoked(connection.id, close);
      context.signal.addEventListener("abort", close, { once: true });
      let stop = () => {};
      let document: ReturnType<RendererSettingsCoordinator["watchDocument"]>;
      try {
        stop = owner().watch(connection.id, request.uiOwnerId, message => { messages.push(message); wake?.(); },
          () => connections.fence(connection), () => context.signal.throwIfAborted(),
          { preferLocal: connections.isLocalDesktopHostConnection(connection) });
        // Settings authority belongs to this document even when another
        // connection owns the model mirror. Never transfer an existing review.
        if (request.rendererDocumentId) {
          document = rendererSettings?.watchDocument(connection, request.rendererDocumentId, context.signal, () => wake?.());
        }
        while (!closed) {
          const message = messages.shift();
          const rendererRequestId = message ? undefined : document?.next();
          if (message || rendererRequestId) {
            connections.fence(connection);
            yield create(contract.WatchAppDefaultModelResponseSchema, message ?? { rendererRequestId });
            continue;
          }
          await new Promise<void>(resolve => { wake = resolve; });
          wake = undefined;
        }
      } finally { document?.stop(); stop(); stopRevocation(); context.signal.removeEventListener("abort", close); }
    },
    syncAppDefaultModel: (request, context) => {
      const connection = connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
      context.signal.throwIfAborted();
      return create(contract.SyncAppDefaultModelResponseSchema, { accepted: owner().sync(connection.id, request.uiOwnerId, route(request.current),
        request.hiddenRouteIds, request.tuning.map(value => route(value)!), request.confirmedRequestId, request.visibleRouteIds) });
    },
    claimAppDefaultModel: (request, context) => {
      const connection = connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
      context.signal.throwIfAborted(); const result = owner().claim(connection.id, request.uiOwnerId, request.requestId);
      return create(contract.ClaimAppDefaultModelResponseSchema, { remainingMs: result.remainingMs,
        ...(result.expected === undefined ? {} : { expected: { ...result.expected, ...contract.encodeModelSpeed(result.expected.fastMode) } }),
        requested: { ...result.requested, ...contract.encodeModelSpeed(result.requested.fastMode) } });
    },
    getAppDefaultModel: (_request, context) => {
      const connection = connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
      context.signal.throwIfAborted();
      connections.fence(connection);
      const snapshot = owner().readSnapshot();
      return create(contract.GetAppDefaultModelResponseSchema, {
        ...(snapshot.current === undefined ? {} : { current: { ...snapshot.current, ...contract.encodeModelSpeed(snapshot.current.fastMode) } }),
        hasLiveOwner: snapshot.hasLiveOwner
      });
    },
    requestAppDefaultModel: async (request, context) => {
      const connection = connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
      context.signal.throwIfAborted();
      connections.fence(connection);
      const requested = route(request.requested);
      if (requested === undefined) throw new ConnectError("A requested application default model is required.", Code.InvalidArgument);
      const sessionId = request.sessionId.trim() || undefined;
      if (sessionId !== undefined) {
        try { owner().store.getSession(sessionId); } catch {
          throw new ConnectError("The requested session is unavailable.", Code.NotFound);
        }
      }
      const result = await owner().select({
        ...(sessionId === undefined ? {} : { sessionId }),
        id: contract.appDefaultModelRouteId(requested),
        effort: requested.effort,
        fastMode: requested.fastMode,
        assertCaller: () => connections.fence(connection),
        signal: context.signal
      });
      return create(contract.RequestAppDefaultModelResponseSchema, {
        current: { ...result.current, ...contract.encodeModelSpeed(result.current.fastMode) }
      });
    }
  };
}
