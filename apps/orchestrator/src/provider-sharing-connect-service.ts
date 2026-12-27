import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import type { ConnectionManager } from "./connection-manager.js";
import { providerSharingPublicError, type ProviderSharingHost } from "./provider-sharing-host.js";
import type { ProviderSharingHome, ProviderSharingHomeAuthority } from "./provider-sharing-home.js";

export interface ProviderSharingConnectOptions {
  readonly host: ProviderSharingHost; readonly home: ProviderSharingHome; readonly connections: ConnectionManager;
}
/** Management is owned by this Home. Foreign Provider bearers cannot become
 * Connections, task guests, Device peers, or management authorities. */
export function createProviderSharingConnectService(options: ProviderSharingConnectOptions): ServiceImpl<typeof contract.ProviderSharingService> {
  const owner = async <T>(context: HandlerContext, work: (authority: ProviderSharingHomeAuthority) => Promise<T> | T, desktopOnly = false): Promise<T> => {
    let stop: (() => void) | undefined;
    try {
      const connection = options.connections.authenticate(context.requestHeader.get("authorization") ?? undefined);
      const revoked = new AbortController(); stop = options.connections.onRevoked(connection.id, () => revoked.abort());
      const signal = AbortSignal.any([context.signal, revoked.signal]);
      const authority: ProviderSharingHomeAuthority = { deviceId: connection.deviceId, signal,
        assertCurrent: () => {
          signal.throwIfAborted();
          if (desktopOnly) options.connections.authenticateDesktopHost(connection, context.requestHeader.get(DESKTOP_HOST_AUTHORIZATION_HEADER) ?? undefined);
          else options.connections.fence(connection);
        } };
      authority.assertCurrent(); const result = await work(authority); authority.assertCurrent(); return result;
    } catch (error) { if (context.signal.aborted) throw new ConnectError("Provider sharing request was cancelled.", Code.Canceled); return providerSharingPublicError(error); }
    finally { stop?.(); }
  };
  const list = () => ({ supportsOwnerTokenLimits: true, owned: [...options.host.list()], received: [...options.home.received()], intents: [...options.home.intents()] });
  return {
    listProviderShares: (_request, context) => owner(context, list),
    createProviderShareLink: (request, context) => owner(context, () => options.host.issue(request)),
    revokeProviderShareLink: (request, context) => owner(context, () => create(contract.RevokeProviderShareLinkResponseSchema, { share: options.host.revokeLink(request) })),
    decideProviderShareRequest: (request, context) => owner(context, () => create(contract.DecideProviderShareRequestResponseSchema, { share: options.host.decide(request) })),
    setProviderShareMember: (request, context) => owner(context, () => create(contract.SetProviderShareMemberResponseSchema, { share: options.host.member(request) })),
    setProviderShareMemberNote: (request, context) => owner(context, () => create(contract.SetProviderShareMemberNoteResponseSchema, { share: options.host.setMemberNote(request) })),
    getProviderShareOwnerTokenLimit: (request, context) => owner(context, () => options.host.ownerTokenLimit(request)),
    setProviderShareOwnerTokenLimit: (request, context) => owner(context, () => options.host.setOwnerTokenLimit(request)),
    setProviderShareMemberTokenLimit: (request, context) => owner(context, () => create(contract.SetProviderShareMemberTokenLimitResponseSchema, { share: options.host.setMemberTokenLimit(request) })),
    manageReceivedProviderShareNotes: (request, context) => owner(context, authority => options.home.manageReceivedNotes(request, authority), true),
    setProviderShareModelAccess: (request, context) => owner(context, () => create(contract.SetProviderShareModelAccessResponseSchema, { share: options.host.setModelAccess(request) })),
    setProviderShareVisibility: (request, context) => owner(context, () => create(contract.SetProviderShareVisibilityResponseSchema, { share: options.host.setVisibility(request) })),
    getReceivedProviderShareInsights: (request, context) => owner(context, async authority => create(contract.GetReceivedProviderShareInsightsResponseSchema, {
      insights: await options.home.insights(request.joinId, request.includeUsage, authority) })),
    decideProviderReshare: (request, context) => owner(context, () => create(contract.DecideProviderReshareResponseSchema, { share: options.host.decideReshare(request) })),
    previewProviderShare: (request, context) => owner(context, async authority => create(contract.PreviewProviderShareResponseSchema, { preview: await options.home.preview(request.link, authority) })),
    applyProviderShare: (request, context) => owner(context, async authority => create(contract.ApplyProviderShareResponseSchema, { intent: await options.home.apply(request, authority) })),
    refreshProviderSharing: (_request, context) => owner(context, async authority => { await options.home.refresh(authority); await options.host.reconcile(); return list(); }),
    withdrawProviderShare: (request, context) => owner(context, async authority => create(contract.WithdrawProviderShareResponseSchema, { intent: await options.home.withdraw(request.operationId, request.applicationId, authority) })),
    leaveReceivedProviderShare: (request, context) => owner(context, async authority => create(contract.LeaveReceivedProviderShareResponseSchema, { received: await options.home.leave(request.operationId, request.joinId, authority) })),
    setReceivedProviderShareTrust: (request, context) => owner(context, async authority => create(contract.SetReceivedProviderShareTrustResponseSchema, { received: await options.home.setTrustedForCredentials(request.operationId, request.joinId, request.trusted, authority) }))
  };
}
/** The sole public control surface for foreign Provider credentials. The
 * terminal cleanup RPC is deliberately separate from live native authority. */
export function createProviderSharingGuestConnectService(host: ProviderSharingHost): ServiceImpl<typeof contract.ProviderSharingGuestService> {
  const invoke = async <T>(context: HandlerContext, work: () => T | Promise<T>): Promise<T> => {
    try { context.signal.throwIfAborted(); const result = await work(); context.signal.throwIfAborted(); return result; }
    catch (error) { if (context.signal.aborted) throw new ConnectError("Provider sharing request was cancelled.", Code.Canceled); return providerSharingPublicError(error); }
  };
  const authorization = (context: HandlerContext) => context.requestHeader.get("authorization") ?? undefined;
  return {
    inspectProviderShare: (request, context) => invoke(context, () => create(contract.InspectProviderShareResponseSchema, { preview: host.inspect(request.invitation) })),
    submitProviderShareRequest: (request, context) => invoke(context, () => host.submit(request)),
    getProviderShareRequest: (request, context) => invoke(context, () => host.request(request.requestId, authorization(context))),
    withdrawProviderShareRequest: (request, context) => invoke(context, () => host.withdraw(request.operationId, request.requestId, authorization(context))),
    readProviderShare: (request, context) => invoke(context, async () => {
      const generation = request.watchShutdownGeneration;
      if (request.shutdownReceipt !== undefined) {
        host.acknowledgeShutdown(request.shareId, generation, request.shutdownReceipt, authorization(context));
        return create(contract.ReadProviderShareResponseSchema);
      }
      if (generation === undefined) {
        return create(contract.ReadProviderShareResponseSchema, { ...host.read(request.shareId, authorization(context)), supportsShutdownNotice: true });
      }
      const receipt = await host.watchShutdown(request.shareId, generation, authorization(context), context.signal);
      return create(contract.ReadProviderShareResponseSchema, {
        supportsShutdownNotice: true, ...(receipt && { providerShutdownGeneration: generation, shutdownReceipt: receipt })
      });
    }),
    readProviderShareInsights: (request, context) => invoke(context, async () => create(contract.ReadProviderShareInsightsResponseSchema, {
      insights: await host.readInsights(request, authorization(context), context.signal) })),
    leaveProviderShare: (request, context) => invoke(context, () => host.leave(request.operationId, request.shareId, authorization(context))),
    getProviderShareLeaveReceipt: (request, context) => invoke(context, () => host.leaveReceipt(request.operationId, request.shareId, authorization(context))),
    syncProviderReshares: (request, context) => invoke(context, () => host.sync(request, context)),
    closeProviderShareRun: (request, context) => invoke(context, async () => { await host.closeRun(request.runId, authorization(context)); return create(contract.CloseProviderShareRunResponseSchema); })
  };
}
