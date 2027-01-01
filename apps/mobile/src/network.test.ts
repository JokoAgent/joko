import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { GetTaskModelGroupSwitchRequestSchema, GetTaskModelGroupSwitchResponseSchema } from "@joko/contracts";
import { ProbeTargetWorktreeRequestSchema, ProbeTargetWorktreeResponseSchema, WorktreeEligibility } from "@joko/contracts";
import { GetTargetWorktreeBranchStatusRequestSchema, GetTargetWorktreeBranchStatusResponseSchema, SyncTargetWorktreeBranchRequestSchema,
  SyncTargetWorktreeBranchResponseSchema, GetWorktreeBranchSyncOperationRequestSchema, GetWorktreeBranchSyncOperationResponseSchema } from "@joko/contracts";
import { ListTaskModelGroupsResponseSchema, PreviewTaskModelGroupRequestSchema, PreviewTaskModelGroupResponseSchema } from "@joko/contracts";
import { mobileTaskModelGroupChoice } from "./mobile-task-model-groups";
import { EventCursorSchema, GetProviderUsageRequestSchema, GetProviderUsageResponseSchema, GetUsageHistoryRequestSchema, GetUsageHistoryResponseSchema, JOKO_API_VERSION,
  StreamEventsRequestSchema, StreamEventsResponseSchema, UnregisterMobilePushRequestSchema, UnregisterMobilePushResponseSchema } from "@joko/contracts";
import { GetReceivedProviderShareInsightsRequestSchema, GetReceivedProviderShareInsightsResponseSchema, ListProviderSharesResponseSchema } from "@joko/contracts";
import { GetHostedAgentCatalogRequestSchema, GetHostedAgentCatalogResponseSchema, RevokeProviderShareLinkRequestSchema,
  RevokeProviderShareLinkResponseSchema } from "@joko/contracts";
import { ListPartnerTaskOutputsRequestSchema, ListPartnerTaskOutputsResponseSchema,
  PartnerTaskOutputSourceKind, PartnerTaskOutputReadiness, PartnerTaskOutputFileStatus } from "@joko/contracts";
import { createHash } from "node:crypto";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  ArtifactKind,
  DevicePeerRouteIdentitySchema,
  RemoteDesktopHostMuteRequestSchema,
  RemoteDesktopClipboardSyncRequestSchema,
  RemoteDesktopClipboardVersionRequestSchema,
  SetRemoteDesktopClipboardSyncRequestSchema,
  SetRemoteDesktopClipboardSyncResponseSchema,
  GetRemoteDesktopClipboardVersionRequestSchema,
  GetRemoteDesktopClipboardVersionResponseSchema,
  RemoteDesktopClipboardContentRequestSchema,
  RemoteDesktopClipboardContentPasteActionSchema,
  TransferRemoteDesktopClipboardContentRequestSchema,
  TransferRemoteDesktopClipboardContentResponseSchema,
  SetRemoteDesktopHostMuteRequestSchema,
  SetRemoteDesktopHostMuteResponseSchema,
  StopRemoteDesktopRequestSchema,
  StopRemoteDesktopResponseSchema,
  StartRemoteDesktopRequestSchema,
  StartRemoteDesktopResponseSchema,
  RemoteDesktopStartMode,
  RemoteDesktopSystemActionKind,
  PerformRemoteDesktopSystemActionRequestSchema,
  PerformRemoteDesktopSystemActionResponseSchema,
  SetRemoteDesktopViewerDisplayRequestSchema,
  SetRemoteDesktopViewerDisplayResponseSchema,
  RestoreRemoteDesktopViewerDisplayRequestSchema,
  RestoreRemoteDesktopViewerDisplayResponseSchema,
  ArtifactSchema,
  BlobDisposition,
  BlobRefSchema,
  BlobTransferTicketSchema,
  BeginPairingRequestSchema, BeginPairingResponseSchema,
  IssueIrohRelayInvitationRequestSchema, IssueIrohRelayInvitationResponseSchema,
  CompletePairingRequestSchema, CompletePairingResponseSchema,
  ListPartnersRequestSchema, ListPartnersResponseSchema, AcknowledgePartnerReplyRequestSchema, AcknowledgePartnerReplyResponseSchema,
  GetPartnerDirectoryResponseSchema, UpdatePartnerRequestSchema, UpdatePartnerResponseSchema,
  RetryPartnerInitializationRequestSchema, RetryPartnerInitializationResponseSchema,
  ReadPartnerAvatarRequestSchema, ReadPartnerAvatarResponseSchema,
  ReadPartnerWorkingStatusRequestSchema, ReadPartnerWorkingStatusResponseSchema, PartnerWorkingPhase,
  CreatePartnerRequestSchema, CreatePartnerResponseSchema, GetPartnerCreationRequestSchema, GetPartnerCreationResponseSchema,
  RetirePartnerCreationRequestSchema, RetirePartnerCreationResponseSchema,
  DeletePartnerRequestSchema, DeletePartnerResponseSchema, GetPartnerDeletionRequestSchema, GetPartnerDeletionResponseSchema,
  RetryPartnerDeletionRequestSchema, RetryPartnerDeletionResponseSchema, RetirePartnerDeletionRequestSchema, RetirePartnerDeletionResponseSchema,
  PartnerDeletionPhase, PartnerDeletionFailure,
  PermissionMode, type UpdatePartnerRequest,
  ConnectionSchema, ConnectionState, CredentialKind, DeviceKind, DeviceSchema,
  ExtensionCatalogEntrySchema, ExtensionCatalogSource, ExtensionInstallState, ExtensionMainViewIcon,
  ExtensionMainViewSurfaceSchema, ExtensionOwnerSchema, ExtensionResourceOwnerSchema,
  ExtensionLibraryGraceEntrySchema, ExtensionLibraryLocationKind, ExtensionLibraryLocationSchema,
  ExtensionLibraryLocationValidationSchema, ExtensionLibraryOverviewSchema, ExtensionLibraryState,
  ExtensionLibraryTrashEntrySchema, ExtensionLibraryUnavailableReason,
  ExtensionSetupDescriptorSchema, ExtensionSetupState,
  BeginExtensionSetupCredentialUploadRequestSchema, BeginExtensionSetupCredentialUploadResponseSchema,
  OpenExtensionMainViewRequestSchema, OpenExtensionMainViewResponseSchema,
  GetExtensionMainViewSurfaceRequestSchema, GetExtensionMainViewSurfaceResponseSchema,
  CloseExtensionMainViewRequestSchema, CloseExtensionMainViewResponseSchema,
  ExtensionLibrarySessionSchema, OpenExtensionLibraryRequestSchema, OpenExtensionLibraryResponseSchema,
  CallExtensionLibraryRequestSchema, CallExtensionLibraryResponseSchema, CloseExtensionLibraryRequestSchema, CloseExtensionLibraryResponseSchema,
  GetExtensionLibraryOverviewRequestSchema, GetExtensionLibraryOverviewResponseSchema,
  ValidateExtensionLibraryLocationRequestSchema, ValidateExtensionLibraryLocationResponseSchema,
  RelocateExtensionLibraryRequestSchema, RelocateExtensionLibraryResponseSchema,
  RebindExtensionLibraryRequestSchema, RebindExtensionLibraryResponseSchema,
  UnbindExtensionLibraryRequestSchema, UnbindExtensionLibraryResponseSchema,
  RepairExtensionLibraryStateRequestSchema, RepairExtensionLibraryStateResponseSchema,
  RepairExtensionLibraryMetadataRequestSchema, RepairExtensionLibraryMetadataResponseSchema,
  TrashExtensionLibraryRequestSchema, TrashExtensionLibraryResponseSchema,
  ListExtensionLibraryTrashRequestSchema, ListExtensionLibraryTrashResponseSchema,
  RestoreExtensionLibraryTrashRequestSchema, RestoreExtensionLibraryTrashResponseSchema,
  PurgeExtensionLibraryTrashRequestSchema, PurgeExtensionLibraryTrashResponseSchema,
  ListExtensionLibraryGraceRequestSchema, ListExtensionLibraryGraceResponseSchema,
  RollbackExtensionLibraryRequestSchema, RollbackExtensionLibraryResponseSchema,
  GetExtensionRequestSchema, GetExtensionResponseSchema, ListExtensionsRequestSchema, ListExtensionsResponseSchema,
  RevisionSchema,
  GetServerInfoResponseSchema, GetSnapshotRequestSchema, GetSnapshotResponseSchema, SnapshotSchema,
  GetImageThumbnailRequestSchema, GetImageThumbnailResponseSchema, ImageThumbnailUnavailableReason,
  ReadWorkspaceFileRequestSchema, ReadWorkspaceFileResponseSchema,
  ReadWorkspaceHtmlSnapshotRequestSchema, ReadWorkspaceHtmlSnapshotResponseSchema,
  FileKind,
  FilePreviewSchema,
  FileRevisionSchema,
  PendingBlobUploadSchema,
  ResourceKind,
  ScheduleRunHistorySchema,
  ScheduleSchema,
  SessionMessageSearchMatchSchema,
  SessionResourceSchema,
  TextFilePreviewSchema,
  TransferDirection,
  VoiceInputDictionaryEntrySource,
  VoiceInputDictionaryLearningActionType,
  VoiceInputDictionaryLearningConfidence,
  VoiceInputDictionaryTermType,
  VoiceInputDictionarySnapshotSchema,
  GetVoiceInputDictionaryResponseSchema,
  WatchVoiceInputDictionaryReadOnlyResponseSchema,
  ApplyVoiceInputDictionaryLearningResponseSchema,
  ApplyVoiceInputDictionaryLearningRequestSchema,
  WorkspaceEntrySchema,
  WorkspaceChangeSetSchema, WorkspaceRewindPreviewSchema, RewindSafety,
  ListWorkspaceChangeSetsRequestSchema, ListWorkspaceChangeSetsResponseSchema,
  PreviewWorkspaceRewindRequestSchema, PreviewWorkspaceRewindResponseSchema,
  WorkspaceSearchMatchSchema,
  VoiceInputServiceSettingsSchema, VoiceInputTranscriptionProtocol, VoiceInputSaucSettingsSchema, VoiceInputSaucMode, VoiceInputSaucAuthentication,
  GetSettingsResponseSchema, BeginCredentialUploadResponseSchema, BeginCredentialUploadRequestSchema, TestVoiceInputConnectionResponseSchema
} from "@joko/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteDesktopSystemAction } from "@joko/contracts";
import {
  MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES,
  MOBILE_FILE_SHARE_MAXIMUM_BYTES,
  assertMaterializedWorkspaceBlob,
  assertSessionResourceCatalog,
  assertWorkspaceFilePreview,
  authorizeVerifiedBlobDownload,
  collectArtifactPages,
  collectArtifactReferencePages,
  collectSchedulePages,
  collectTargetWorktreeSourcePages,
  collectSessionMessageSearchPages,
  collectWorkspaceDirectoryPages,
  collectWorkspaceChangeSetPages,
  collectWorkspaceSearchPages,
  downloadVerifiedBlob,
  uploadVerifiedBlob,
  validateScheduleHistoryPage,
  mobileVoiceNetworkTesting,
  mobileNetwork,
  type PairedCredential
} from "./network";
import { mobileDeviceNameSource } from "./mobile-device-name";
import { mobilePartnerProfileDraft } from "./mobile-partner-profile";
import { profilePartner, profilePartnerWire } from "./test/mobile-partner-profile";
import { creationSnapshot } from "./test/mobile-partner-creation";
import { mobilePartnerCreationDraft, MobilePartnerCreationRejected } from "./mobile-partner-creation";
import { rememberEndpointTrust, replaceEndpointTrust, trustedEndpointPublicKey } from "@joko/connection-transport";
import { rememberEndpointTransport } from '@joko/connection-transport/trust';
import { mobileNetworkFixtureEndpointPublicKey } from "./test/mobile-network-transport";

vi.mock("@joko/connection-transport", async importOriginal => {
  const { controlledMobileConnectionTransport } = await import("./test/mobile-network-transport");
  return controlledMobileConnectionTransport(await importOriginal<typeof import("@joko/connection-transport")>());
});

beforeEach(() => {
  // Independent wire fixtures reuse this origin with different node IDs. Each
  // starts with its own trusted key; identity conflicts inside a case stay real.
  replaceEndpointTrust({ origin: "https://node.example", endpointPublicKey: mobileNetworkFixtureEndpointPublicKey });
});

it("reports decoded Owner stream readiness and preserves the original event cursor", async () => {
  const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile",
    serverId: "server", deviceId: "phone", connectionId: "connection", origin: "https://node.example",
    displayName: "Phone", authKey: "owner-key" };
  const after = create(EventCursorSchema, { generation: 7n, sequence: 10n, opaqueToken: "cursor-10" });
  let responseStream!: ReadableStreamDefaultController<Uint8Array>;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    expect(request.headers.get("authorization")).toBe("Bearer owner-key");
    expect(new URL(request.url).pathname).toBe("/joko.v1.EventService/StreamEvents");
    expect(fromBinary(StreamEventsRequestSchema, new Uint8Array(await request.arrayBuffer()).subarray(5)))
      .toMatchObject({ scope: { kind: { case: "owner" } }, afterCursor: after });
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      responseStream = controller;
      request.signal.addEventListener("abort", () => controller.error(request.signal.reason), { once: true });
    } }), { headers: { "content-type": "application/connect+proto" } });
  });
  const abort = new AbortController(), onReady = vi.fn();
  const stream = mobileNetwork.streamOwner(credential, after, abort.signal, onReady)[Symbol.asyncIterator]();
  const first = stream.next();
  void first.catch(() => undefined);
  try {
    await vi.waitFor(() => expect(responseStream).toBeDefined());
    expect(onReady).not.toHaveBeenCalled();
    responseStream.enqueue(new Uint8Array(5));
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledOnce());
    const message = create(StreamEventsResponseSchema, { event: {
      eventId: "first-event", cursor: { generation: 7n, sequence: 11n, opaqueToken: "cursor-11" }
    } });
    const bytes = toBinary(StreamEventsResponseSchema, message);
    const frame = new Uint8Array(5 + bytes.byteLength);
    new DataView(frame.buffer).setUint32(1, bytes.byteLength);
    frame.set(bytes, 5);
    responseStream.enqueue(frame);
    await expect(first).resolves.toEqual({ done: false, value: message.event });
  } finally {
    abort.abort();
    await stream.return?.().catch(() => undefined);
    fetch.mockRestore();
  }
});

describe("Mobile account usage network", () => {
  it("requests seven days only for automatic usage on the authorized computer", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", serverId: "server",
      deviceId: "phone", connectionId: "home", origin: "https://node.example", displayName: "Node", authKey: "fixture-only" };
    const calls: number[] = [];
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toBe("https://node.example/joko.v1.BackendService/GetUsageHistory");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-only");
      const request = fromBinary(GetUsageHistoryRequestSchema, new Uint8Array(init?.body as Uint8Array));
      calls.push(request.days);
      return new Response(toBinary(GetUsageHistoryResponseSchema, create(GetUsageHistoryResponseSchema, { history: {} })),
        { headers: { "content-type": "application/proto" } });
    });
    try {
      const signal = new AbortController().signal;
      await mobileNetwork.getHomeUsage!(credential, signal);
      await mobileNetwork.getHomeUsage!(credential, signal, 7);
      expect(calls).toEqual([1, 7]);
    } finally { fetcher.mockRestore(); }
  });
  it("opts into plugin group continuation only for the authenticated task generation and failed run", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", serverId: "server", deviceId: "phone", connectionId: "connection",
      origin: "https://node.example", displayName: "Node", authKey: "fixture-only" };
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toBe("https://node.example/joko.v1.ProviderGroupService/GetTaskModelGroupSwitch");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-only");
      expect(fromBinary(GetTaskModelGroupSwitchRequestSchema, new Uint8Array(init?.body as Uint8Array))).toMatchObject({
        sessionId: "task", sessionGeneration: 8n, failedRunId: "failed", supportsPluginContinuation: true
      });
      return new Response(toBinary(GetTaskModelGroupSwitchResponseSchema, create(GetTaskModelGroupSwitchResponseSchema, {
        offer: { pluginFromMemberKey: "from", selected: { source: { sourceKey: "to" } } }
      })), { headers: { "content-type": "application/proto" } });
    });
    try {
      const request = new AbortController();
      await expect(mobileNetwork.getTaskPluginContinuation!(credential, "task", 8n, "failed", request.signal))
        .resolves.toMatchObject({ pluginFromMemberKey: "from", selected: { source: { sourceKey: "to" } } });
      request.abort();
      await expect(mobileNetwork.getTaskPluginContinuation!(credential, "task", 8n, "failed", request.signal)).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledOnce();
    } finally { fetcher.mockRestore(); }
  });

  it("reads the exact generated Backend Provider route and rejects foreign account snapshots", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", serverId: "server", deviceId: "phone", connectionId: "connection",
      origin: "https://node.example", displayName: "Node", authKey: "fixture-only" };
    const response = create(GetProviderUsageResponseSchema, { accountUsage: { providerId: "provider", primaryWindow: { usedPercent: 80 },
      modelWindows: [{ modelId: "model", displayName: "Model", window: { usedPercent: 90 } }] } });
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toBe("https://node.example/joko.v1.BackendService/GetProviderUsage");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-only");
      expect(fromBinary(GetProviderUsageRequestSchema, new Uint8Array(init?.body as Uint8Array))).toMatchObject({ backendId: "backend", providerId: "provider" });
      return new Response(toBinary(GetProviderUsageResponseSchema, response), { headers: { "content-type": "application/proto" } });
    });
    try {
      await expect(mobileNetwork.getProviderUsage!(credential, "backend", "provider")).resolves.toMatchObject({ providerId: "provider",
        modelWindows: [{ modelId: "model", window: { usedPercent: 90 } }] });
      response.accountUsage!.providerId = "foreign";
      await expect(mobileNetwork.getProviderUsage!(credential, "backend", "provider")).rejects.toThrow(/Provider changed/u);
      const aborted = new AbortController(); aborted.abort();
      await expect(mobileNetwork.getProviderUsage!(credential, "backend", "provider", aborted.signal)).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { fetcher.mockRestore(); }
  });

  it("routes provider share management to the paired owner and retires the captured transport", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", serverId: "server",
      deviceId: "phone", connectionId: "home", origin: "https://node.example", displayName: "Node", authKey: "fixture-only" };
    const owner = new AbortController(), signal = new AbortController().signal;
    const check = vi.fn(() => owner.signal.throwIfAborted());
    const input = { operationId: "one", shareId: "my-share", linkId: "unused" };
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-only");
      const { origin, pathname } = new URL(String(url));
      expect(origin).toBe(credential.origin);
      const headers = { "content-type": "application/proto" };
      const body = new Uint8Array(init?.body as Uint8Array);
      if (pathname === "/joko.v1.HostedAgentService/GetHostedAgentCatalog") {
        expect(fromBinary(GetHostedAgentCatalogRequestSchema, body).format).toBe(1);
        return new Response(toBinary(GetHostedAgentCatalogResponseSchema, create(GetHostedAgentCatalogResponseSchema, { format: 1 })), { headers });
      }
      expect(pathname).toBe("/joko.v1.ProviderSharingService/RevokeProviderShareLink");
      expect(fromBinary(RevokeProviderShareLinkRequestSchema, body)).toMatchObject(input);
      return new Response(toBinary(RevokeProviderShareLinkResponseSchema, create(RevokeProviderShareLinkResponseSchema,
        { share: { shareId: "my-share" } })), { headers });
    });
    try {
      const api = mobileNetwork.providerSharingOwner!(credential, check, owner.signal);
      expect((await api.catalog(signal)).format).toBe(1);
      expect((await api.revokeLink(input, signal)).share?.shareId).toBe("my-share");
      owner.abort();
      await expect(api.catalog(signal)).rejects.toThrow();
      await expect(api.revokeLink(input, signal)).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { fetcher.mockRestore(); }
  });

  it("routes shared quota through the original paired computer and requests no usage history", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", serverId: "server", deviceId: "phone",
      connectionId: "connection", origin: "https://node.example", displayName: "Node", authKey: "fixture-only" };
    const list = create(ListProviderSharesResponseSchema, { received: [{ joinId: "original-join", hostOrigin: "https://share.example" }] });
    const quota = create(GetReceivedProviderShareInsightsResponseSchema, { insights: { quotaStatus: "ready", visibility: { quota: true } } });
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-only");
      const { origin, pathname } = new URL(String(input));
      expect(origin).toBe(credential.origin);
      const headers = { "content-type": "application/proto" };
      if (pathname === "/joko.v1.ProviderSharingService/ListProviderShares") {
        return new Response(toBinary(ListProviderSharesResponseSchema, list), { headers });
      }
      expect(pathname).toBe("/joko.v1.ProviderSharingService/GetReceivedProviderShareInsights");
      expect(fromBinary(GetReceivedProviderShareInsightsRequestSchema, new Uint8Array(init?.body as Uint8Array)))
        .toMatchObject({ joinId: "original-join", includeUsage: false });
      return new Response(toBinary(GetReceivedProviderShareInsightsResponseSchema, quota), { headers });
    });
    try {
      const controller = new AbortController();
      const shares = await mobileNetwork.listReceivedProviderShares!(credential, controller.signal);
      expect(shares).toEqual(list.received);
      await expect(mobileNetwork.getReceivedProviderShareQuota!(credential, shares[0]!.joinId, controller.signal)).resolves.toEqual(quota.insights);
      controller.abort();
      await expect(mobileNetwork.getReceivedProviderShareQuota!(credential, shares[0]!.joinId, controller.signal)).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { fetcher.mockRestore(); }
  });
});

describe("Mobile push retirement network", () => {
  it.each(["https://push-retire-cold.example", "http://192.168.50.44:4318"])(
    "checks the original pinned %s identity before presenting its exact ticket", async origin => {
      const ticket = { serverId: "original-node", registrationId: "original-registration", secret: "s".repeat(43) };
      const route = { kind: "pinned", endpointPublicKey: mobileNetworkFixtureEndpointPublicKey } as const;
      const requests: string[] = [];
      let reportedServerId = "different-node";
      const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        expect(url.origin).toBe(origin);
        expect(request.headers.has("authorization")).toBe(false);
        requests.push(url.pathname);
        const headers = { "content-type": "application/proto" };
        if (url.pathname === "/joko.v1.ConnectionService/GetServerInfo") {
          expect(new Uint8Array(await request.arrayBuffer())).toHaveLength(0);
          return new Response(toBinary(GetServerInfoResponseSchema, create(GetServerInfoResponseSchema,
            { server: { serverId: reportedServerId, apiVersion: JOKO_API_VERSION } })), { headers });
        }
        expect(url.pathname).toBe("/joko.v1.ConnectionService/UnregisterMobilePush");
        expect(fromBinary(UnregisterMobilePushRequestSchema, new Uint8Array(await request.arrayBuffer()))).toMatchObject({
          serverId: ticket.serverId, registrationId: ticket.registrationId, revocationSecret: ticket.secret
        });
        return new Response(toBinary(UnregisterMobilePushResponseSchema, create(UnregisterMobilePushResponseSchema)), { headers });
      });
      try {
        expect(trustedEndpointPublicKey(origin)).toBeUndefined();
        await expect(mobileNetwork.unregisterMobilePush(origin, route, ticket)).rejects.toThrow(/security check/u);
        expect(requests).toEqual(["/joko.v1.ConnectionService/GetServerInfo"]);
        reportedServerId = ticket.serverId;
        await mobileNetwork.unregisterMobilePush(origin, route, ticket);
        expect(requests.slice(1)).toEqual(["/joko.v1.ConnectionService/GetServerInfo", "/joko.v1.ConnectionService/UnregisterMobilePush"]);
        expect(trustedEndpointPublicKey(origin)).toBeUndefined();
      } finally { fetcher.mockRestore(); }
    }
  );

  it("keeps a conflicting retained pin from reaching the transport", async () => {
    const origin = "https://push-retire-conflict.example";
    rememberEndpointTrust({ origin, endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, serverId: "current-node" });
    const fetcher = vi.spyOn(globalThis, "fetch");
    try {
      await expect(mobileNetwork.unregisterMobilePush(origin, { kind: "pinned", endpointPublicKey: `ed25519:${"f".repeat(64)}` },
        { serverId: "previous-node", registrationId: "old-registration", secret: "s".repeat(43) })).rejects.toThrow(/security check/u);
      expect(fetcher).not.toHaveBeenCalled();
      expect(trustedEndpointPublicKey(origin)).toBe(mobileNetworkFixtureEndpointPublicKey);
    } finally { fetcher.mockRestore(); }
  });
});

describe('mobile recipient relay pairing', () => {
  it.each(['valid', 'wrong-node', 'expired'] as const)('checks the B-only relay receipt before issuing a pairing code for %s', async mode => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: 'relay-profile', serverId: 'server', deviceId: 'phone', connectionId: 'connection', origin: 'https://node.example', displayName: 'Node', authKey: 'owner-key', transportKind: 'iroh' };
    const selected = { kind: 'iroh' as const, endpointId: 'b'.repeat(64), ticket: 'A-iroh-private-ticket', clientKey: 'c'.repeat(64), clientEndpointId: 'd'.repeat(64), relayUrls: ['https://relay.example'], relayToken: 'A-only-lease', relayTokenExpiresAt: Date.now() + 3600000 };
    rememberEndpointTransport(credential.origin, credential.endpointPublicKey!, selected);
    const request = { requestId: '00000000-0000-4000-8000-000000000001', recipientEndpointId: 'e'.repeat(64) };
    const checkpoint = vi.fn(async () => undefined), paths: string[] = [];
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname; paths.push(path);
      const headers = { 'content-type': 'application/proto' };
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer owner-key');
      if (path.endsWith('/GetServerInfo')) return new Response(toBinary(GetServerInfoResponseSchema, create(GetServerInfoResponseSchema, { server: { serverId: credential.serverId, endpointPublicKey: credential.endpointPublicKey } })), { headers });
      if (path.endsWith('/IssueIrohRelayInvitation')) {
        expect(fromBinary(IssueIrohRelayInvitationRequestSchema, new Uint8Array(init?.body as Uint8Array))).toMatchObject({ ...request, nodeEndpointId: selected.endpointId });
        return new Response(toBinary(IssueIrohRelayInvitationResponseSchema, create(IssueIrohRelayInvitationResponseSchema, { invitation: {
          ...request, nodeEndpointId: mode === 'wrong-node' ? 'f'.repeat(64) : selected.endpointId,
          origin: credential.origin, serverId: credential.serverId, endpointPublicKey: credential.endpointPublicKey,
          ticket: 'B-iroh-private-ticket', relayUrls: ['https://relay.example'], relayToken: 'B-only-lease', expiresAt: { seconds: BigInt(Math.floor(Date.now() / 1000) + (mode === 'expired' ? -60 : 3600)) }
        } })), { headers });
      }
      expect(path).toBe('/joko.v1.ConnectionService/BeginPairing'); expect(checkpoint).toHaveBeenCalledOnce();
      return new Response(toBinary(BeginPairingResponseSchema, create(BeginPairingResponseSchema, { challenge: { challengeId: 'pairing', humanCode: '1234-5678', verificationUri: `${credential.origin}/pair`, expiresAt: { seconds: BigInt(Math.floor(Date.now() / 1000) + 300) } } })), { headers });
    });
    try {
      const authorize = () => mobileNetwork.authorizeNewDevice!(credential, undefined, { irohRelay: request, onIrohRelayLease: checkpoint });
      if (mode === 'valid') {
        const invitation = await authorize();
        expect(invitation.endpointTransport).toMatchObject({ kind: 'iroh', clientEndpointId: request.recipientEndpointId, relayToken: 'B-only-lease' });
        expect(invitation.endpointTransport).not.toHaveProperty('clientKey');
        expect(invitation.trustedInvitation).not.toContain('A-only-lease');
        expect(paths.at(-1)).toContain('/BeginPairing');
      } else {
        await expect(authorize()).rejects.toThrow();
        expect(paths.some(path => path.endsWith('/BeginPairing'))).toBe(false);
        expect(checkpoint).toHaveBeenCalledTimes(mode === 'expired' ? 1 : 0);
      }
    } finally { fetcher.mockRestore(); }
  });
});

describe("Partner task output network", () => {
  it("uses the authenticated generated metadata RPC and rejects wrong owner, malformed paths and aborted reads", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", serverId: "server", deviceId: "phone",
      connectionId: "connection", origin: "https://node.example", displayName: "Node", authKey: "fixture-only" };
    const value = create(ListPartnerTaskOutputsResponseSchema, { partnerId: "partner-a", outputs: [{
      sourceKind: PartnerTaskOutputSourceKind.DELEGATION, sourceId: "delegation-a", parentSessionId: "parent",
      sessionId: "child", execution: 1n, runIds: ["run"], sourceRevision: { value: 2n }, title: "Output",
      readiness: PartnerTaskOutputReadiness.READY, files: [{ path: "report.md", status: PartnerTaskOutputFileStatus.ADDED }]
    }] });
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toBe("https://node.example/joko.v1.PartnerService/ListPartnerTaskOutputs");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-only");
      expect(fromBinary(ListPartnerTaskOutputsRequestSchema, new Uint8Array(init?.body as Uint8Array)).partnerId).toBe("partner-a");
      return new Response(toBinary(ListPartnerTaskOutputsResponseSchema, value), { headers: { "content-type": "application/proto" } });
    });
    try {
      await expect(mobileNetwork.listPartnerTaskOutputs!(credential, "partner-a")).resolves.toMatchObject({
        partnerId: "partner-a", rows: [{ kind: "delegation", runIds: ["run"], files: [{ path: "report.md", status: "added" }] }] });
      await expect(mobileNetwork.listPartnerTaskOutputs!(credential, "../invalid")).rejects.toThrow(/valid Partner/u);
      const aborted = new AbortController(); aborted.abort();
      await expect(mobileNetwork.listPartnerTaskOutputs!(credential, "partner-a", aborted.signal)).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledOnce();
      value.partnerId = "partner-b";
      await expect(mobileNetwork.listPartnerTaskOutputs!(credential, "partner-a")).rejects.toThrow(/metadata/u);
      value.partnerId = "partner-a"; value.outputs[0]!.files[0]!.path = "../secret";
      await expect(mobileNetwork.listPartnerTaskOutputs!(credential, "partner-a")).rejects.toThrow(/metadata/u);
      value.outputs[0]!.files[0]!.path = "report.md";
      const late = new AbortController(); fetcher.mockImplementationOnce(async () => { late.abort();
        return new Response(toBinary(ListPartnerTaskOutputsResponseSchema, value), { headers: { "content-type": "application/proto" } }); });
      await expect(mobileNetwork.listPartnerTaskOutputs!(credential, "partner-a", late.signal)).rejects.toThrow();
    } finally { fetcher.mockRestore(); }
  });
});

describe("Mobile Remote Desktop system action network", () => {
  it("binds a settings link to the current control and requires the exact settings page and same peer receipt", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", serverId: "server", deviceId: "phone",
      connectionId: "connection", origin: "https://node.example", displayName: "Node", authKey: "fixture-only" };
    const peer = create(DevicePeerRouteIdentitySchema, { targetDeviceId: "desktop", relationId: "relation",
      targetDeviceRevision: { value: 1n }, relationRevision: { value: 0n }, routeGeneration: 2n });
    const settingsLink = "joko://settings-link/providers?device=server";
    const action = RemoteDesktopSystemActionKind.OPEN_SETTINGS;
    const open = (link = settingsLink) => mobileNetwork.openRemoteDesktopSettings!(credential, peer, "lease", 5n, link);
    let wrongPage = false, wrongPeer = false;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new URL(String(input)).pathname).toBe("/joko.v1.RemoteDesktopService/PerformRemoteDesktopSystemAction");
      const request = fromBinary(PerformRemoteDesktopSystemActionRequestSchema, new Uint8Array(init?.body as Uint8Array));
      expect(request).toMatchObject({ peer, request: { leaseId: "lease", controlGeneration: 5n, action, settingsLink } });
      return new Response(toBinary(PerformRemoteDesktopSystemActionResponseSchema, create(PerformRemoteDesktopSystemActionResponseSchema, {
        peer: wrongPeer ? { ...peer, routeGeneration: 3n } : peer,
        result: { action, settingsLink: wrongPage ? settingsLink.replace("providers", "general") : settingsLink }
      })), { headers: { "content-type": "application/proto" } });
    });
    try {
      await expect(open(settingsLink + "&action=reset")).rejects.toThrow("valid settings link");
      expect(fetcher).not.toHaveBeenCalled();
      await expect(open()).resolves.toBe(settingsLink);
      wrongPage = true;
      await expect(open()).rejects.toThrow("not confirmed");
      wrongPage = false; wrongPeer = true;
      await expect(open()).rejects.toThrow("route");
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally { fetcher.mockRestore(); }
  });
  it("maps exactly three actions through generated RPC and validates control, route and matching receipts", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", serverId: "server", deviceId: "phone",
      connectionId: "connection", origin: "https://node.example", displayName: "Node", authKey: "fixture-only" };
    const peer = create(DevicePeerRouteIdentitySchema, { targetDeviceId: "desktop", relationId: "relation",
      targetDeviceRevision: { value: 1n }, relationRevision: { value: 0n }, routeGeneration: 2n });
    let mismatchRoute = false, mismatchAction = false;
    const expected = { workspaceLeft: RemoteDesktopSystemActionKind.WORKSPACE_LEFT,
      workspaceRight: RemoteDesktopSystemActionKind.WORKSPACE_RIGHT, systemMenu: RemoteDesktopSystemActionKind.SYSTEM_MENU };
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new URL(String(input)).pathname).toBe("/joko.v1.RemoteDesktopService/PerformRemoteDesktopSystemAction");
      const request = fromBinary(PerformRemoteDesktopSystemActionRequestSchema, new Uint8Array(init?.body as Uint8Array));
      expect(request).toMatchObject({ peer, request: { leaseId: "lease", controlGeneration: 5n } });
      return new Response(toBinary(PerformRemoteDesktopSystemActionResponseSchema,
        create(PerformRemoteDesktopSystemActionResponseSchema, { peer: mismatchRoute ? { ...peer, routeGeneration: 3n } : peer,
          result: { action: mismatchAction ? RemoteDesktopSystemActionKind.UNSPECIFIED : request.request!.action } })),
      { headers: { "content-type": "application/proto" } });
    });
    try {
      for (const action of Object.keys(expected) as RemoteDesktopSystemAction[]) {
        await expect(mobileNetwork.performRemoteDesktopSystemAction!(credential, peer, "lease", 5n, action)).resolves.toBe(action);
        const sent = fromBinary(PerformRemoteDesktopSystemActionRequestSchema, new Uint8Array(fetcher.mock.calls.at(-1)?.[1]?.body as Uint8Array));
        expect(sent.request?.action).toBe(expected[action]);
      }
      await expect(mobileNetwork.performRemoteDesktopSystemAction!(credential, peer, "lease", 0n, "systemMenu")).rejects.toThrow("authority");
      await expect(mobileNetwork.performRemoteDesktopSystemAction!(credential, peer, "lease", 5n, "other" as RemoteDesktopSystemAction)).rejects.toThrow("invalid");
      expect(fetcher).toHaveBeenCalledTimes(3);
      mismatchRoute = true;
      await expect(mobileNetwork.performRemoteDesktopSystemAction!(credential, peer, "lease", 5n, "workspaceLeft")).rejects.toThrow("route");
      mismatchRoute = false; mismatchAction = true;
      await expect(mobileNetwork.performRemoteDesktopSystemAction!(credential, peer, "lease", 5n, "systemMenu")).rejects.toThrow("invalid Remote Desktop system action result");
    } finally { fetcher.mockRestore(); }
  });
});

describe("Mobile Remote Desktop viewer display network", () => {
  const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", serverId: "server", deviceId: "phone",
    connectionId: "connection", origin: "https://node.example", displayName: "Node", authKey: "fixture-only" };
  const peer = create(DevicePeerRouteIdentitySchema, { targetDeviceId: "desktop", relationId: "relation",
    targetDeviceRevision: { value: 1n }, relationRevision: { value: 0n }, routeGeneration: 2n });
  it.each([RemoteDesktopStartMode.NEW, RemoteDesktopStartMode.RESUME])(
    "accepts source-based start %s through generated RPC and rejects mirror or unrelated captures", async mode => {
    let captureDisplayId = "physical";
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new URL(String(input)).pathname).toBe("/joko.v1.RemoteDesktopService/StartRemoteDesktop");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-only");
      expect(fromBinary(StartRemoteDesktopRequestSchema, new Uint8Array(init?.body as Uint8Array)))
        .toMatchObject({ peer, displayId: "physical", mode });
      return new Response(toBinary(StartRemoteDesktopResponseSchema, create(StartRemoteDesktopResponseSchema, {
        peer, lease: { leaseId: "restored-resume", controlling: false, controlGeneration: 4n,
          display: { displayId: captureDisplayId, name: "Display", width: 1920, height: 1080 } }
      })), { headers: { "content-type": "application/proto" } });
    });
    try {
      await expect(mobileNetwork.startRemoteDesktop!(credential, peer, "physical", mode))
        .resolves.toMatchObject({ leaseId: "restored-resume", controlling: false, controlGeneration: 4n,
          display: { displayId: "physical" } });
      for (const invalidCapture of ["mirror", "unrelated"]) {
        captureDisplayId = invalidCapture;
        await expect(mobileNetwork.startRemoteDesktop!(credential, peer, "physical", mode))
          .rejects.toThrow("invalid Remote Desktop lease");
      }
    } finally { fetcher.mockRestore(); }
    }
  );
  it("sends exact fit and restore authority through generated RPC and rejects a mismatched route", async () => {
    let mismatch = false;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      const body = new Uint8Array(init?.body as Uint8Array);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-only");
      const lease = { leaseId: "lease", controlling: false, controlGeneration: 4n,
        display: { displayId: "mirror", name: "Display", width: 800, height: 1200 } };
      if (path.endsWith("/SetRemoteDesktopViewerDisplay")) {
        expect(fromBinary(SetRemoteDesktopViewerDisplayRequestSchema, body)).toMatchObject({ peer,
          leaseId: "lease", controlGeneration: 3n, width: 800, height: 1200 });
        return new Response(toBinary(SetRemoteDesktopViewerDisplayResponseSchema,
          create(SetRemoteDesktopViewerDisplayResponseSchema, { peer: mismatch ? { ...peer, routeGeneration: 3n } : peer, result: { lease } })),
        { headers: { "content-type": "application/proto" } });
      }
      expect(path).toBe("/joko.v1.RemoteDesktopService/RestoreRemoteDesktopViewerDisplay");
      expect(fromBinary(RestoreRemoteDesktopViewerDisplayRequestSchema, body)).toMatchObject({ peer, leaseId: "lease", controlGeneration: 5n });
      return new Response(toBinary(RestoreRemoteDesktopViewerDisplayResponseSchema,
        create(RestoreRemoteDesktopViewerDisplayResponseSchema, { peer, result: { lease: { ...lease, controlGeneration: 6n, display: {
          displayId: "physical", name: "Display", width: 1920, height: 1080
        } } } })), { headers: { "content-type": "application/proto" } });
    });
    try {
      await expect(mobileNetwork.setRemoteDesktopViewerDisplay!(credential, peer, "lease", 3n, 800, 1200))
        .resolves.toMatchObject({ lease: { controlling: false, controlGeneration: 4n, display: { displayId: "mirror" } } });
      await expect(mobileNetwork.restoreRemoteDesktopViewerDisplay!(credential, peer, "lease", 5n))
        .resolves.toMatchObject({ lease: { controlGeneration: 6n, display: { displayId: "physical" } } });
      await expect(mobileNetwork.setRemoteDesktopViewerDisplay!(credential, peer, "lease", 3n, 319, 1200)).rejects.toThrow("dimensions");
      await expect(mobileNetwork.restoreRemoteDesktopViewerDisplay!(credential, peer, "lease", 0n)).rejects.toThrow("authority");
      mismatch = true;
      await expect(mobileNetwork.setRemoteDesktopViewerDisplay!(credential, peer, "lease", 3n, 800, 1200)).rejects.toThrow("route");
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally { fetcher.mockRestore(); }
  });
});

describe("Mobile Remote Desktop clipboard sync network", () => {
  const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", serverId: "server", deviceId: "phone",
    connectionId: "connection", origin: "https://node.example", displayName: "Node", authKey: "fixture-only" };
  const peer = create(DevicePeerRouteIdentitySchema, { targetDeviceId: "desktop", relationId: "relation",
    targetDeviceRevision: { value: 1n }, relationRevision: { value: 0n }, routeGeneration: 2n });
  it.each(["19", "a".repeat(64)])("maps exact sync/control generation and opaque version %s through generated RPC", async (version) => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      const body = new Uint8Array(init?.body as Uint8Array);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-only");
      if (path.endsWith("/SetRemoteDesktopClipboardSync")) {
        expect(fromBinary(SetRemoteDesktopClipboardSyncRequestSchema, body)).toMatchObject({ peer,
          request: { leaseId: "lease", controlGeneration: 3n, enabled: true } });
        return new Response(toBinary(SetRemoteDesktopClipboardSyncResponseSchema,
          create(SetRemoteDesktopClipboardSyncResponseSchema, { peer, result: { enabled: true, syncGeneration: 7n } })),
        { headers: { "content-type": "application/proto" } });
      }
      if (path.endsWith("/GetRemoteDesktopClipboardVersion")) {
        expect(fromBinary(GetRemoteDesktopClipboardVersionRequestSchema, body)).toMatchObject({ peer,
          request: { leaseId: "lease", controlGeneration: 3n, syncGeneration: 7n } });
        return new Response(toBinary(GetRemoteDesktopClipboardVersionResponseSchema,
          create(GetRemoteDesktopClipboardVersionResponseSchema, { peer, result: { version } })),
        { headers: { "content-type": "application/proto" } });
      }
      expect(path).toBe("/joko.v1.RemoteDesktopService/TransferRemoteDesktopClipboardContent");
      expect(fromBinary(TransferRemoteDesktopClipboardContentRequestSchema, body)).toMatchObject({ peer,
        transfer: { leaseId: "lease", controlGeneration: 3n, sync: true, version, inline: false,
          syncGeneration: 7n, action: { case: "paste", value: { data: '{"text":"portable"}' } } } });
      return new Response(toBinary(TransferRemoteDesktopClipboardContentResponseSchema,
        create(TransferRemoteDesktopClipboardContentResponseSchema, { peer, result: { version: "20" } })),
      { headers: { "content-type": "application/proto" } });
    });
    try {
      await expect(mobileNetwork.setRemoteDesktopClipboardSync!(credential, peer,
        create(RemoteDesktopClipboardSyncRequestSchema, { leaseId: "lease", controlGeneration: 3n, enabled: true })))
        .resolves.toMatchObject({ enabled: true, syncGeneration: 7n });
      await expect(mobileNetwork.getRemoteDesktopClipboardVersion!(credential, peer,
        create(RemoteDesktopClipboardVersionRequestSchema, { leaseId: "lease", controlGeneration: 3n, syncGeneration: 7n })))
        .resolves.toMatchObject({ version });
      await expect(mobileNetwork.transferRemoteDesktopClipboardContent!(credential, peer,
        create(RemoteDesktopClipboardContentRequestSchema, { leaseId: "lease", controlGeneration: 3n,
          sync: true, syncGeneration: 7n, version, action: { case: "paste",
            value: create(RemoteDesktopClipboardContentPasteActionSchema, { data: '{"text":"portable"}' }) } })))
        .resolves.toMatchObject({ version: "20" });
    } finally { fetcher.mockRestore(); }
  });
  it("rejects invalid tokens and missing/mismatched acknowledgements before adopting a sync owner", async () => {
    let mismatch = false, version = "invalid";
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(
      toBinary(GetRemoteDesktopClipboardVersionResponseSchema, create(GetRemoteDesktopClipboardVersionResponseSchema,
        { peer: mismatch ? { ...peer, routeGeneration: 4n } : peer, result: { version } })),
      { headers: { "content-type": "application/proto" } }));
    const request = create(RemoteDesktopClipboardVersionRequestSchema, { leaseId: "lease", controlGeneration: 3n, syncGeneration: 7n });
    try {
      await expect(mobileNetwork.getRemoteDesktopClipboardVersion!(credential, peer, request)).rejects.toThrow("version");
      for (version of ["", "a".repeat(63), "A".repeat(64), "g".repeat(64), "9".repeat(129)]) {
        await expect(mobileNetwork.getRemoteDesktopClipboardVersion!(credential, peer, request)).rejects.toThrow("version");
      }
      mismatch = true;
      await expect(mobileNetwork.getRemoteDesktopClipboardVersion!(credential, peer, request)).rejects.toThrow("route");
      await expect(mobileNetwork.getRemoteDesktopClipboardVersion!(credential, peer, { ...request, syncGeneration: 0n })).rejects.toThrow("request");
      await expect(mobileNetwork.getRemoteDesktopClipboardVersion!(credential, peer, { ...request, controlGeneration: 0n })).rejects.toThrow("request");
      expect(fetcher).toHaveBeenCalledTimes(7);
    } finally { fetcher.mockRestore(); }
  });
});

describe("Mobile Remote Desktop host mute network", () => {
  const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile-1", serverId: "server-1", deviceId: "phone-1",
    connectionId: "connection-1", origin: "https://node.example", displayName: "Node", authKey: "fixture-only" };
  const peer = create(DevicePeerRouteIdentitySchema, { targetDeviceId: "desktop-1", relationId: "relation-1",
    targetDeviceRevision: { value: 1n, etag: "target" }, relationRevision: { value: 0n, etag: "relation" }, routeGeneration: 2n });
  const request = create(RemoteDesktopHostMuteRequestSchema, { leaseId: "lease-1", controlGeneration: 3n, enabled: true });

  it("sends the generated request with exact route and control generation and adopts its result", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new URL(String(input)).pathname).toBe("/joko.v1.RemoteDesktopService/SetRemoteDesktopHostMute");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-only");
      expect(fromBinary(SetRemoteDesktopHostMuteRequestSchema, new Uint8Array(init?.body as Uint8Array)))
        .toMatchObject({ peer, request });
      return new Response(toBinary(SetRemoteDesktopHostMuteResponseSchema,
        create(SetRemoteDesktopHostMuteResponseSchema, { peer, result: { enabled: true } })),
      { headers: { "content-type": "application/proto" } });
    });
    try {
      await expect(mobileNetwork.setRemoteDesktopHostMute!(credential, peer, request)).resolves.toMatchObject({ enabled: true });
    } finally { fetcher.mockRestore(); }
  });

  it("rejects missing or mismatched acknowledgements and invalid control generations", async () => {
    let mismatch = false;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(
      toBinary(SetRemoteDesktopHostMuteResponseSchema, create(SetRemoteDesktopHostMuteResponseSchema, {
        peer: mismatch ? { ...peer, routeGeneration: 4n } : peer,
        ...(mismatch ? { result: { enabled: true } } : {})
      })), { headers: { "content-type": "application/proto" } }));
    try {
      await expect(mobileNetwork.setRemoteDesktopHostMute!(credential, peer, request)).rejects.toThrow("result");
      mismatch = true;
      await expect(mobileNetwork.setRemoteDesktopHostMute!(credential, peer, request)).rejects.toThrow();
      await expect(mobileNetwork.setRemoteDesktopHostMute!(credential, peer, { ...request, controlGeneration: 0n }))
        .rejects.toThrow("request");
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { fetcher.mockRestore(); }
  });
});

describe("Mobile Remote Desktop exit authority network", () => {
  const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", serverId: "server", deviceId: "phone",
    connectionId: "connection", origin: "https://node.example", displayName: "Node", authKey: "fixture-only" };
  const peer = create(DevicePeerRouteIdentitySchema, { targetDeviceId: "desktop", relationId: "relation",
    targetDeviceRevision: { value: 1n }, relationRevision: { value: 0n }, routeGeneration: 1n });
  it("maps exact numeric generations only for explicit lock and verifies the stop peer acknowledgement", async () => {
    let mismatch = false;
    const sent: ReturnType<typeof fromBinary<typeof StopRemoteDesktopRequestSchema>>[] = [];
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new URL(String(input)).pathname).toBe("/joko.v1.RemoteDesktopService/StopRemoteDesktop");
      sent.push(fromBinary(StopRemoteDesktopRequestSchema, new Uint8Array(init?.body as Uint8Array)));
      return new Response(toBinary(StopRemoteDesktopResponseSchema, create(StopRemoteDesktopResponseSchema,
        { peer: mismatch ? { ...peer, routeGeneration: 2n } : peer })), { headers: { "content-type": "application/proto" } });
    });
    try {
      await mobileNetwork.stopRemoteDesktop!(credential, peer, "lease", { lockScreen: true, controlGeneration: 3n });
      await mobileNetwork.stopRemoteDesktop!(credential, peer, "lease", { lockScreen: false, controlGeneration: 0n });
      expect(sent).toMatchObject([{ leaseId: "lease", lockScreen: true, controlGeneration: 3n },
        { leaseId: "lease", lockScreen: false, controlGeneration: 0n }]);
      mismatch = true;
      await expect(mobileNetwork.stopRemoteDesktop!(credential, peer, "lease", { lockScreen: true, controlGeneration: 3n }))
        .rejects.toThrow("route");
      await expect(mobileNetwork.stopRemoteDesktop!(credential, peer, "lease", { lockScreen: true, controlGeneration: 0n })).rejects.toThrow("authority");
      await expect(mobileNetwork.stopRemoteDesktop!(credential, peer, "lease", { lockScreen: false, controlGeneration: 3n })).rejects.toThrow("authority");
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally { fetcher.mockRestore(); }
  });
});

describe("mobile Partner creation network", () => {
  it("roundtrips exact full-access profile and creation fields through generated enum three", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example", serverId: "server",
      connectionId: "connection", deviceId: "phone", displayName: "Joko node", authKey: "partner-fixture-key" };
    const fullPartner = { ...profilePartner, capabilities: { ...profilePartner.capabilities, permissionMode: "bypassPermissions" as const } };
    const wire = profilePartnerWire(fullPartner); wire.capabilities!.permissionMode = PermissionMode.BYPASS_PERMISSIONS;
    const directory = { revision: { value: 5n }, templates: [...creationSnapshot.options.templates] };
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname; const headers = { "content-type": "application/proto" };
      if (path.endsWith("/CreatePartner")) {
        const request = fromBinary(CreatePartnerRequestSchema, new Uint8Array(init?.body as Uint8Array));
        expect(request.draft?.capabilities?.permissionMode).toBe(PermissionMode.BYPASS_PERMISSIONS);
        return new Response(toBinary(CreatePartnerResponseSchema, create(CreatePartnerResponseSchema, { partner: wire, directory })), { headers });
      }
      expect(path).toBe("/joko.v1.PartnerService/UpdatePartner");
      const request = fromBinary(UpdatePartnerRequestSchema, new Uint8Array(init?.body as Uint8Array));
      expect(request.patch?.permissionMode).toBe(PermissionMode.BYPASS_PERMISSIONS);
      return new Response(toBinary(UpdatePartnerResponseSchema, create(UpdatePartnerResponseSchema, { partner: wire, directory })), { headers });
    });
    try {
      const draft = { ...mobilePartnerProfileDraft(fullPartner) };
      await expect(mobileNetwork.updatePartnerProfile!(credential, "partner-a", 2n, draft)).resolves.toMatchObject({ capabilities: { permissionMode: "bypassPermissions" } });
      await expect(mobileNetwork.createPartner!(credential, "creation-request-full-access", 4n,
        { ...mobilePartnerCreationDraft(creationSnapshot)!, displayName: "Nova", usesDirectoryDefaults: false, capabilities: fullPartner.capabilities }))
        .resolves.toMatchObject({ kind: "found", partner: { capabilities: { permissionMode: "bypassPermissions" } } });
    } finally { fetcher.mockRestore(); }
  });
  const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example", serverId: "server",
    connectionId: "connection", deviceId: "phone", displayName: "Joko node", authKey: "partner-fixture-key" };
  const requestId = "creation-request-native-network";
  it("maps all typed creation fields and never dual-writes inherited capabilities", async () => {
    const drafts: ReturnType<typeof fromBinary<typeof CreatePartnerRequestSchema>>[] = [];
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new URL(String(input)).pathname).toBe("/joko.v1.PartnerService/CreatePartner");
      const request = fromBinary(CreatePartnerRequestSchema, new Uint8Array(init?.body as Uint8Array)); drafts.push(request);
      expect(request).toMatchObject({ requestId, expectedDirectoryRevision: { value: 4n }, draft: { displayName: "Nova",
        avatar: { value: { case: "imageBase64", value: "/9j/2w==" } }, templateId: "general", identitySource: "Product work" } });
      return new Response(toBinary(CreatePartnerResponseSchema, create(CreatePartnerResponseSchema, {
        partner: profilePartnerWire(), directory: { revision: { value: 5n }, templates: [...creationSnapshot.options.templates] }
      })), { headers: { "content-type": "application/proto" } });
    });
    try {
      const draft = { ...mobilePartnerCreationDraft(creationSnapshot)!, displayName: "Nova", avatar: { base64: "/9j/2w==" } };
      await expect(mobileNetwork.createPartner!(credential, requestId, 4n, draft)).resolves.toMatchObject({ kind: "found", partner: { partnerId: "partner-a" } });
      expect(drafts[0]?.draft?.capabilities).toBeUndefined();
      await mobileNetwork.createPartner!(credential, requestId, 4n, { ...draft, usesDirectoryDefaults: false, capabilities: { ...draft.capabilities, inputHandoff: false } });
      expect(drafts[1]?.draft?.capabilities).toMatchObject({ inputHandoff: false, permissionMode: PermissionMode.ASK, modelChain: [{ providerId: "alpha", modelId: "a", effort: "low" }] });
    } finally { fetcher.mockRestore(); }
  });
  it("distinguishes typed rejection from unknown and typed lookup absence without matching error text", async () => {
    let code = "invalid_argument";
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer partner-fixture-key");
      return new Response(JSON.stringify({ code, message: "Request not confirmed" }), { status: 400, headers: { "content-type": "application/json" } });
    });
    try {
      const draft = { ...mobilePartnerCreationDraft(creationSnapshot)!, displayName: "Nova" };
      await expect(mobileNetwork.createPartner!(credential, requestId, 4n, draft)).rejects.toBeInstanceOf(MobilePartnerCreationRejected);
      code = "aborted"; await expect(mobileNetwork.createPartner!(credential, requestId, 4n, draft)).rejects.not.toBeInstanceOf(MobilePartnerCreationRejected);
      code = "not_found"; await expect(mobileNetwork.getPartnerCreation!(credential, requestId)).resolves.toEqual({ kind: "absent" });
      const abort = new AbortController(); abort.abort(); const calls = fetcher.mock.calls.length;
      await expect(mobileNetwork.createPartner!(credential, requestId, 4n, draft, abort.signal)).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledTimes(calls);
    } finally { fetcher.mockRestore(); }
  });
  it("uses only generated lookup/atomic retirement and rejects an ambiguous retirement result", async () => {
    let retired = true; let ambiguous = false;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname; const body = new Uint8Array(init?.body as Uint8Array);
      if (path.endsWith("/GetPartnerCreation")) {
        expect(fromBinary(GetPartnerCreationRequestSchema, body).requestId).toBe(requestId);
        return new Response(toBinary(GetPartnerCreationResponseSchema, create(GetPartnerCreationResponseSchema, { partner: profilePartnerWire() })),
          { headers: { "content-type": "application/proto" } });
      }
      expect(path).toBe("/joko.v1.PartnerService/RetirePartnerCreation");
      expect(fromBinary(RetirePartnerCreationRequestSchema, body).requestId).toBe(requestId);
      return new Response(toBinary(RetirePartnerCreationResponseSchema, create(RetirePartnerCreationResponseSchema, { retired,
        ...(!retired || ambiguous ? { partner: profilePartnerWire() } : {}) })), { headers: { "content-type": "application/proto" } });
    });
    try {
      await expect(mobileNetwork.getPartnerCreation!(credential, requestId)).resolves.toMatchObject({ kind: "found" });
      await expect(mobileNetwork.retirePartnerCreation!(credential, requestId)).resolves.toEqual({ kind: "retired" });
      retired = false; await expect(mobileNetwork.retirePartnerCreation!(credential, requestId)).resolves.toMatchObject({ kind: "found" });
      retired = true; ambiguous = true; await expect(mobileNetwork.retirePartnerCreation!(credential, requestId)).rejects.toThrow(/ambiguous/u);
    } finally { fetcher.mockRestore(); }
  });
});

describe("mobile Partner catalog network", () => {
  it("uses authenticated deletion and recovery RPCs with exact typed receipt identity", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example", serverId: "server",
      connectionId: "connection", deviceId: "phone", displayName: "Joko node", authKey: "partner-fixture-key" };
    const requestId = "deletion-native-network-intent";
    const deletion = { requestId, partnerId: "partner-a", keepLocalProject: true, phase: PartnerDeletionPhase.CLOSING, failure: PartnerDeletionFailure.RUNTIME_CLOSE_PENDING,
      createdAt: { seconds: 1n }, updatedAt: { seconds: 2n } };
    let mode: "valid" | "identity" | "phase" | "absent" | "retired" | "contradiction" = "valid";
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer partner-fixture-key");
      const path = new URL(String(input)).pathname; const body = new Uint8Array(init?.body as Uint8Array);
      const value = mode === "absent" ? {} : mode === "retired" ? { retired: true } : { retired: mode === "contradiction",
        deletion: { ...deletion, ...(mode === "identity" ? { partnerId: "another-partner" } : {}),
          ...(mode === "phase" ? { phase: PartnerDeletionPhase.UNSPECIFIED } : {}) } };
      const headers = { "content-type": "application/proto" };
      if (path.endsWith("/DeletePartner")) {
        expect(fromBinary(DeletePartnerRequestSchema, body)).toMatchObject({ requestId, partnerId: "partner-a", expectedRevision: { value: 2n }, keepLocalProject: true, confirmName: "Ada" });
        return new Response(toBinary(DeletePartnerResponseSchema, create(DeletePartnerResponseSchema, value)), { headers });
      }
      if (path.endsWith("/GetPartnerDeletion")) {
        expect(fromBinary(GetPartnerDeletionRequestSchema, body).requestId).toBe(requestId);
        return new Response(toBinary(GetPartnerDeletionResponseSchema, create(GetPartnerDeletionResponseSchema, value)), { headers });
      }
      if (path.endsWith("/RetryPartnerDeletion")) {
        expect(fromBinary(RetryPartnerDeletionRequestSchema, body).requestId).toBe(requestId);
        return new Response(toBinary(RetryPartnerDeletionResponseSchema, create(RetryPartnerDeletionResponseSchema, value)), { headers });
      }
      expect(path).toBe("/joko.v1.PartnerService/RetirePartnerDeletion");
      expect(fromBinary(RetirePartnerDeletionRequestSchema, body).requestId).toBe(requestId);
      return new Response(toBinary(RetirePartnerDeletionResponseSchema, create(RetirePartnerDeletionResponseSchema, value)), { headers });
    });
    try {
      expect(await mobileNetwork.deletePartner!(credential, requestId, "partner-a", 2n, "Ada", true)).toMatchObject({ requestId, phase: "closing", failure: "runtime_close_pending" });
      expect(await mobileNetwork.retryPartnerDeletion!(credential, requestId)).toMatchObject({ requestId });
      mode = "identity"; await expect(mobileNetwork.deletePartner!(credential, requestId, "partner-a", 2n, "Ada", true)).rejects.toThrow(/owner/u);
      mode = "phase"; await expect(mobileNetwork.getPartnerDeletion!(credential, requestId)).rejects.toThrow(/state/u);
      mode = "contradiction"; await expect(mobileNetwork.retirePartnerDeletion!(credential, requestId)).rejects.toThrow(/invalid/u);
      mode = "absent"; expect(await mobileNetwork.getPartnerDeletion!(credential, requestId)).toEqual({ retired: false });
      await expect(mobileNetwork.retirePartnerDeletion!(credential, requestId)).rejects.toThrow(/invalid/u);
      mode = "retired"; expect(await mobileNetwork.retirePartnerDeletion!(credential, requestId)).toEqual({ retired: true });
    } finally { fetcher.mockRestore(); }
  });
  it("binds working caption responses to the exact generated turn, phase and language", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example", serverId: "server",
      connectionId: "connection", deviceId: "phone", displayName: "Joko node", authKey: "partner-fixture-key" };
    const status = { sessionId: "session", targetId: "target", backendId: "backend", generation: 2n,
      runId: "run", attemptId: "attempt", phase: "testing" as const };
    let response = create(ReadPartnerWorkingStatusResponseSchema, { workingStatus: { ...status, phase: PartnerWorkingPhase.TESTING, caption: "Running tests" } });
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new URL(String(input)).pathname).toBe("/joko.v1.PartnerService/ReadPartnerWorkingStatus");
      expect(fromBinary(ReadPartnerWorkingStatusRequestSchema, new Uint8Array(init?.body as Uint8Array))).toMatchObject({
        partnerId: "partner-a", sessionId: "session", generation: 2n, runId: "run", attemptId: "attempt", phase: PartnerWorkingPhase.TESTING, locale: "en"
      });
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer partner-fixture-key");
      return new Response(toBinary(ReadPartnerWorkingStatusResponseSchema, response), { headers: { "content-type": "application/proto" } });
    });
    try {
      await expect(mobileNetwork.readPartnerWorkingStatus!(credential, "partner-a", status, "en")).resolves.toBe("Running tests");
      response.workingStatus!.attemptId = "old";
      await expect(mobileNetwork.readPartnerWorkingStatus!(credential, "partner-a", status, "en")).rejects.toThrow(/another turn/u);
      response.workingStatus!.attemptId = "attempt"; response.workingStatus!.caption = "/private/tests";
      await expect(mobileNetwork.readPartnerWorkingStatus!(credential, "partner-a", status, "en")).rejects.toThrow(/invalid/u);
      response = create(ReadPartnerWorkingStatusResponseSchema);
      await expect(mobileNetwork.readPartnerWorkingStatus!(credential, "partner-a", status, "en")).resolves.toBeUndefined();
      const abort = new AbortController(); abort.abort(); const calls = fetcher.mock.calls.length;
      await expect(mobileNetwork.readPartnerWorkingStatus!(credential, "partner-a", status, "en", abort.signal)).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledTimes(calls);
    } finally { fetcher.mockRestore(); }
  });
  it("sends typed photo patches, omits unchanged image bodies and verifies exact image responses", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example", serverId: "server",
      connectionId: "connection", deviceId: "phone", displayName: "Joko node", authKey: "partner-fixture-key" };
    const content = new Uint8Array(Buffer.from("/9j/2w==", "base64"));
    const avatar = { sha256: createHash("sha256").update(content).digest("hex"), mimeType: "image/jpeg" as const, byteLength: content.length };
    const current = { ...profilePartner, avatar, revision: 3n };
    const patches: UpdatePartnerRequest[] = []; let tampered = false;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname; const body = new Uint8Array(init?.body as Uint8Array);
      const headers = { "content-type": "application/proto" };
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer partner-fixture-key");
      if (path.endsWith("/UpdatePartner")) {
        patches.push(fromBinary(UpdatePartnerRequestSchema, body));
        return new Response(toBinary(UpdatePartnerResponseSchema, create(UpdatePartnerResponseSchema, {
          partner: profilePartnerWire(current), directory: { revision: { value: 4n } }
        })), { headers });
      }
      expect(path).toBe("/joko.v1.PartnerService/ReadPartnerAvatar");
      expect(fromBinary(ReadPartnerAvatarRequestSchema, body)).toMatchObject({ partnerId: current.partnerId,
        expectedRevision: { value: current.revision }, sha256: avatar.sha256 });
      return new Response(toBinary(ReadPartnerAvatarResponseSchema, create(ReadPartnerAvatarResponseSchema, {
        image: { ...avatar, byteLength: BigInt(avatar.byteLength) }, content: tampered ? new Uint8Array(content.length) : content
      })), { headers });
    });
    try {
      const draft = { ...mobilePartnerProfileDraft(profilePartner), avatar: { base64: "/9j/2w==" } };
      await expect(mobileNetwork.updatePartnerProfile!(credential, current.partnerId, 2n, draft)).resolves.toMatchObject({ avatar });
      expect(patches[0]?.patch?.avatar?.value).toEqual({ case: "imageBase64", value: "/9j/2w==" });
      await mobileNetwork.updatePartnerProfile!(credential, current.partnerId, 2n, mobilePartnerProfileDraft(current));
      expect(patches[1]?.patch?.avatar).toBeUndefined();
      await expect(mobileNetwork.readPartnerAvatar!(credential, current)).resolves.toBe("data:image/jpeg;base64,/9j/2w==");
      tampered = true; await expect(mobileNetwork.readPartnerAvatar!(credential, current)).rejects.toThrow(/verified/u);
      const abort = new AbortController(); abort.abort(); const calls = fetcher.mock.calls.length;
      await expect(mobileNetwork.readPartnerAvatar!(credential, current, abort.signal)).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledTimes(calls);
    } finally { fetcher.mockRestore(); }
  });

  it("uses the generated initialization CAS and rejects missing, mismatched or non-advancing results", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example", serverId: "server",
      connectionId: "connection", deviceId: "phone", displayName: "Joko node", authKey: "partner-fixture-key" };
    let returned = profilePartnerWire({ ...profilePartner, revision: 3n });
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new URL(String(input)).pathname).toBe("/joko.v1.PartnerService/RetryPartnerInitialization");
      const request = fromBinary(RetryPartnerInitializationRequestSchema, new Uint8Array(init?.body as Uint8Array));
      expect(request).toMatchObject({ partnerId: "partner-a", expectedRevision: { value: 2n } });
      return new Response(toBinary(RetryPartnerInitializationResponseSchema, create(RetryPartnerInitializationResponseSchema, {
        partner: returned, directory: { revision: { value: 5n } }
      })), { headers: { "content-type": "application/proto" } });
    });
    try {
      await expect(mobileNetwork.retryPartnerInitialization!(credential, "partner-a", 2n))
        .resolves.toMatchObject({ partnerId: "partner-a", revision: 3n, canonicalSessionId: "session" });
      returned = profilePartnerWire({ ...profilePartner, revision: 2n });
      await expect(mobileNetwork.retryPartnerInitialization!(credential, "partner-a", 2n)).rejects.toThrow(/mismatched/u);
      returned = profilePartnerWire({ ...profilePartner, partnerId: "another", revision: 3n });
      await expect(mobileNetwork.retryPartnerInitialization!(credential, "partner-a", 2n)).rejects.toThrow(/mismatched/u);
      const calls = fetcher.mock.calls.length;
      await expect(mobileNetwork.retryPartnerInitialization!(credential, "partner-a", 0n)).rejects.toThrow(/current Partner/u);
      expect(fetcher).toHaveBeenCalledTimes(calls);
    } finally { fetcher.mockRestore(); }
  });
  it("uses generated profile options and CAS patches without dual-writing inherited capabilities", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example", serverId: "server",
      connectionId: "connection", deviceId: "phone", displayName: "Joko node", authKey: "partner-fixture-key" };
    const directory = { revision: { value: 4n } };
    const patches: UpdatePartnerRequest[] = [];
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      const headers = { "content-type": "application/proto" };
      if (path.endsWith("/GetPartnerDirectory")) return new Response(toBinary(GetPartnerDirectoryResponseSchema,
        create(GetPartnerDirectoryResponseSchema, { directory })), { headers });
      if (path.endsWith("/ListTaskModelGroups")) return new Response(toBinary(ListTaskModelGroupsResponseSchema,
        create(ListTaskModelGroupsResponseSchema, { config: { revision: 7n, groups: [{ groupId: "work", name: "Work" }] },
          automaticGroups: [{ groupId: "auto-provider-smart", name: "OpenAI · Model" }] })), { headers });
      if (path.endsWith("/PreviewTaskModelGroup")) {
        expect(fromBinary(PreviewTaskModelGroupRequestSchema, new Uint8Array(init?.body as Uint8Array)).selection)
          .toMatchObject({ groupId: "work", expectedRevision: 7n, hasImages: true });
        return new Response(toBinary(PreviewTaskModelGroupResponseSchema, create(PreviewTaskModelGroupResponseSchema, {
          selected: { available: true, supportsImages: true, source: { backendId: "remote", providerId: "exact", modelId: "vision" } }
        })), { headers });
      }
      expect(path).toBe("/joko.v1.PartnerService/UpdatePartner");
      const request = fromBinary(UpdatePartnerRequestSchema, new Uint8Array(init?.body as Uint8Array)); patches.push(request);
      expect(request).toMatchObject({ partnerId: "partner-a", expectedRevision: { value: 2n } });
      const taskModelOverride = request.patch?.taskModelPreference.case === "taskModelOverride" ? request.patch.taskModelPreference.value : undefined;
      return new Response(toBinary(UpdatePartnerResponseSchema, create(UpdatePartnerResponseSchema, {
        partner: profilePartnerWire({ ...profilePartner, displayName: "Ada Two", revision: 3n, profileVersion: 4n, taskModelOverride }), directory
      })), { headers });
    });
    try {
      await expect(mobileNetwork.getPartnerProfileOptions!(credential)).resolves.toMatchObject({ revision: 4n, modelGroups: { revision: "7",
        groups: [{ id: "work", name: "Work" }, { id: "auto-provider-smart", name: "OpenAI · Model" }] } });
      const auto = { groupId: "auto-provider-" + "7".repeat(40), revision: "0" };
      expect(mobileTaskModelGroupChoice(auto)).toEqual(auto);
      expect(() => mobileTaskModelGroupChoice({ groupId: "work", revision: "0" })).toThrow();
      await expect(mobileNetwork.previewTaskModelGroup!(credential, { groupId: "work", revision: "7" }, true))
        .resolves.toEqual({ backendId: "remote", providerId: "exact", modelId: "vision", supportsImages: true });
      const draft = { ...mobilePartnerProfileDraft(profilePartner), displayName: "Ada Two", capabilities: { ...profilePartner.capabilities, inputHandoff: false } };
      await expect(mobileNetwork.updatePartnerProfile!(credential, "partner-a", 2n, draft))
        .resolves.toMatchObject({ revision: 3n, profileVersion: 4n });
      await mobileNetwork.updatePartnerProfile!(credential, "partner-a", 2n, { ...draft, usesDirectoryDefaults: true });
      expect(patches[0]?.patch).toMatchObject({ modelChain: { routes: [{ providerId: "alpha", modelId: "a", effort: "low" }] },
        permissionMode: PermissionMode.ASK, planMode: false, inputHandoff: false, usesDirectoryDefaults: false });
      expect(patches[1]?.patch).toMatchObject({ usesDirectoryDefaults: true });
      expect(patches[1]?.patch?.modelChain).toBeUndefined(); expect(patches[1]?.patch?.permissionMode).toBeUndefined();
      expect(patches[1]?.patch?.inputHandoff).toBeUndefined();
      expect(patches[1]?.patch?.taskModelPreference).toEqual({ case: "inheritTaskModel", value: true });
      const task = { ...profilePartner.capabilities.modelChain[0]!, backendId: "task-backend", modelId: "task-model", taskModelGroupId: "work" };
      await expect(mobileNetwork.updatePartnerProfile!(credential, "partner-a", 2n, { ...draft, usesDirectoryDefaults: true, taskModelOverride: task }))
        .resolves.toMatchObject({ taskModelOverride: task });
      expect(patches[2]?.patch).toMatchObject({ usesDirectoryDefaults: true, taskModelPreference: { case: "taskModelOverride", value: task } });
      expect(patches[2]?.patch?.modelChain).toBeUndefined();
      await expect(mobileNetwork.updatePartnerProfile!(credential, "partner-a", 0n, draft)).rejects.toThrow(/current Partner/u);
    } finally { fetcher.mockRestore(); }
  });

  it("uses generated node-local Partner pin RPCs and rejects a different source receipt", async () => {
    const wire = await import("@joko/contracts");
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example",
      serverId: "server", connectionId: "connection", deviceId: "phone", displayName: "Joko node", authKey: "partner-fixture-key" };
    const requests: (boolean | undefined)[] = [];
    let id = "ada", revision = 2n, pin = true;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new URL(String(input)).pathname).toBe("/joko.v1.PartnerService/SetPartnerPinned");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer partner-fixture-key");
      const request = fromBinary(wire.SetPartnerPinnedRequestSchema, new Uint8Array(init?.body as Uint8Array));
      expect(request).toMatchObject({ partnerId: "ada", expectedRevision: { value: 2n } });
      requests.push(request.pinned);
      const response = create(wire.SetPartnerPinnedResponseSchema, {
        directory: { revision: { value: 3n }, updatedAt: { seconds: 4n } },
        partner: { partnerId: id, revision: { value: revision }, profileVersion: 1n, displayName: "Ada",
          avatar: { value: { case: "presetId", value: "mint-crane" } }, identitySource: "Profile", templateId: "general",
          lifecycle: wire.PartnerLifecycle.ACTIVE, initializationState: wire.PartnerInitializationState.READY,
          invitationStage: wire.PartnerInvitationStage.READY, homeTargetId: "home", canonicalSessionId: "session",
          capabilities: { permissionMode: wire.PermissionMode.ASK, modelChain: [{ backendId: "backend", providerId: "provider", modelId: "model" }] },
          createdAt: { seconds: 1n }, updatedAt: { seconds: 2n }, pinnedAt: pin ? { seconds: 4n } : undefined,
          activity: { partnerId: id, readThroughCursor: { value: 0n }, readUpdatedAt: { seconds: 2n } } }
      });
      return new Response(toBinary(wire.SetPartnerPinnedResponseSchema, response), { headers: { "content-type": "application/proto" } });
    });
    try {
      const set = (pinned: boolean) => mobileNetwork.setPartnerPinned!(credential, "ada", 2n, pinned, new AbortController().signal);
      await set(true);
      await expect(set(false)).rejects.toThrow("pin could not be confirmed");
      pin = false; await set(false);
      id = "other"; await expect(set(false)).rejects.toThrow("pin could not be confirmed");
      id = "ada"; revision = 3n; await expect(set(false)).rejects.toThrow("pin could not be confirmed");
      expect(requests).toEqual([true, false, false, false, false]);
    } finally { fetcher.mockRestore(); }
  });

  it("uses generated node-local directory and monotonic read RPCs and rejects a mismatched acknowledgement", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example", serverId: "server",
      connectionId: "connection", deviceId: "phone", displayName: "Joko node", authKey: "partner-fixture-key" };
    let wrongOwner = false;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      const body = new Uint8Array(init?.body as Uint8Array);
      const headers = { "content-type": "application/proto" };
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer partner-fixture-key");
      if (path.endsWith("/ListPartners")) {
        expect(fromBinary(ListPartnersRequestSchema, body).lifecycle).toBeUndefined();
        return new Response(toBinary(ListPartnersResponseSchema, create(ListPartnersResponseSchema, {
          directory: { revision: { value: 1n }, updatedAt: { seconds: 1n } }
        })), { headers });
      }
      expect(path).toBe("/joko.v1.PartnerService/AcknowledgePartnerReply");
      expect(fromBinary(AcknowledgePartnerReplyRequestSchema, body)).toMatchObject({
        partnerId: "ada", canonicalSessionId: "session", expectedRuntimeGeneration: 3n, throughCursor: 5n
      });
      return new Response(toBinary(AcknowledgePartnerReplyResponseSchema, create(AcknowledgePartnerReplyResponseSchema, {
        activity: { partnerId: wrongOwner ? "bea" : "ada", readThroughCursor: { value: 5n }, readUpdatedAt: { seconds: 2n } }
      })), { headers });
    });
    try {
      await expect(mobileNetwork.listPartnerCatalog!(credential)).resolves.toMatchObject({ partners: [], directory: { revision: 1n } });
      const row = { partnerId: "ada", canonicalSessionId: "session", expectedRuntimeGeneration: "3", throughCursor: "5" };
      const signal = new AbortController().signal;
      await expect(mobileNetwork.acknowledgePartnerReply(credential, row, signal)).resolves.toMatchObject({ readThroughCursor: 5n });
      wrongOwner = true;
      await expect(mobileNetwork.acknowledgePartnerReply(credential, row, signal)).rejects.toThrow(/mismatched/u);
      for (const invalid of [{ throughCursor: "-1" }, { expectedRuntimeGeneration: "0" }, { canonicalSessionId: "" }]) {
        await expect(mobileNetwork.acknowledgePartnerReply(credential, { ...row, ...invalid }, signal)).rejects.toThrow(/valid Partner/u);
      }
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally { fetcher.mockRestore(); }
  });
});

describe("mobile device name handshake", () => {
  const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example", serverId: "server",
    connectionId: "connection", deviceId: "phone", displayName: "Joko node", authKey: "device-name-fixture-key" };
  const server = { serverId: "server", displayName: "Joko node", apiVersion: "joko.v1", version: "0.1.0", pairingEnabled: true };
  const connection = create(ConnectionSchema, { connectionId: "connection", connectionProfileId: "profile", deviceId: "phone",
    state: ConnectionState.CONNECTED, version: { revision: { value: 2n } } });
  const device = create(DeviceSchema, { deviceId: "phone", displayName: "Manual phone", defaultDisplayName: "Current phone",
    manualDisplayName: "Manual phone", kind: DeviceKind.MOBILE, connectionIds: ["connection"], version: { revision: { value: 3n } } });

  it("reports each explicit native source and returns the current Device from the same authenticated owner Snapshot", async () => {
    rememberEndpointTrust({ origin: credential.origin, endpointPublicKey: credential.endpointPublicKey });
    const calls: string[] = [];
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      const binary = new Uint8Array(init!.body as Uint8Array);
      const headers = { "content-type": "application/proto" };
      if (path.endsWith("/GetServerInfo")) return new Response(toBinary(GetServerInfoResponseSchema,
        create(GetServerInfoResponseSchema, { server })), { headers });
      if (path.endsWith("/BeginPairing")) {
        expect(fromBinary(BeginPairingRequestSchema, binary)).toMatchObject({
          deviceDisplayName: "Manual phone", deviceNameSource: { defaultDisplayName: "First phone" }
        });
        return new Response(toBinary(BeginPairingResponseSchema,
          create(BeginPairingResponseSchema, { challenge: { challengeId: "challenge" } })), { headers });
      }
      if (path.endsWith("/CompletePairing")) {
        expect(fromBinary(CompletePairingRequestSchema, binary)).toMatchObject({
          deviceDisplayName: "Manual phone", humanCode: "123456", deviceNameSource: { defaultDisplayName: "Second phone" }
        });
        return new Response(toBinary(CompletePairingResponseSchema,
          create(CompletePairingResponseSchema, { result: { connection, device, authKey: credential.authKey } })), { headers });
      }
      expect(path).toBe("/joko.v1.EventService/GetSnapshot");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${credential.authKey}`);
      expect(fromBinary(GetSnapshotRequestSchema, binary)).toMatchObject({
        scope: { kind: { case: "owner" } }, currentDeviceNameSource: { defaultDisplayName: "Current phone" }
      });
      return new Response(toBinary(GetSnapshotResponseSchema, create(GetSnapshotResponseSchema, {
        snapshot: { server, connections: [connection], devices: [device] }
      })), { headers });
    });
    try {
      await mobileNetwork.requestPairing(credential.origin, " Manual phone ", "android", mobileDeviceNameSource("First phone", "android"));
      await mobileNetwork.completePairing(credential.origin, "challenge", " 123456 ", "Manual phone", "android",
        mobileDeviceNameSource("Second phone", "android"));
      const owner = await mobileNetwork.readOwner(credential, mobileDeviceNameSource("Current phone", "android"));
      expect(owner.device).toBe(owner.snapshot.devices[0]);
      expect(owner.connection).toBe(owner.snapshot.connections[0]);
      expect(owner.device.version?.revision?.value).toBe(3n);
      expect(calls.filter((path) => path.endsWith("/GetSnapshot"))).toHaveLength(1);
      expect(calls.some((path) => path.endsWith("/GetDevice") || path.endsWith("/GetConnection"))).toBe(false);
    } finally { fetcher.mockRestore(); }
  });

  it.each(["missing connection", "duplicate connection", "missing device", "duplicate device"] as const)(
    "rejects an owner Snapshot with %s", async (invalid) => {
      const snapshot = create(SnapshotSchema, { server,
        connections: invalid === "missing connection" ? [] : invalid === "duplicate connection" ? [connection, connection] : [connection],
        devices: invalid === "missing device" ? [] : invalid === "duplicate device" ? [device, device] : [device]
      });
      const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(toBinary(GetSnapshotResponseSchema,
        create(GetSnapshotResponseSchema, { snapshot })), { headers: { "content-type": "application/proto" } }));
      try {
        await expect(mobileNetwork.readOwner(credential, mobileDeviceNameSource("Current phone", "android")))
          .rejects.toThrow(/incomplete or ambiguous owner snapshot/u);
      } finally { fetcher.mockRestore(); }
    }
  );
});

describe("mobile Extension network", () => {
  it("requests the complete installed catalog, restarts revision drift, and gets exact current detail", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example", serverId: "server",
      connectionId: "connection", deviceId: "phone", displayName: "Phone", authKey: "extension-fixture-key" };
    const first = extensionWire(1, "Mail");
    const second = extensionWire(2, "Calendar");
    const tokens: string[] = [];
    const detailSessions: (string | undefined)[] = [];
    let listCall = 0;
    let detail = first;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer extension-fixture-key");
      const path = new URL(String(input)).pathname;
      const body = new Uint8Array(init?.body as Uint8Array);
      const headers = { "content-type": "application/proto" };
      if (path.endsWith("/ListExtensions")) {
        const request = fromBinary(ListExtensionsRequestSchema, body);
        expect(request).toMatchObject({ installed: true, query: "", page: { pageSize: 500 } });
        const pageToken = request.page!.pageToken;
        tokens.push(pageToken);
        listCall += 1;
        const retry = listCall > 2;
        const next = pageToken === "next";
        return new Response(toBinary(ListExtensionsResponseSchema, create(ListExtensionsResponseSchema, {
          extensions: [next ? second : first],
          catalogRevision: create(RevisionSchema, { value: retry ? 9n : next ? 8n : 7n }),
          recoveredFromCorruption: false,
          page: { totalSize: 2n, nextPageToken: next ? "" : "next" }
        })), { headers });
      }
      expect(path).toBe("/joko.v1.ExtensionService/GetExtension");
      const request = fromBinary(GetExtensionRequestSchema, body);
      expect(request).toMatchObject({ extensionId: first.extensionId });
      detailSessions.push(request.sessionId);
      return new Response(toBinary(GetExtensionResponseSchema, create(GetExtensionResponseSchema, {
        extension: detail,
        catalogRevision: create(RevisionSchema, { value: 9n })
      })), { headers });
    });
    try {
      const catalog = await mobileNetwork.listExtensions(credential);
      expect(tokens).toEqual(["", "next", "", "next"]);
      expect(catalog.revision).toBe(9n);
      expect(catalog.extensions.map((extension) => extension.name)).toEqual(["Calendar", "Mail"]);
      await expect(mobileNetwork.getExtension(credential, first.extensionId)).resolves.toMatchObject({
        extensionId: first.extensionId,
        name: "Mail"
      });
      await expect(mobileNetwork.getExtensionForRuntime(credential, first.extensionId, "session-one"))
        .resolves.toMatchObject({ extensionId: first.extensionId, name: "Mail" });
      expect(detailSessions).toEqual([undefined, "session-one"]);

      detail = second;
      await expect(mobileNetwork.getExtension(credential, first.extensionId)).rejects.toThrow(/mismatched/u);
    } finally { fetcher.mockRestore(); }
  });

  it("uploads setup credentials through an exact same-origin short-lived ticket and zeroes encoded bytes", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example", serverId: "server",
      connectionId: "connection", deviceId: "phone", displayName: "Phone", authKey: "extension-fixture-key" };
    const extensionId = "extension_0123456789abcdef0123456789abcdef";
    let ticket = {
      ticketId: "setup-ticket",
      relativeEndpoint: "/credentials/input/setup-ticket",
      expiresAt: create(TimestampSchema, { seconds: BigInt(Math.ceil(Date.now() / 1_000) + 60) }),
      maximumBytes: 65_536n
    };
    let uploadedBytes: Uint8Array | undefined;
    let uploadedCopy: Uint8Array | undefined;
    let requestedKind = CredentialKind.HEADER_SECRET;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${credential.authKey}`);
      if (init?.method === "PUT") {
        expect(String(input)).toBe("https://node.example/credentials/input/setup-ticket");
        expect(new Headers(init.headers).get("content-type")).toBe("application/octet-stream");
        expect(init.cache).toBe("no-store");
        uploadedBytes = init.body as Uint8Array;
        uploadedCopy = Uint8Array.from(uploadedBytes);
        return new Response(null, { status: 204 });
      }
      expect(new URL(String(input)).pathname).toBe(
        "/joko.v1.ExtensionService/BeginExtensionSetupCredentialUpload"
      );
      const request = fromBinary(BeginExtensionSetupCredentialUploadRequestSchema,
        new Uint8Array(init?.body as Uint8Array));
      expect(request).toMatchObject({
        extensionId,
        attemptId: "attempt-1",
        fieldId: "api-token",
        kind: requestedKind
      });
      return new Response(toBinary(BeginExtensionSetupCredentialUploadResponseSchema,
        create(BeginExtensionSetupCredentialUploadResponseSchema, { ticket })), {
        status: 200,
        headers: { "content-type": "application/proto" }
      });
    });
    try {
      await expect(mobileNetwork.uploadExtensionSetupCredential!(
        credential,
        extensionId,
        "attempt-1",
        "api-token",
        "headerSecret",
        "temporary-private-value"
      )).resolves.toBe("setup-ticket");
      expect(new TextDecoder().decode(uploadedCopy)).toBe("temporary-private-value");
      expect(uploadedBytes?.every((byte) => byte === 0)).toBe(true);

      ticket = { ...ticket, relativeEndpoint: "//other.example/credentials/input/setup-ticket" };
      requestedKind = CredentialKind.API_KEY;
      await expect(mobileNetwork.uploadExtensionSetupCredential!(
        credential, extensionId, "attempt-1", "api-token", "apiKey", "private-value"
      )).rejects.toThrow(/non-root-relative/u);
      expect(fetcher.mock.calls.filter((call) => String(call[0]).includes("other.example"))).toHaveLength(0);

      ticket = { ...ticket, relativeEndpoint: "/credentials/input/setup-ticket", maximumBytes: 2n };
      requestedKind = CredentialKind.OAUTH;
      await expect(mobileNetwork.uploadExtensionSetupCredential!(
        credential, extensionId, "attempt-1", "api-token", "oauth", "private-value"
      )).rejects.toThrow(/unavailable/u);

      ticket = { ...ticket, maximumBytes: 65_536n,
        expiresAt: create(TimestampSchema, { seconds: BigInt(Math.floor(Date.now() / 1_000) - 1) }) };
      await expect(mobileNetwork.uploadExtensionSetupCredential!(
        credential, extensionId, "attempt-1", "api-token", "oauth", "private-value"
      )).rejects.toThrow(/expired/u);
    } finally {
      fetcher.mockRestore();
    }
  });

  it("opens, probes, and closes an exact opaque main-view surface through generated RPCs", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example", serverId: "server",
      connectionId: "connection", deviceId: "phone", displayName: "Phone", authKey: "extension-fixture-key" };
    const extensionId = "extension_0123456789abcdef0123456789abcdef";
    const surfaceId = "extension_surface_11111111111111111111111111111111";
    const surface = create(ExtensionMainViewSurfaceSchema, {
      surfaceId,
      extensionId,
      owner: create(ExtensionResourceOwnerSchema, {
        resourceId: "resource-main",
        discoveredRevision: `sha256:${"1".repeat(64)}`,
        resourceVersion: create(RevisionSchema, { value: 5n })
      }),
      endpoint: `/v1/extensions/main-views/${surfaceId}/${"a".repeat(64)}/index.html`,
      title: "Review",
      icon: ExtensionMainViewIcon.LAYOUT,
      expiresAt: create(TimestampSchema, { seconds: BigInt(Math.ceil(Date.now() / 1_000) + 60) }),
      backendId: "backend-main",
      backendRevision: create(RevisionSchema, { value: 8n }),
      backendGeneration: 4n
    });
    const methods: string[] = [];
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${credential.authKey}`);
      const method = new URL(String(input)).pathname.split("/").at(-1)!;
      const body = new Uint8Array(init?.body as Uint8Array);
      methods.push(method);
      const headers = { "content-type": "application/proto" };
      if (method === "OpenExtensionMainView") {
        expect(fromBinary(OpenExtensionMainViewRequestSchema, body)).toMatchObject({
          extensionId,
          expectedRevision: { value: 3n }
        });
        return new Response(toBinary(OpenExtensionMainViewResponseSchema,
          create(OpenExtensionMainViewResponseSchema, { surface })), { headers });
      }
      if (method === "GetExtensionMainViewSurface") {
        expect(fromBinary(GetExtensionMainViewSurfaceRequestSchema, body)).toMatchObject({ surfaceId });
        return new Response(toBinary(GetExtensionMainViewSurfaceResponseSchema,
          create(GetExtensionMainViewSurfaceResponseSchema, { surface })), { headers });
      }
      expect(method).toBe("CloseExtensionMainView");
      expect(fromBinary(CloseExtensionMainViewRequestSchema, body)).toMatchObject({ surfaceId });
      return new Response(toBinary(CloseExtensionMainViewResponseSchema,
        create(CloseExtensionMainViewResponseSchema, { closed: true })), { headers });
    });
    try {
      const opened = await mobileNetwork.openExtensionMainView(credential, extensionId, 3n);
      expect(opened).toMatchObject({ surfaceId, extensionId, url: expect.stringContaining(surfaceId) });
      await expect(mobileNetwork.getExtensionMainViewSurface(credential, surfaceId)).resolves.toEqual(opened);
      await expect(mobileNetwork.closeExtensionMainView(credential, surfaceId)).resolves.toBe(true);
      expect(methods).toEqual(["OpenExtensionMainView", "GetExtensionMainViewSurface", "CloseExtensionMainView"]);
    } finally { fetcher.mockRestore(); }
  });

  it("opens a connection-owned Library and carries binary and SQLite values through generated RPCs", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example", serverId: "server",
      connectionId: "connection", deviceId: "phone", displayName: "Phone", authKey: "library-fixture-key" };
    const extensionId = `extension_${"1".repeat(32)}`, sessionId = `library_session_${"2".repeat(32)}`;
    let resultCase: "write" | "sqlResult" = "write";
    const methods: string[] = [];
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${credential.authKey}`);
      const method = new URL(String(input)).pathname.split("/").at(-1)!;
      const body = new Uint8Array(init?.body as Uint8Array), headers = { "content-type": "application/proto" };
      methods.push(method);
      if (method === "OpenExtensionLibrary") {
        expect(fromBinary(OpenExtensionLibraryRequestSchema, body)).toMatchObject({ extensionId, expectedRevision: { value: 3n },
          surfaceId: `extension_surface_${"3".repeat(32)}` });
        return new Response(toBinary(OpenExtensionLibraryResponseSchema, create(OpenExtensionLibraryResponseSchema, {
          library: create(ExtensionLibrarySessionSchema, { sessionId, extensionId, bindingGeneration: { value: 2n },
            expiresAt: { seconds: BigInt(Math.ceil(Date.now() / 1000) + 60) }, limits: {
              maximumReadBytes: 16n * 1024n ** 2n, maximumWriteBytes: 16n * 1024n ** 2n, maximumStreamBytes: 8n * 1024n ** 3n,
              maximumPathCharacters: 512, maximumPathSegments: 32, maximumListPageSize: 500, maximumFiles: 50_000,
              softLimitBytes: 8n * 1024n ** 3n, diskReserveBytes: 1024n ** 3n
            } })
        })), { headers });
      }
      if (method === "CallExtensionLibrary") {
        const request = fromBinary(CallExtensionLibraryRequestSchema, body);
        expect(request.sessionId).toBe(sessionId);
        if (resultCase === "write") {
          expect(request.call?.operation).toMatchObject({ case: "write", value: { path: "mail", content: Uint8Array.of(0, 128, 255) } });
          return new Response(toBinary(CallExtensionLibraryResponseSchema, create(CallExtensionLibraryResponseSchema, {
            result: { result: { case: "write", value: { path: "mail", bytes: 3n, sha256: "a".repeat(64) } } }
          })), { headers });
        }
        expect(request.call?.operation).toMatchObject({ case: "sqlExecute", value: { handleId: "db",
          statement: { sql: "SELECT ?", parameters: [{ value: { case: "integerValue", value: "9007199254740993" } }] } } });
        return new Response(toBinary(CallExtensionLibraryResponseSchema, create(CallExtensionLibraryResponseSchema, {
          result: { result: { case: "sqlResult", value: { changes: "0", rows: [{ cells: [
            { name: "integer", value: { value: { case: "integerValue", value: "9007199254740993" } } },
            { name: "bytes", value: { value: { case: "blobValue", value: Uint8Array.of(128) } } }
          ] }] } } }
        })), { headers });
      }
      expect(method).toBe("CloseExtensionLibrary");
      expect(fromBinary(CloseExtensionLibraryRequestSchema, body)).toMatchObject({ sessionId });
      return new Response(toBinary(CloseExtensionLibraryResponseSchema, create(CloseExtensionLibraryResponseSchema, { closed: true })), { headers });
    });
    try {
      const session = await mobileNetwork.openExtensionLibrary(credential, extensionId, 3n, `extension_surface_${"3".repeat(32)}`);
      await expect(mobileNetwork.callExtensionLibrary(credential, session.id, { kind: "write", path: "mail", content: Uint8Array.of(0, 128, 255) }))
        .resolves.toMatchObject({ kind: "write", path: "mail", bytes: 3n });
      resultCase = "sqlResult";
      await expect(mobileNetwork.callExtensionLibrary(credential, session.id, { kind: "sqlExecute", handleId: "db",
        statement: { sql: "SELECT ?", parameters: [{ kind: "integer", value: 9_007_199_254_740_993n }] } }))
        .resolves.toMatchObject({ kind: "sqlResult", value: { rows: [{ cells: [
          { name: "integer", value: { kind: "integer", value: 9_007_199_254_740_993n } },
          { name: "bytes", value: { kind: "blob", value: Uint8Array.of(128) } }
        ] }] } });
      await expect(mobileNetwork.closeExtensionLibrary(credential, session.id)).resolves.toBe(true);
      expect(methods).toEqual(["OpenExtensionLibrary", "CallExtensionLibrary", "CallExtensionLibrary", "CloseExtensionLibrary"]);
    } finally { fetcher.mockRestore(); }
  });

  it("uses every generated Extension Library management RPC and rejects mismatched authority", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example", serverId: "server",
      connectionId: "connection", deviceId: "phone", displayName: "Phone", authKey: "library-fixture-key" };
    const extensionId = `extension_${"7".repeat(32)}`;
    const trashId = `library_trash_${"8".repeat(32)}`;
    const graceId = `library_grace_${"9".repeat(32)}`;
    const defaultLocation = create(ExtensionLibraryLocationSchema, {
      kind: ExtensionLibraryLocationKind.DEFAULT,
      path: "D:\\Joko\\Libraries\\notes",
      generation: create(RevisionSchema, { value: 4n })
    });
    const customLocation = create(ExtensionLibraryLocationSchema, {
      kind: ExtensionLibraryLocationKind.CUSTOM,
      path: "E:\\Libraries\\notes",
      generation: create(RevisionSchema, { value: 5n })
    });
    let overview = create(ExtensionLibraryOverviewSchema, {
      extensionId,
      name: "Notes",
      state: ExtensionLibraryState.READY,
      unavailableReason: ExtensionLibraryUnavailableReason.UNSPECIFIED,
      location: defaultLocation,
      files: 2,
      bytes: 12n,
      diskFreeBytes: 8_192n,
      softLimitBytes: 1_024n,
      trashCount: 1,
      graceCount: 1
    });
    const validation = create(ExtensionLibraryLocationValidationSchema, {
      libraryRoot: "E:\\Libraries\\notes",
      warnings: ["cloud_sync_location"],
      diskFreeBytes: 4_096n
    });
    const trash = create(ExtensionLibraryTrashEntrySchema, {
      trashId,
      extensionId,
      name: "Notes",
      deletedAt: create(TimestampSchema, { seconds: 10n }),
      expiresAt: create(TimestampSchema, { seconds: 20n }),
      files: 2,
      bytes: 12n
    });
    const grace = create(ExtensionLibraryGraceEntrySchema, {
      graceId,
      extensionId,
      name: "Notes",
      createdAt: create(TimestampSchema, { seconds: 30n }),
      expiresAt: create(TimestampSchema, { seconds: 40n }),
      files: 2,
      bytes: 12n
    });
    const methods: string[] = [];
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${credential.authKey}`);
      const method = new URL(String(input)).pathname.split("/").at(-1)!;
      const body = new Uint8Array(init!.body as Uint8Array);
      const headers = { "content-type": "application/proto" };
      methods.push(method);
      if (method === "GetExtensionLibraryOverview") {
        expect(fromBinary(GetExtensionLibraryOverviewRequestSchema, body)).toMatchObject({
          extensionId,
          expectedRevision: { value: 3n }
        });
        return new Response(toBinary(GetExtensionLibraryOverviewResponseSchema,
          create(GetExtensionLibraryOverviewResponseSchema, { library: overview })), { headers });
      }
      if (method === "ValidateExtensionLibraryLocation") {
        expect(fromBinary(ValidateExtensionLibraryLocationRequestSchema, body)).toMatchObject({
          extensionId,
          expectedRevision: { value: 3n },
          candidate: "E:\\Libraries"
        });
        return new Response(toBinary(ValidateExtensionLibraryLocationResponseSchema,
          create(ValidateExtensionLibraryLocationResponseSchema, { validation })), { headers });
      }
      if (method === "RelocateExtensionLibrary") {
        expect(fromBinary(RelocateExtensionLibraryRequestSchema, body)).toMatchObject({
          extensionId,
          expectedRevision: { value: 3n },
          destinationKind: ExtensionLibraryLocationKind.CUSTOM,
          candidate: "E:\\Libraries"
        });
        return new Response(toBinary(RelocateExtensionLibraryResponseSchema,
          create(RelocateExtensionLibraryResponseSchema, {
            changed: true,
            migrationId: `library_migration_${"a".repeat(32)}`,
            location: customLocation,
            files: 2,
            bytes: 12n,
            warnings: ["cloud_sync_location"],
            graceId
          })), { headers });
      }
      if (method === "RebindExtensionLibrary") {
        expect(fromBinary(RebindExtensionLibraryRequestSchema, body)).toMatchObject({
          extensionId,
          expectedRevision: { value: 3n },
          candidate: "E:\\Libraries"
        });
        return new Response(toBinary(RebindExtensionLibraryResponseSchema,
          create(RebindExtensionLibraryResponseSchema, { location: customLocation, warnings: [] })), { headers });
      }
      if (method === "UnbindExtensionLibrary") {
        expect(fromBinary(UnbindExtensionLibraryRequestSchema, body)).toMatchObject({ extensionId });
        return new Response(toBinary(UnbindExtensionLibraryResponseSchema,
          create(UnbindExtensionLibraryResponseSchema, { detachedPath: customLocation.path })), { headers });
      }
      if (method === "RepairExtensionLibraryState") {
        expect(fromBinary(RepairExtensionLibraryStateRequestSchema, body)).toBeTruthy();
        return new Response(toBinary(RepairExtensionLibraryStateResponseSchema,
          create(RepairExtensionLibraryStateResponseSchema, { recoveredFromPrevious: true, bindings: 1, trash: 1 })),
        { headers });
      }
      if (method === "RepairExtensionLibraryMetadata") {
        expect(fromBinary(RepairExtensionLibraryMetadataRequestSchema, body)).toMatchObject({ extensionId });
        return new Response(toBinary(RepairExtensionLibraryMetadataResponseSchema,
          create(RepairExtensionLibraryMetadataResponseSchema, { library: overview })), { headers });
      }
      if (method === "TrashExtensionLibrary") {
        expect(fromBinary(TrashExtensionLibraryRequestSchema, body)).toMatchObject({ extensionId, confirmation: "Notes" });
        return new Response(toBinary(TrashExtensionLibraryResponseSchema,
          create(TrashExtensionLibraryResponseSchema, { trash })), { headers });
      }
      if (method === "ListExtensionLibraryTrash") {
        expect(fromBinary(ListExtensionLibraryTrashRequestSchema, body)).toMatchObject({ extensionId });
        return new Response(toBinary(ListExtensionLibraryTrashResponseSchema,
          create(ListExtensionLibraryTrashResponseSchema, { trash: [trash] })), { headers });
      }
      if (method === "RestoreExtensionLibraryTrash") {
        expect(fromBinary(RestoreExtensionLibraryTrashRequestSchema, body)).toMatchObject({
          trashId,
          confirmation: "Notes",
          destinationKind: ExtensionLibraryLocationKind.DEFAULT
        });
        return new Response(toBinary(RestoreExtensionLibraryTrashResponseSchema,
          create(RestoreExtensionLibraryTrashResponseSchema, { extensionId, location: defaultLocation })), { headers });
      }
      if (method === "PurgeExtensionLibraryTrash") {
        expect(fromBinary(PurgeExtensionLibraryTrashRequestSchema, body)).toMatchObject({ trashId, confirmation: "Notes" });
        return new Response(toBinary(PurgeExtensionLibraryTrashResponseSchema,
          create(PurgeExtensionLibraryTrashResponseSchema, { purged: true })), { headers });
      }
      if (method === "ListExtensionLibraryGrace") {
        expect(fromBinary(ListExtensionLibraryGraceRequestSchema, body)).toMatchObject({ extensionId });
        return new Response(toBinary(ListExtensionLibraryGraceResponseSchema,
          create(ListExtensionLibraryGraceResponseSchema, { grace: [grace] })), { headers });
      }
      expect(method).toBe("RollbackExtensionLibrary");
      expect(fromBinary(RollbackExtensionLibraryRequestSchema, body)).toMatchObject({ extensionId, graceId });
      return new Response(toBinary(RollbackExtensionLibraryResponseSchema,
        create(RollbackExtensionLibraryResponseSchema, { location: defaultLocation, graceId })), { headers });
    });
    try {
      await expect(mobileNetwork.getExtensionLibraryOverview(credential, extensionId, 3n)).resolves
        .toMatchObject({ extensionId, state: "ready", location: { kind: "default" } });
      await expect(mobileNetwork.validateExtensionLibraryLocation(credential, extensionId, 3n, " E:\\Libraries "))
        .resolves.toMatchObject({ libraryRoot: validation.libraryRoot, warnings: ["cloud_sync_location"] });
      await mobileNetwork.relocateExtensionLibrary(credential, extensionId, 3n,
        { kind: "custom", candidate: "E:\\Libraries" });
      await mobileNetwork.rebindExtensionLibrary(credential, extensionId, 3n, "E:\\Libraries");
      await mobileNetwork.unbindExtensionLibrary(credential, extensionId, 3n);
      await mobileNetwork.repairExtensionLibraryState(credential);
      await mobileNetwork.repairExtensionLibraryMetadata(credential, extensionId, 3n);
      await mobileNetwork.trashExtensionLibrary(credential, extensionId, 3n, "Notes");
      await expect(mobileNetwork.listExtensionLibraryTrash(credential, extensionId)).resolves
        .toMatchObject([{ id: trashId, extensionId }]);
      await mobileNetwork.restoreExtensionLibraryTrash(credential, extensionId, trashId, "Notes", "default");
      await mobileNetwork.purgeExtensionLibraryTrash(credential, extensionId, trashId, "Notes");
      await expect(mobileNetwork.listExtensionLibraryGrace(credential, extensionId)).resolves
        .toMatchObject([{ id: graceId, extensionId }]);
      await mobileNetwork.rollbackExtensionLibrary(credential, extensionId, 3n, graceId);
      expect(methods).toEqual([
        "GetExtensionLibraryOverview", "ValidateExtensionLibraryLocation", "RelocateExtensionLibrary",
        "RebindExtensionLibrary", "UnbindExtensionLibrary", "RepairExtensionLibraryState",
        "RepairExtensionLibraryMetadata", "TrashExtensionLibrary", "ListExtensionLibraryTrash",
        "RestoreExtensionLibraryTrash", "PurgeExtensionLibraryTrash", "ListExtensionLibraryGrace",
        "RollbackExtensionLibrary"
      ]);

      overview = { ...overview, extensionId: `extension_${"f".repeat(32)}` };
      await expect(mobileNetwork.getExtensionLibraryOverview(credential, extensionId, 3n)).rejects.toThrow(/invalid/u);
    } finally { fetcher.mockRestore(); }
  });
});

function extensionWire(index: number, name: string) {
  return create(ExtensionCatalogEntrySchema, {
    extensionId: `extension_${index.toString(16).padStart(32, "0")}`,
    revision: create(RevisionSchema, { value: BigInt(index) }),
    owner: create(ExtensionOwnerSchema, {
      kind: {
        case: "resource",
        value: create(ExtensionResourceOwnerSchema, {
          resourceId: `resource-${index}`,
          discoveredRevision: `sha256:${index.toString(16).padStart(64, "0")}`,
          resourceVersion: create(RevisionSchema, { value: BigInt(index) })
        })
      }
    }),
    source: ExtensionCatalogSource.LOCAL,
    installed: true,
    installState: ExtensionInstallState.INSTALLED,
    name,
    description: `${name} description`,
    enabled: true,
    sidebarSupported: false,
    sidebarVisible: false,
    setup: create(ExtensionSetupDescriptorSchema, {
      state: ExtensionSetupState.NOT_REQUIRED,
      revision: create(RevisionSchema, { value: 0n })
    }),
    useSupported: true
  });
}

describe("canonical image thumbnail network", () => {
  it("uses the authenticated generated source request and accepts only explicit bounded thumbnail or original-file outcomes", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example", serverId: "server", connectionId: "connection", deviceId: "phone", displayName: "Phone", authKey: "thumbnail-fixture-key" };
    const blob = create(BlobRefSchema, { blobId: "canonical", fileName: "image.png", mediaType: "image/png", byteSize: 100n, sha256Hex: "a".repeat(64) });
    const thumbnail = { data: Uint8Array.from([1, 2, 3]), mediaType: "image/webp", sha256Hex: "b".repeat(64), widthPixels: 512, heightPixels: 256, sourceWidthPixels: 2048, sourceHeightPixels: 1024 };
    let response = create(GetImageThumbnailResponseSchema, { sourceBlob: blob, result: { case: "thumbnail", value: thumbnail } });
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toBe("https://node.example/joko.v1.ArtifactService/GetImageThumbnail");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${credential.authKey}`);
      expect(fromBinary(GetImageThumbnailRequestSchema, new Uint8Array(init!.body as Uint8Array))).toMatchObject({ expectedSourceBlob: blob, maximumEdgePixels: 1024 });
      return new Response(toBinary(GetImageThumbnailResponseSchema, response), { status: 200, headers: { "content-type": "application/proto" } });
    });
    try {
      await expect(mobileNetwork.readImageThumbnail(credential, blob, 1024)).resolves.toMatchObject(thumbnail);
      for (const value of [ImageThumbnailUnavailableReason.UNSUPPORTED, ImageThumbnailUnavailableReason.INPUT_TOO_LARGE, ImageThumbnailUnavailableReason.RENDER_FAILED, ImageThumbnailUnavailableReason.BUSY]) {
        response = create(GetImageThumbnailResponseSchema, { sourceBlob: blob, result: { case: "unavailable", value } });
        await expect(mobileNetwork.readImageThumbnail(credential, blob, 1024)).resolves.toBeUndefined();
      }
      response = create(GetImageThumbnailResponseSchema, { sourceBlob: { ...blob, blobId: "foreign" }, result: { case: "thumbnail", value: thumbnail } });
      await expect(mobileNetwork.readImageThumbnail(credential, blob, 1024)).rejects.toThrow(/another canonical/u);
      response = create(GetImageThumbnailResponseSchema, { sourceBlob: blob, result: { case: "unavailable", value: ImageThumbnailUnavailableReason.UNSPECIFIED } });
      await expect(mobileNetwork.readImageThumbnail(credential, blob, 1024)).rejects.toThrow(/unknown/u);
      response = create(GetImageThumbnailResponseSchema, { sourceBlob: blob, result: { case: "thumbnail", value: { ...thumbnail, widthPixels: 1025 } } });
      await expect(mobileNetwork.readImageThumbnail(credential, blob, 1024)).rejects.toThrow(/bounds/u);
    } finally { fetcher.mockRestore(); }
  });
});
describe("complete Workspace HTML snapshot network", () => {
  it("requests only a short prefix before complete Workspace HTML paging and preserves both size boundaries", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "html-profile",
      origin: "https://node.example", serverId: "server", connectionId: "connection", deviceId: "phone", displayName: "Phone", authKey: "html-fixture-key" };
    const limits: bigint[] = [];
    const file = { workspaceId: "workspace", relativePath: "docs/large.html" };
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toBe("https://node.example/joko.v1.WorkspaceService/ReadWorkspaceFile");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer html-fixture-key");
      const request = fromBinary(ReadWorkspaceFileRequestSchema, new Uint8Array(init!.body as Uint8Array));
      expect(request).toMatchObject({ ...file, startByte: 0n, requireBlob: false, expectedRevision: { opaqueRevision: "meta:original" } });
      limits.push(request.maximumBytes);
      const response = create(ReadWorkspaceFileResponseSchema, { preview: {
        entry: { ...file, kind: FileKind.REGULAR, mediaType: "text/html", revision: request.expectedRevision },
        content: { case: "text", value: { utf8Text: "<!--", startByte: 0n, endByte: 4n, totalLines: 1 } }, truncated: true
      } });
      return new Response(toBinary(ReadWorkspaceFileResponseSchema, response), { headers: { "content-type": "application/proto" } });
    });
    try {
      const largest = BigInt(MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES);
      for (const byteSize of [2_097_152n, 2_097_153n, largest, largest + 1n]) {
        const revision = create(FileRevisionSchema, { opaqueRevision: "meta:original", byteSize });
        const preview = await mobileNetwork.readWorkspaceFile(credential, file.workspaceId, file.relativePath, revision);
        expect(preview.entry?.revision).toEqual(revision);
      }
      expect(limits).toEqual([2_097_152n, 65_536n, 65_536n, 2_097_152n]);
    } finally { fetcher.mockRestore(); }
  });

  it("binds an on-demand source check to its task generation and rejects inline, stale, partial or oversized receipts", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "html-profile", origin: "https://node.example", serverId: "server", connectionId: "connection",
      deviceId: "phone", displayName: "Phone", authKey: "html-fixture-key" };
    const file = { workspaceId: "workspace", relativePath: "docs/index.html", expectedRevision: "workspace-html-source:" + "a".repeat(64) };
    let requestFile = file;
    const source = { sessionGeneration: 7n, byteSize: 2_500_000n };
    let response = create(ReadWorkspaceHtmlSnapshotResponseSchema, { file, sourceByteSize: source.byteSize });
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer html-fixture-key");
      expect(fromBinary(ReadWorkspaceHtmlSnapshotRequestSchema, new Uint8Array(init!.body as Uint8Array))).toMatchObject({
        sessionId: "task", file: requestFile, sourceSessionGeneration: 7n
      });
      return new Response(toBinary(ReadWorkspaceHtmlSnapshotResponseSchema, response), { headers: { "content-type": "application/proto" } });
    });
    try {
      const check = () => mobileNetwork.readWorkspaceHtmlSnapshot(credential, "task", file, undefined, source);
      await expect(check()).resolves.toMatchObject({ file, html: "" });
      for (const receipt of [{ file }, { file, utf8Html: "partial", sourceByteSize: source.byteSize }, { file, sourceByteSize: source.byteSize + 1n },
        { file: { ...file, expectedRevision: "workspace-html-source:" + "b".repeat(64) }, sourceByteSize: source.byteSize }]) {
        response = create(ReadWorkspaceHtmlSnapshotResponseSchema, receipt);
        await expect(check()).rejects.toThrow(/mismatched/u);
      }
      requestFile = { ...file, expectedRevision: "" };
      response = create(ReadWorkspaceHtmlSnapshotResponseSchema, {
        file: { ...file, expectedRevision: "workspace-html:" + "c".repeat(64) }, utf8Html: "<p>text</p>" });
      await expect(mobileNetwork.readWorkspaceHtmlSnapshot(credential, "task", requestFile, undefined, source)).rejects.toThrow(/mismatched/u);
      await expect(mobileNetwork.readWorkspaceHtmlSnapshot(credential, "task", requestFile, undefined, { ...source, byteSize: 11n }))
        .rejects.toThrow(/mismatched/u);
    } finally { fetcher.mockRestore(); }
  });

  it("binds the generated authenticated snapshot to its task, path and exact opaque revision", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "html-profile", origin: "https://node.example", serverId: "server", connectionId: "connection",
      deviceId: "phone", displayName: "Phone", authKey: "html-fixture-key" };
    const file = { workspaceId: "workspace", relativePath: "docs/index.html", expectedRevision: "workspace-html:" + "a".repeat(64) };
    let response = create(ReadWorkspaceHtmlSnapshotResponseSchema, { file, utf8Html: "<!doctype html><p>HTML</p>" });
    const controller = new AbortController();
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toBe("https://node.example/joko.v1.WorkspaceService/ReadWorkspaceHtmlSnapshot");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer html-fixture-key");
      expect(init?.signal?.aborted).toBe(false);
      expect(fromBinary(ReadWorkspaceHtmlSnapshotRequestSchema, new Uint8Array(init!.body as Uint8Array))).toMatchObject({ sessionId: "task", file });
      return new Response(toBinary(ReadWorkspaceHtmlSnapshotResponseSchema, response), { headers: { "content-type": "application/proto" } });
    });
    try {
      await expect(mobileNetwork.readWorkspaceHtmlSnapshot(credential, "task", file, controller.signal)).resolves.toMatchObject({ file, html: response.utf8Html });
      for (const wrong of [{ ...file, workspaceId: "foreign" }, { ...file, relativePath: "other.html" }, { ...file, expectedRevision: "workspace-html:" + "b".repeat(64) }]) {
        response = create(ReadWorkspaceHtmlSnapshotResponseSchema, { file: wrong, utf8Html: "<p>HTML</p>" });
        await expect(mobileNetwork.readWorkspaceHtmlSnapshot(credential, "task", file)).rejects.toThrow(/mismatched/u);
      }
      response = create(ReadWorkspaceHtmlSnapshotResponseSchema, { file, utf8Html: "é".repeat(1_048_577) });
      await expect(mobileNetwork.readWorkspaceHtmlSnapshot(credential, "task", file)).rejects.toThrow(/mismatched/u);
      controller.abort(); await expect(mobileNetwork.readWorkspaceHtmlSnapshot(credential, "task", file, controller.signal)).rejects.toThrow();
    } finally { fetcher.mockRestore(); }
  });
});
import { projectMobileVoiceDictionarySnapshot, mobileVoiceDictionaryLearningRequest } from "./mobile-voice-dictionary-service";

vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digest: async (algorithm: string, bytes: BufferSource) => {
    if (algorithm !== "SHA-256" || !(bytes instanceof Uint8Array)) {
      throw new Error("The native digest requires a typed byte array.");
    }
    return Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer;
  }
}));

describe("mobile Workspace rewind reads", () => {
  it("collects complete generated checkpoint pages and reads an exact preview with the original credential and abort signal", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "rewind-profile", origin: "https://node.example", serverId: "node", connectionId: "connection",
      deviceId: "device", displayName: "Phone", authKey: "private-test-key" };
    const controller = new AbortController(); const tokens: string[] = [];
    const preview = create(WorkspaceRewindPreviewSchema, { previewId: "preview", workspaceId: "workspace", changeSetId: "second",
      safety: RewindSafety.SAFE, expiresAt: { seconds: 100n } });
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer private-test-key");
      expect(init?.signal?.aborted).toBe(false);
      const body = new Uint8Array(init?.body as Uint8Array);
      if (String(input).endsWith("ListWorkspaceChangeSets")) {
        const request = fromBinary(ListWorkspaceChangeSetsRequestSchema, body);
        expect(request.workspaceId).toBe("workspace"); expect(request.sessionId).toBe("task");
        tokens.push(request.page!.pageToken);
        return new Response(toBinary(ListWorkspaceChangeSetsResponseSchema, create(ListWorkspaceChangeSetsResponseSchema, {
          changeSets: [{ changeSetId: request.page!.pageToken ? "second" : "first", workspaceId: "workspace", sessionId: "task", runId: "run", capturedAt: { seconds: 1n } }],
          page: { nextPageToken: request.page!.pageToken ? "" : "next", totalSize: 2n }
        })), { headers: { "content-type": "application/proto" } });
      }
      expect(fromBinary(PreviewWorkspaceRewindRequestSchema, body)).toMatchObject({ workspaceId: "workspace", changeSetId: "second" });
      return new Response(toBinary(PreviewWorkspaceRewindResponseSchema, create(PreviewWorkspaceRewindResponseSchema, { preview })),
        { headers: { "content-type": "application/proto" } });
    });
    try {
      const sets = await mobileNetwork.listWorkspaceChangeSets(credential, "workspace", "task", controller.signal);
      expect(sets.map((value) => value.changeSetId)).toEqual(["first", "second"]); expect(tokens).toEqual(["", "next"]);
      await expect(mobileNetwork.previewWorkspaceRewind(credential, "workspace", "second", controller.signal)).resolves.toEqual(preview);
      controller.abort();
      await expect(mobileNetwork.previewWorkspaceRewind(credential, "workspace", "second", controller.signal)).rejects.toThrow(/aborted|canceled/u);
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally { fetcher.mockRestore(); }
  });

  it("rejects incomplete, cyclic, duplicate, changed or foreign checkpoint catalogs", async () => {
    const checkpoint = create(WorkspaceChangeSetSchema, { changeSetId: "checkpoint", workspaceId: "workspace", sessionId: "task", capturedAt: { seconds: 1n } });
    await expect(collectWorkspaceChangeSetPages("workspace", "task", async () => ({ changeSets: [checkpoint], nextPageToken: "", totalSize: 2n }))).rejects.toThrow(/incomplete/u);
    await expect(collectWorkspaceChangeSetPages("workspace", "task", async () => ({ changeSets: [checkpoint], nextPageToken: "next", totalSize: 2n }))).rejects.toThrow(/duplicate/u);
    await expect(collectWorkspaceChangeSetPages("workspace", "foreign", async () => ({ changeSets: [checkpoint], nextPageToken: "", totalSize: 1n }))).rejects.toThrow(/foreign/u);
    await expect(collectWorkspaceChangeSetPages("workspace", "task", async (token) => ({ changeSets: [create(WorkspaceChangeSetSchema, { ...checkpoint, changeSetId: token || "first" })],
      nextPageToken: token ? "" : "next", totalSize: token ? 3n : 2n }))).rejects.toThrow(/changing/u);
    await expect(collectWorkspaceChangeSetPages("workspace", "task", async (token) => ({ changeSets: token ? [] : [checkpoint], nextPageToken: "next", totalSize: 2n }))).rejects.toThrow(/cyclic/u);
  });
});

describe("mobile voice ephemeral requests", () => {
  it("loads voice service settings, uploads credentials only through a same-origin ticket, and keeps context separate", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "voice-profile", origin: "https://node.example", serverId: "voice-server", connectionId: "voice-connection", deviceId: "voice-device", displayName: "Phone", authKey: "voice-test-key" };
    const settings = create(VoiceInputServiceSettingsSchema, { protocol: VoiceInputTranscriptionProtocol.VOLCENGINE_SAUC,
      fallbackProtocol: VoiceInputTranscriptionProtocol.OPENAI_COMPATIBLE_BATCH, version: { revision: { value: 4n } },
      sauc: create(VoiceInputSaucSettingsSchema, { mode: VoiceInputSaucMode.STREAM_INPUT, authentication: VoiceInputSaucAuthentication.ACCESS_TOKEN, appId: "public-app" }) });
    let relativeEndpoint = "/credentials/input/voice-ticket";
    const calls: { url: string; body: Uint8Array; signal: AbortSignal | null | undefined }[] = [];
    let originalBytes: Uint8Array | undefined;
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input); const body = new Uint8Array(init?.body as Uint8Array);
      calls.push({ url, body, signal: init?.signal });
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${credential.authKey}`);
      if (init?.method === "PUT") { originalBytes = init.body as Uint8Array; return new Response(null, { status: 204 }); }
      const bytes = url.endsWith("GetSettings") ? toBinary(GetSettingsResponseSchema, create(GetSettingsResponseSchema, { settings: { voiceInput: settings } }))
        : url.endsWith("BeginCredentialUpload") ? toBinary(BeginCredentialUploadResponseSchema, create(BeginCredentialUploadResponseSchema, { ticket: { ticketId: "voice-ticket", relativeEndpoint, maximumBytes: 65_536n } }))
          : toBinary(TestVoiceInputConnectionResponseSchema, create(TestVoiceInputConnectionResponseSchema, { ok: true }));
      return new Response(bytes, { status: 200, headers: { "content-type": "application/proto" } });
    });
    try {
      await expect(mobileNetwork.getVoiceInputServiceSettings(credential)).resolves.toEqual(settings);
      await expect(mobileNetwork.uploadVoiceInputSecret(credential, "temporary-private-value", true)).resolves.toBe("voice-ticket");
      expect(fromBinary(BeginCredentialUploadRequestSchema, calls[1]!.body).providerId).toBe("");
      expect(calls[2]!.url).toBe("https://node.example/credentials/input/voice-ticket");
      expect(new TextDecoder().decode(calls[2]!.body)).toBe("temporary-private-value");
      expect(originalBytes?.every((byte) => byte === 0)).toBe(true);
      await expect(mobileNetwork.testVoiceInputConnection(credential)).resolves.toMatchObject({ ok: true });
      relativeEndpoint = "//other.example/credentials/input/voice-ticket";
      await expect(mobileNetwork.uploadVoiceInputSecret(credential, "private-value", false)).rejects.toThrow(/invalid/u);
      expect(calls.filter((call) => call.url.includes("other.example"))).toHaveLength(0);
      expect(mobileVoiceNetworkTesting.startRequest("context", "audio/pcm", undefined, { instructions: "refine" },
        { contextData: [{ text: " first\r\nsecond " }] })).toEqual({ requestId: "context", mimeType: "audio/pcm", refinementInstructions: "refine", recognitionContext: { contextData: [{ text: "first\nsecond" }] } });
    } finally { fetcher.mockRestore(); }
  });
  it("decodes the generated readonly stream and cancels its HTTP owner after a duplicate sequence or consumer return", async () => {
    const signals: AbortSignal[] = [];
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "voice-profile", origin: "https://node.example", serverId: "voice-server", connectionId: "voice-connection", deviceId: "voice-device", displayName: "Voice phone", authKey: "voice-test-key" };
    const readonly = create(WatchVoiceInputDictionaryReadOnlyResponseSchema, { sequence: 1n, dictionary: {
      revision: 4n, syncEnabled: false, entries: [], stateVector: { versions: [{ nodeId: "a", stamp: "0000000001.0000.a" }] }
    } });
    const message = toBinary(WatchVoiceInputDictionaryReadOnlyResponseSchema, readonly);
    const frame = new Uint8Array(5 + message.byteLength);
    new DataView(frame.buffer).setUint32(1, message.byteLength); frame.set(message, 5);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init); signals.push(request.signal);
      expect(request.headers.get("authorization")).toBe("Bearer voice-test-key");
      expect(request.url).toMatch(/\/WatchVoiceInputDictionaryReadOnly$/u);
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(frame); controller.enqueue(frame);
        request.signal.addEventListener("abort", () => controller.close(), { once: true });
      } }), { status: 200, headers: { "content-type": "application/connect+proto" } });
    });
    const request = new AbortController();
    const watch = () => mobileNetwork.watchVoiceInputDictionaryReadOnly(credential, request.signal);
    try {
      const stream = watch()[Symbol.asyncIterator]();
      await expect(stream.next()).resolves.toMatchObject({ done: false, value: { revision: 4n } });
      await expect(stream.next()).rejects.toThrow(/invalid/u);
      expect(signals[0]!.aborted).toBe(true);
      const resumed = watch()[Symbol.asyncIterator]();
      await expect(resumed.next()).resolves.toMatchObject({ done: false });
      await resumed.return?.();
      expect(signals[1]!.aborted).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { request.abort(); fetch.mockRestore(); }
  });
  it("maps active mobile dictionary RPCs with one credential and semantic expected revisions", async () => {
    const dictionary = dictionaryWireSnapshot();
    const responses = [
      ["GetVoiceInputDictionary", toBinary(GetVoiceInputDictionaryResponseSchema, create(GetVoiceInputDictionaryResponseSchema, { dictionary }))],
      ["ApplyVoiceInputDictionaryLearning", toBinary(ApplyVoiceInputDictionaryLearningResponseSchema, create(ApplyVoiceInputDictionaryLearningResponseSchema, { dictionary }))]
    ] as const;
    const requests: Array<{ method: string; body: Uint8Array }> = [];
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "voice-profile", origin: "https://node.example", serverId: "voice-server", connectionId: "voice-connection", deviceId: "voice-device", displayName: "Voice phone", authKey: "voice-test-key" };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      expect(request.headers.get("authorization")).toBe("Bearer voice-test-key");
      const response = responses.find(([method]) => request.url.endsWith(`/${method}`));
      if (!response) throw new Error("Unexpected dictionary RPC.");
      requests.push({ method: response[0], body: new Uint8Array(await request.arrayBuffer()) });
      return new Response(response[1], { status: 200, headers: { "content-type": "application/proto" } });
    });
    const actions = [{ action: "addCandidate", term: "VoiceKit", aliases: ["voice kit"], type: "productName", confidence: "high" }] as const;
    try {
      await expect(mobileNetwork.getVoiceInputDictionary(credential)).resolves.toMatchObject({
        revision: 4n, syncEnabled: true, dictionary: { entries: [{ id: "dictionary-one", text: "Joko", source: "manual", frequency: 2 }] }, refinementTerms: ["Joko"]
      });
      await mobileNetwork.applyVoiceInputDictionaryLearning(credential, 4n, actions);
      expect(requests.map((request) => request.method)).toEqual(responses.map(([method]) => method));
      const learning = fromBinary(ApplyVoiceInputDictionaryLearningRequestSchema, requests[1]!.body);
      expect(learning).toMatchObject({ expectedRevision: 4n, actions: [{ action: VoiceInputDictionaryLearningActionType.ADD_CANDIDATE, termType: VoiceInputDictionaryTermType.PRODUCT_NAME, confidence: VoiceInputDictionaryLearningConfidence.HIGH }] });
      expect(Object.keys(learning).sort()).toEqual(["$typeName", "actions", "expectedRevision"]);
    } finally { fetch.mockRestore(); }
  });

  it.each(["missing", "revision", "source", "count", "timestamp", "duplicate", "refinement", "canonical"] as const)("rejects a service dictionary with invalid %s", (invalid) => {
    const value = dictionaryWireSnapshot();
    if (invalid === "revision") value.revision = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
    if (invalid === "source") value.entries[0]!.source = VoiceInputDictionaryEntrySource.UNSPECIFIED;
    if (invalid === "count") value.entries[0]!.frequency = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
    if (invalid === "timestamp") value.entries[0]!.updatedAt = undefined;
    if (invalid === "duplicate") value.entries.push(value.entries[0]!);
    if (invalid === "refinement") value.refinementTerms = ["NotInDictionary"];
    if (invalid === "canonical") value.entries[0]!.text = " Joko ";
    expect(() => projectMobileVoiceDictionarySnapshot(invalid === "missing" ? undefined : value)).toThrow(/dictionary/u);
  });

  it("preserves manual intent under automatic suppression and rejects malformed learning actions", () => {
    const value = dictionaryWireSnapshot(); value.suppressedAutomaticTerms = ["Joko"];
    expect(projectMobileVoiceDictionarySnapshot(value).dictionary).toMatchObject({ entries: [{ text: "Joko", source: "manual" }], suppressedAutomaticTexts: ["Joko"] });
    expect(() => mobileVoiceDictionaryLearningRequest([])).toThrow(/action count/u);
    const action = { action: "addEntry", term: "Joko", aliases: [], type: "productName", confidence: "high" } as const;
    expect(() => mobileVoiceDictionaryLearningRequest([action, action, action, action])).toThrow(/action count/u);
    expect(() => mobileVoiceDictionaryLearningRequest([{ ...action, action: "constructor" as typeof action.action }])).toThrow(/learning action/u);
  });

  it("projects ephemeral evidence and instructions without a client dictionary override", () => {
    expect(mobileVoiceNetworkTesting.adviceRequest({
      beforeText: "voice kit",
      afterText: "VoiceKit",
      rawTranscriptText: "voice kid",
      locale: "en-US",
      existingEntries: [{ term: "Existing", source: "automatic", frequency: 2,
        aliases: [{ text: "existing", count: 1 }] }],
      existingCandidates: [{ term: "Candidate", evidenceCount: 3, aliases: [] }]
    })).toEqual({
      beforeText: "voice kit",
      afterText: "VoiceKit",
      rawTranscriptText: "voice kid",
      locale: "en-US",
      existingEntries: [{ term: "Existing", source: VoiceInputDictionaryEntrySource.AUTOMATIC, frequency: 2,
        aliases: [{ text: "existing", count: 1 }] }],
      existingCandidates: [{ term: "Candidate", evidenceCount: 3, aliases: [] }]
    });
    expect(mobileVoiceNetworkTesting.startRequest("request", "audio/pcm", "en-US", {
      instructions: "Keep commands verbatim."
    })).toEqual({
      requestId: "request", mimeType: "audio/pcm", locale: "en-US",
      refinementInstructions: "Keep commands verbatim."
    });
    expect(mobileVoiceNetworkTesting.startRequest("request", "audio/pcm", undefined, undefined))
      .toEqual({ requestId: "request", mimeType: "audio/pcm" });
  });

  it("fails closed on malformed or unspecified advisor actions", () => {
    expect(mobileVoiceNetworkTesting.projectAction({
      action: VoiceInputDictionaryLearningActionType.ADD_ENTRY,
      term: " VoiceKit ",
      aliases: [" voice kit "],
      termType: VoiceInputDictionaryTermType.PRODUCT_NAME,
      confidence: VoiceInputDictionaryLearningConfidence.HIGH
    })).toEqual({
      action: "addEntry", term: "VoiceKit", aliases: ["voice kit"], type: "productName", confidence: "high"
    });
    expect(() => mobileVoiceNetworkTesting.projectAction({
      action: VoiceInputDictionaryLearningActionType.UNSPECIFIED,
      term: "VoiceKit",
      aliases: ["voice kit"],
      termType: VoiceInputDictionaryTermType.PRODUCT_NAME,
      confidence: VoiceInputDictionaryLearningConfidence.HIGH
    })).toThrow(/unspecified voice dictionary action/i);
    expect(() => mobileVoiceNetworkTesting.projectAction({
      action: VoiceInputDictionaryLearningActionType.ADD_ENTRY,
      term: "VoiceKit",
      aliases: [],
      termType: VoiceInputDictionaryTermType.PRODUCT_NAME,
      confidence: VoiceInputDictionaryLearningConfidence.HIGH
    })).toThrow(/invalid voice dictionary aliases/i);
    expect(() => mobileVoiceNetworkTesting.projectAction({
      action: 99 as VoiceInputDictionaryLearningActionType,
      term: "VoiceKit",
      aliases: ["voice kit"],
      termType: VoiceInputDictionaryTermType.PRODUCT_NAME,
      confidence: VoiceInputDictionaryLearningConfidence.HIGH
    })).toThrow(/invalid voice dictionary action/i);
    expect(() => mobileVoiceNetworkTesting.adviceRequest({
      beforeText: "b".repeat(2_001), afterText: "VoiceKit", existingEntries: [], existingCandidates: []
    })).toThrow(/ephemeral request limit/i);
  });

  it("accepts only bounded advisor actions grounded in the exact correction", () => {
    const draft = {
      beforeText: "Use voice kit today", afterText: "Use VoiceKit today",
      rawTranscriptText: "use voice kid today", existingEntries: [], existingCandidates: []
    } as const;
    const action = {
      action: VoiceInputDictionaryLearningActionType.ADD_ENTRY,
      term: "VoiceKit",
      aliases: ["voice kit"],
      termType: VoiceInputDictionaryTermType.PRODUCT_NAME,
      confidence: VoiceInputDictionaryLearningConfidence.HIGH
    } as const;
    expect(mobileVoiceNetworkTesting.projectAdvice([action], draft)).toMatchObject([{ term: "VoiceKit" }]);
    expect(() => mobileVoiceNetworkTesting.projectAdvice([{ ...action, term: "Other" }], draft))
      .toThrow(/ungrounded voice dictionary evidence/i);
    expect(() => mobileVoiceNetworkTesting.projectAdvice([{ ...action, aliases: ["unheard"] }], draft))
      .toThrow(/ungrounded voice dictionary evidence/i);
    expect(() => mobileVoiceNetworkTesting.projectAdvice([action, action, action, action], draft))
      .toThrow(/too many voice dictionary actions/i);
  });
});

function dictionaryWireSnapshot() {
  return create(VoiceInputDictionarySnapshotSchema, {
    revision: 4n, syncEnabled: true,
    entries: [{ entryId: "dictionary-one", text: "Joko", source: VoiceInputDictionaryEntrySource.MANUAL, frequency: 2n,
      aliases: [{ text: "jo ko", count: 1n, lastSeenAt: { seconds: 1n, nanos: 0 } }],
      createdAt: { seconds: 1n, nanos: 0 }, updatedAt: { seconds: 2n, nanos: 0 } }],
    candidates: [], suppressedAutomaticTerms: [], refinementTerms: ["Joko"]
  });
}

function matches(count: number, offset = 0) {
  return Array.from({ length: count }, (_, index) => create(SessionMessageSearchMatchSchema, {
    sessionId: `session-${offset + index}`,
    eventId: `event-${offset + index}`
  }));
}

describe("mobile message-search paging", () => {
  it("collects every authoritative page in order", async () => {
    const readPage = vi.fn(async (pageToken: string) => pageToken === ""
      ? { matches: matches(100), nextPageToken: "page-2", totalSize: 101n }
      : { matches: matches(1, 100), nextPageToken: "", totalSize: 101n });

    const result = await collectSessionMessageSearchPages(readPage);

    expect(readPage.mock.calls).toEqual([[""], ["page-2"]]);
    expect(result.matches).toHaveLength(101);
    expect(result.matches[100]?.sessionId).toBe("session-100");
    expect(result.poolCapped).toBe(false);
  });

  it("filters legacy querySyntaxVersion < 1 explicit responses and reports poolCapped across page caps", async () => {
    const legacyPages = vi.fn(async () => ({
      matches: [
        create(SessionMessageSearchMatchSchema, { sessionId: "split", eventId: "e1", snippet: "login succeeded" }),
        create(SessionMessageSearchMatchSchema, { sessionId: "hit", eventId: "e2", snippet: "login error after cache refresh" })
      ],
      nextPageToken: "",
      totalSize: 2n,
      poolCapped: false,
      vectorUsed: true,
      querySyntaxVersion: 0
    }));
    const legacy = await collectSessionMessageSearchPages(legacyPages, '"login error" + cache');
    expect(legacy.matches.map(item => item.sessionId)).toEqual(["hit"]);
    expect(legacy.poolCapped).toBe(true);
    expect(legacy.vectorUsed).toBe(false);

    const cappedPages = vi.fn(async (pageToken: string) => ({
      matches: matches(100, pageToken === "" ? 0 : 100),
      nextPageToken: pageToken === "" ? "page-2" : "page-3",
      totalSize: 300n,
      poolCapped: false,
      querySyntaxVersion: 1
    }));
    const capped = await collectSessionMessageSearchPages(cappedPages, "needle", 2);
    expect(cappedPages).toHaveBeenCalledTimes(2);
    expect(capped.matches).toHaveLength(200);
    expect(capped.poolCapped).toBe(true);
    expect(capped.querySyntaxVersion).toBe(1);
  });

  it("rejects repeated cursors instead of looping or accepting partial results", async () => {
    const readPage = vi.fn(async (pageToken: string) => ({
      matches: matches(100, pageToken === "" ? 0 : 100),
      nextPageToken: "repeat",
      totalSize: 201n
    }));

    await expect(collectSessionMessageSearchPages(readPage)).rejects.toThrow("invalid message-search page sequence");
    expect(readPage).toHaveBeenCalledTimes(2);
  });
});

describe("mobile Automation paging", () => {
  it("collects every Schedule page with one stable total and unique identity", async () => {
    const first = create(ScheduleSchema, { scheduleId: "schedule-1" });
    const second = create(ScheduleSchema, { scheduleId: "schedule-2" });
    const readPage = vi.fn(async (token: string) => token === ""
      ? { schedules: [first], nextPageToken: "next", totalSize: 2n }
      : { schedules: [second], nextPageToken: "", totalSize: 2n });

    await expect(collectSchedulePages(readPage)).resolves.toEqual([first, second]);
    expect(readPage.mock.calls).toEqual([[""], ["next"]]);
  });

  it("rejects Schedule cursor cycles, total drift, duplicates and incomplete results", async () => {
    const value = create(ScheduleSchema, { scheduleId: "schedule" });
    await expect(collectSchedulePages(async (token) => ({
      schedules: [token === "" ? value : create(ScheduleSchema, { scheduleId: "other" })],
      nextPageToken: "repeat",
      totalSize: 3n
    }))).rejects.toThrow(/cyclic Automation catalog/);
    await expect(collectSchedulePages(async (token) => token === ""
      ? { schedules: [value], nextPageToken: "next", totalSize: 2n }
      : { schedules: [create(ScheduleSchema, { scheduleId: "other" })], nextPageToken: "", totalSize: 3n }))
      .rejects.toThrow(/changed while paging/);
    await expect(collectSchedulePages(async () => ({
      schedules: [value, value], nextPageToken: "", totalSize: 2n
    }))).rejects.toThrow(/duplicate or missing/);
    await expect(collectSchedulePages(async () => ({
      schedules: [value], nextPageToken: "", totalSize: 2n
    }))).rejects.toThrow(/incomplete Automation catalog/);
    await expect(collectSchedulePages(async () => ({
      schedules: [value], nextPageToken: "bad\u0001cursor", totalSize: 2n
    }))).rejects.toThrow(/invalid Automation catalog metadata/);
  });

  it("validates history cursor metadata and page-local trigger identity", () => {
    const item = create(ScheduleRunHistorySchema, { triggerId: "trigger" });
    expect(validateScheduleHistoryPage("schedule", "", {
      history: [item], nextPageToken: "next", totalSize: 2n
    })).toEqual({ history: [item], nextPageToken: "next", totalSize: 2 });
    expect(() => validateScheduleHistoryPage("schedule", "next", {
      history: [item], nextPageToken: "next", totalSize: 2n
    })).toThrow(/invalid Automation history page metadata/);
    expect(() => validateScheduleHistoryPage("schedule", "", {
      history: [item, item], nextPageToken: "", totalSize: 2n
    })).toThrow(/duplicate or missing/);
    expect(() => validateScheduleHistoryPage("schedule", "", {
      history: [item], nextPageToken: "x".repeat(4_097), totalSize: 2n
    })).toThrow(/invalid Automation history page metadata/);
  });

  it("requests sparse profiles only for task creation and rejects a different project or an ambiguous catalog", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", serverId: "server",
      deviceId: "phone", connectionId: "connection", origin: "https://node.example", displayName: "Node", authKey: "fixture-only" };
    const selection = { id: "client", revision: "a".repeat(64) };
    const response = create(ProbeTargetWorktreeResponseSchema, { targetId: "project", eligibility: WorktreeEligibility.ELIGIBLE,
      onDemandAvailable: true, repositoryRootDisplay: "/original/repository",
      sparseProfiles: { defaultProfile: "client", profiles: [{ selection, label: "Client", pathCount: 2 }] } });
    const reads: boolean[] = [];
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toBe("https://node.example/joko.v1.WorktreeService/ProbeTargetWorktree");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-only");
      const request = fromBinary(ProbeTargetWorktreeRequestSchema, new Uint8Array(init?.body as Uint8Array));
      expect(request.targetId).toBe("project");
      reads.push(request.includeSparseProfiles);
      return new Response(toBinary(ProbeTargetWorktreeResponseSchema, response), { headers: { "content-type": "application/proto" } });
    });
    const load = () => mobileNetwork.probeTargetWorktree(credential, "project", undefined, true);
    try {
      expect((await mobileNetwork.probeTargetWorktree(credential, "project")).sparseProfiles).toBeUndefined();
      const task = await load();
      expect(task.repositoryRoot).toBe("/original/repository");
      expect(task.onDemandAvailable).toBe(true);
      expect(task.sparseProfiles).toEqual({ defaultProfile: "client", unavailable: false, profiles: [{ selection, label: "Client", pathCount: 2 }] });
      response.sparseProfiles!.profiles.push(response.sparseProfiles!.profiles[0]!);
      await expect(load()).rejects.toThrow(/catalog is invalid/);
      response.targetId = "other";
      await expect(load()).rejects.toThrow(/another Target/);
      expect(reads).toEqual([false, true, true, true]);
    } finally { fetcher.mockRestore(); }
  });

  it("reads branch sync status on the selected project, submits its exact revision and only polls by operation", async () => {
    const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", serverId: "server",
      deviceId: "phone", connectionId: "connection", origin: "https://node.example", displayName: "Node", authKey: "fixture-only" };
    const targetId = "project", sourceRef = "refs/remotes/origin/review", expectedRevision = "a".repeat(64), operationId = "branch-operation";
    const status = { branch: sourceRef, remoteOnly: true, revision: expectedRevision, remote: "origin", remoteBranch: "review" };
    const calls: string[] = [];
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-only");
      const method = String(input).split("/joko.v1.WorktreeService/")[1]!;
      calls.push(method);
      const body = new Uint8Array(init?.body as Uint8Array);
      const reply = (bytes: Uint8Array) => new Response(Uint8Array.from(bytes), { headers: { "content-type": "application/proto" } });
      if (method === "GetTargetWorktreeBranchStatus") {
        expect(fromBinary(GetTargetWorktreeBranchStatusRequestSchema, body)).toMatchObject({ targetId, sourceRef });
        return reply(toBinary(GetTargetWorktreeBranchStatusResponseSchema, create(GetTargetWorktreeBranchStatusResponseSchema, { status })));
      }
      if (method === "SyncTargetWorktreeBranch") {
        expect(fromBinary(SyncTargetWorktreeBranchRequestSchema, body)).toMatchObject({ targetId, sourceRef, operationId, expectedRevision, rebase: false });
        return reply(toBinary(SyncTargetWorktreeBranchResponseSchema, create(SyncTargetWorktreeBranchResponseSchema, { operation: { operationId, pending: true } })));
      }
      expect(fromBinary(GetWorktreeBranchSyncOperationRequestSchema, body).operationId).toBe(operationId);
      return reply(toBinary(GetWorktreeBranchSyncOperationResponseSchema, create(GetWorktreeBranchSyncOperationResponseSchema,
        { operation: { operationId, updated: 1, status } })));
    });
    try {
      const api = mobileNetwork.worktreeBranchRpc!(credential, targetId), signal = new AbortController().signal;
      expect(await api.status(sourceRef, signal)).toMatchObject(status);
      expect(await api.sync(sourceRef, expectedRevision, operationId, signal)).toMatchObject({ pending: true, operationId });
      expect(await api.operation(operationId, signal)).toMatchObject({ pending: false, status, updated: 1 });
      expect(calls).toEqual(["GetTargetWorktreeBranchStatus", "SyncTargetWorktreeBranch", "GetWorktreeBranchSyncOperation"]);
    } finally { fetcher.mockRestore(); }
  });

  it("collects complete Worktree sources and rejects duplicate refs", async () => {
    const first = { ref: "refs/heads/main", commit: "abc", displayName: "main", remote: false, current: true };
    const second = { ref: "refs/remotes/origin/release", commit: "def", displayName: "origin/release", remote: true, current: false };
    await expect(collectTargetWorktreeSourcePages(async (token) => token === ""
      ? { sources: [first], nextPageToken: "next", totalSize: 2n }
      : { sources: [second], nextPageToken: "", totalSize: 2n })).resolves.toEqual([first, second]);
    await expect(collectTargetWorktreeSourcePages(async () => ({
      sources: [first, first], nextPageToken: "", totalSize: 2n
    }))).rejects.toThrow(/duplicate or invalid Worktree source/);
  });
});

describe("mobile Workspace and Artifact paging", () => {
  it("collects a complete stable hidden-inclusive document directory", async () => {
    const first = create(WorkspaceEntrySchema, {
      workspaceId: "workspace", relativePath: ".hidden", displayName: ".hidden",
      kind: FileKind.REGULAR, hidden: true, revision: { opaqueRevision: "file-1", byteSize: 1n }
    });
    const second = create(WorkspaceEntrySchema, {
      workspaceId: "workspace", relativePath: "folder", displayName: "folder", kind: FileKind.DIRECTORY
    });
    const readPage = vi.fn(async (token: string) => token === ""
      ? { entries: [first], nextPageToken: "second", totalSize: 2n, revision: "directory-4" }
      : { entries: [second], nextPageToken: "", totalSize: 2n, revision: "directory-4" });

    await expect(collectWorkspaceDirectoryPages("workspace", "", readPage)).resolves.toEqual({
      entries: [first, second], revision: "directory-4"
    });
    expect(readPage.mock.calls).toEqual([[""], ["second"]]);
  });

  it("rejects directory revision drift, duplicate paths and incomplete pagination", async () => {
    const entry = create(WorkspaceEntrySchema, {
      workspaceId: "workspace", relativePath: "file.txt", kind: FileKind.REGULAR,
      revision: { opaqueRevision: "file-1" }
    });
    await expect(collectWorkspaceDirectoryPages("workspace", "", async (token) => token === ""
      ? { entries: [entry], nextPageToken: "next", totalSize: 2n, revision: "one" }
      : { entries: [entry], nextPageToken: "", totalSize: 2n, revision: "two" }))
      .rejects.toThrow(/changed while paging/);
    await expect(collectWorkspaceDirectoryPages("workspace", "", async () => ({
      entries: [entry], nextPageToken: "", totalSize: 2n, revision: "one"
    }))).rejects.toThrow(/incomplete workspace directory/);
    await expect(collectWorkspaceDirectoryPages("workspace", "", async () => ({
      entries: [entry, entry], nextPageToken: "", totalSize: 2n, revision: "one"
    }))).rejects.toThrow(/invalid workspace directory/);
  });

  it("collects literal content matches only under one stable revision and cursor sequence", async () => {
    const revision = create(FileRevisionSchema, { opaqueRevision: "file-7", byteSize: 12n });
    const match = create(WorkspaceSearchMatchSchema, { relativePath: "src/a+b.ts", revision, linePreview: "a+b" });
    const result = await collectWorkspaceSearchPages("workspace", async () => ({
      matches: [match], nextPageToken: "", totalSize: 1n, revision: "search-8", truncated: true, totalFiles: 1n
    }));
    expect(result).toEqual({ matches: [match], revision: "search-8", truncated: true, totalFiles: 1 });

    await expect(collectWorkspaceSearchPages("workspace", async () => ({
      matches: [match], nextPageToken: "same", totalSize: 2n, revision: "search-8", truncated: false, totalFiles: 2n
    }))).rejects.toThrow(/cyclic workspace-search page token/);
  });

  it("keeps 501 stable content matches when the last page clears the continuation flag", async () => {
    const revision = create(FileRevisionSchema, { opaqueRevision: "sha256:fixture:5010", byteSize: 5_010n });
    const entryRevision = create(FileRevisionSchema, { opaqueRevision: "remote-meta:report", byteSize: 5_010n });
    const matches = Array.from({ length: 501 }, (_value, index) => create(WorkspaceSearchMatchSchema, {
      relativePath: "report.txt", revision, entryRevision, linePreview: `match ${index + 1}`
    }));
    const readPage = vi.fn(async (token: string) => ({
      matches: token === "" ? matches.slice(0, 500) : matches.slice(500), nextPageToken: token === "" ? "second" : "",
      totalSize: 501n, totalFiles: 1n, revision: "search-501", truncated: token === ""
    }));
    await expect(collectWorkspaceSearchPages("workspace", readPage)).resolves.toEqual({
      matches, revision: "search-501", truncated: false, totalFiles: 1
    });
    expect(readPage.mock.calls).toEqual([[""], ["second"]]);

    await expect(collectWorkspaceSearchPages("workspace", async token => ({
      ...await readPage(token), ...(token === "" ? {} : { revision: "updated-search" })
    }))).rejects.toThrow(/changed while paging/u);
    await expect(collectWorkspaceSearchPages("workspace", async token => ({
      ...await readPage(token), ...(token === "" ? {} : { matches: [create(WorkspaceSearchMatchSchema, { ...matches[500]!,
        entryRevision: { ...entryRevision, opaqueRevision: "remote-meta:new-report" } })] })
    }))).rejects.toThrow(/file changed while search results were paging/u);
  });

  it("accepts only canonical Artifacts owned by the requested task", async () => {
    const artifact = create(ArtifactSchema, {
      artifactId: "artifact-1", sessionId: "session", kind: ArtifactKind.FILE, title: "Export"
    });
    const page = { artifacts: [artifact], nextPageToken: "", totalSize: 1n, revision: "artifacts-1" };
    const original = await collectArtifactPages("session", async () => page);
    expect(original).toEqual({ artifacts: [artifact], revision: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u) });
    await expect(collectArtifactPages("session", async () => ({ ...page, revision: "artifacts-2" }))).resolves.toEqual(original);
    const changed = await collectArtifactPages("session", async () => ({
      ...page, artifacts: [create(ArtifactSchema, { ...artifact, title: "Updated export" })]
    }));
    expect(changed.revision).not.toBe(original.revision);
    await expect(collectArtifactPages("session", async token => token === "" ? {
      ...page, nextPageToken: "second", totalSize: 2n
    } : {
      ...page, artifacts: [create(ArtifactSchema, { ...artifact, artifactId: "artifact-2" })], revision: "drift", totalSize: 2n
    })).rejects.toThrow(/changed while paging/u);
    await expect(collectArtifactPages("other", async () => ({
      artifacts: [artifact], nextPageToken: "", totalSize: 1n, revision: "artifacts-1"
    }))).rejects.toThrow(/invalid Artifact catalog/);
  });

  it("accepts only exact unique live-task Resource catalog identities", () => {
    const resource = create(SessionResourceSchema, {
      sessionId: "session", resourceId: "resource", kind: ResourceKind.SKILL, name: "Skill", version: "1.0.0",
      discoveredRevision: "sha256:resource", resourceVersion: 7n, runtimeGeneration: 9n
    });
    expect(assertSessionResourceCatalog("session", [resource])).toEqual([resource]);
    expect(() => assertSessionResourceCatalog("other", [resource])).toThrow(/invalid task Resource catalog/);
    expect(() => assertSessionResourceCatalog("session", [resource, resource])).toThrow(/invalid task Resource catalog/);
    expect(() => assertSessionResourceCatalog("session", [create(SessionResourceSchema, {
      ...resource, discoveredRevision: " revision"
    })])).toThrow(/invalid task Resource catalog/);
    expect(() => assertSessionResourceCatalog("session", [create(SessionResourceSchema, {
      ...resource, kind: ResourceKind.THEME
    })])).toThrow(/invalid task Resource catalog/);
  });

  it("collects a stable cross-task Artifact reference catalog and filters expired entries", async () => {
    const active = artifactReference("active", "source-one", { seconds: 100n });
    const expired = artifactReference("expired", "source-two", { seconds: 9n });
    const result = await collectArtifactReferencePages(async () => ({
      artifacts: [active, expired], nextPageToken: "", totalSize: 2n, revision: "references-4"
    }), 10_000);

    expect(result).toEqual({ artifacts: [active], revision: "references-4" });
  });

  it("retries Artifact reference revision drift once and rejects cycles and duplicate exact identities", async () => {
    const first = artifactReference("first", "source");
    const second = artifactReference("second", "source");
    let attempt = 0;
    const readPage = vi.fn(async (token: string) => {
      if (token === "") {
        attempt += 1;
        return { artifacts: [first], nextPageToken: "next", totalSize: 2n, revision: `revision-${attempt}` };
      }
      return { artifacts: [second], nextPageToken: "", totalSize: 2n,
        revision: attempt === 1 ? "drifted" : `revision-${attempt}` };
    });
    await expect(collectArtifactReferencePages(readPage)).resolves.toEqual({
      artifacts: [first, second], revision: "revision-2"
    });
    expect(readPage.mock.calls).toEqual([[""], ["next"], [""], ["next"]]);

    await expect(collectArtifactReferencePages(async () => ({
      artifacts: [first], nextPageToken: "repeat", totalSize: 3n, revision: "stable"
    }))).rejects.toThrow(/cyclic Artifact reference catalog page token/);
    await expect(collectArtifactReferencePages(async () => ({
      artifacts: [first, first], nextPageToken: "", totalSize: 2n, revision: "stable"
    }))).rejects.toThrow(/invalid Artifact reference catalog identity/);
  });

  it("requires the response to match every field of the observed FileRevision", () => {
    const revision = create(FileRevisionSchema, {
      opaqueRevision: "file-9", sha256Hex: "a".repeat(64), byteSize: 4n,
      modifiedAt: { seconds: 10n, nanos: 12 }
    });
    const preview = create(FilePreviewSchema, {
      entry: { workspaceId: "workspace", relativePath: "src/file.txt", kind: FileKind.REGULAR,
        mediaType: "text/plain", revision },
      content: { case: "text", value: { utf8Text: "test", startByte: 0n, endByte: 4n, totalLines: 1 } }
    });
    expect(assertWorkspaceFilePreview("workspace", "src/file.txt", revision, preview)).toBe(preview);
    expect(() => assertWorkspaceFilePreview("workspace", "src/file.txt", create(FileRevisionSchema, {
      ...revision, byteSize: 5n
    }), preview)).toThrow(/mismatched workspace file preview/);

    const listed = create(FileRevisionSchema, {
      opaqueRevision: "meta:listed", byteSize: 4n, modifiedAt: revision.modifiedAt
    });
    const digest = "b".repeat(64);
    const contentRevision = create(FileRevisionSchema, {
      opaqueRevision: `sha256:${digest}:4`, sha256Hex: digest, byteSize: 4n,
      modifiedAt: revision.modifiedAt
    });
    const upgraded = create(FilePreviewSchema, {
      entry: create(WorkspaceEntrySchema, { ...preview.entry!, revision: contentRevision }),
      content: preview.content
    });
    expect(assertWorkspaceFilePreview("workspace", "src/file.txt", listed, upgraded)).toBe(upgraded);
    expect(() => assertWorkspaceFilePreview("workspace", "src/file.txt", listed, create(FilePreviewSchema, {
      entry: create(WorkspaceEntrySchema, {
        ...preview.entry!,
        revision: create(FileRevisionSchema, {
          ...contentRevision,
          opaqueRevision: `sha256:${"d".repeat(64)}:4`
        })
      }),
      content: preview.content
    }))).toThrow(/mismatched workspace file preview/);
    expect(() => assertWorkspaceFilePreview("workspace", "src/file.txt", create(FileRevisionSchema, {
      ...listed, sha256Hex: "c".repeat(64)
    }), upgraded)).toThrow(/mismatched workspace file preview/);
  });

  it("accepts only a complete content-addressed Workspace Blob", () => {
    const digest = "b".repeat(64);
    const listed = create(FileRevisionSchema, {
      opaqueRevision: "meta:listed", byteSize: 4n, modifiedAt: { seconds: 10n }
    });
    const contentRevision = create(FileRevisionSchema, {
      opaqueRevision: `sha256:${digest}:4`, sha256Hex: digest, byteSize: 4n,
      modifiedAt: listed.modifiedAt
    });
    const blob = create(BlobRefSchema, {
      blobId: "blob-workspace", fileName: "file.txt", mediaType: "text/plain",
      byteSize: 4n, sha256Hex: digest
    });
    const preview = create(FilePreviewSchema, {
      entry: {
        workspaceId: "workspace", relativePath: "src/file.txt", displayName: "file.txt",
        kind: FileKind.REGULAR, mediaType: "text/plain", revision: contentRevision
      },
      content: { case: "blob", value: blob }
    });

    expect(assertMaterializedWorkspaceBlob("workspace", "src/file.txt", listed, preview)).toEqual({
      entry: preview.entry,
      blob
    });
    expect(() => assertMaterializedWorkspaceBlob("workspace", "src/file.txt", listed, create(FilePreviewSchema, {
      ...preview,
      truncated: true
    }))).toThrow(/mismatched complete Workspace Blob/);
    expect(() => assertMaterializedWorkspaceBlob("workspace", "src/file.txt", listed, create(FilePreviewSchema, {
      ...preview,
      content: { case: "text", value: create(TextFilePreviewSchema, {
        utf8Text: "test", startByte: 0n, endByte: 4n, totalLines: 1
      }) }
    }))).toThrow(/mismatched complete Workspace Blob/);
    expect(() => assertMaterializedWorkspaceBlob("workspace", "src/file.txt", listed, create(FilePreviewSchema, {
      ...preview,
      content: { case: "blob", value: create(BlobRefSchema, { ...blob, mediaType: "application/json" }) }
    }))).toThrow(/mismatched complete Workspace Blob/);
  });
});

function artifactReference(
  artifactId: string,
  sessionId: string,
  expiresAt?: { readonly seconds: bigint; readonly nanos?: number }
) {
  return create(ArtifactSchema, {
    artifactId,
    sessionId,
    kind: ArtifactKind.TOOL_RESULT,
    title: `${artifactId}.txt`,
    blob: create(BlobRefSchema, {
      blobId: `blob-${artifactId}`,
      fileName: `${artifactId}.txt`,
      mediaType: "text/plain",
      byteSize: 4n,
      sha256Hex: "a".repeat(64)
    }),
    createdAt: { seconds: 1n },
    ...(expiresAt === undefined ? {} : { expiresAt })
  });
}

describe("authenticated mobile Blob downloads", () => {
  const hash = "b".repeat(64);
  const blob = create(BlobRefSchema, {
    blobId: "blob-1", fileName: "image.png", mediaType: "image/png", byteSize: 4n, sha256Hex: hash
  });
  const ticket = create(BlobTransferTicketSchema, {
    ticketId: "ticket-1", blobId: blob.blobId, direction: TransferDirection.DOWNLOAD,
    relativeEndpoint: "/v1/blobs/ticket-1", maximumBytes: blob.byteSize, requiredMediaType: blob.mediaType,
    expiresAt: { seconds: 4_102_444_800n }
  });
  const response = (body = new Uint8Array([1, 2, 3, 4]), mediaType = "image/png", length = "4") => new Response(body, {
    status: 200, headers: { "content-type": mediaType, "content-length": length }
  });

  it("uses an authenticated same-origin one-time endpoint and verifies length, MIME and SHA-256", async () => {
    const fetcher = vi.fn(async () => response());
    const result = await downloadVerifiedBlob(
      { origin: "https://node.example", authKey: "secret" },
      blob,
      ticket,
      undefined,
      fetcher as unknown as typeof fetch,
      async () => hash
    );

    expect(result).toEqual({ bytes: new Uint8Array([1, 2, 3, 4]), mediaType: "image/png" });
    expect(fetcher).toHaveBeenCalledWith("https://node.example/v1/blobs/ticket-1", expect.objectContaining({
      headers: { authorization: "Bearer secret" }, cache: "no-store"
    }));
  });

  it("verifies downloaded bytes through the native typed-array digest boundary", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const exactBlob = create(BlobRefSchema, { ...blob, sha256Hex: createHash("sha256").update(bytes).digest("hex") });
    const result = await downloadVerifiedBlob(
      { origin: "https://node.example", authKey: "secret" }, exactBlob, ticket, undefined,
      vi.fn(async () => response(bytes)) as unknown as typeof fetch
    );
    expect(result).toEqual({ bytes, mediaType: "image/png" });
  });

  it("fails closed before display for ticket, endpoint, response and digest mismatches", async () => {
    const fetcher = vi.fn(async () => response());
    await expect(downloadVerifiedBlob({ origin: "https://node.example", authKey: "secret" }, blob,
      create(BlobTransferTicketSchema, { ...ticket, blobId: "other" }), undefined,
      fetcher as unknown as typeof fetch, async () => hash)).rejects.toThrow(/mismatched Blob download ticket/);
    await expect(downloadVerifiedBlob({ origin: "https://node.example", authKey: "secret" }, blob,
      create(BlobTransferTicketSchema, { ...ticket, relativeEndpoint: "//evil.example/blob" }), undefined,
      fetcher as unknown as typeof fetch, async () => hash)).rejects.toThrow(/non-root-relative Blob endpoint/);
    await expect(downloadVerifiedBlob({ origin: "https://node.example", authKey: "secret" }, blob, ticket, undefined,
      vi.fn(async () => response(undefined, "text/plain")) as unknown as typeof fetch, async () => hash))
      .rejects.toThrow(/media type/);
    await expect(downloadVerifiedBlob({ origin: "https://node.example", authKey: "secret" }, blob, ticket, undefined,
      vi.fn(async () => response(undefined, "image/png", "5")) as unknown as typeof fetch, async () => hash))
      .rejects.toThrow(/response length/);
    await expect(downloadVerifiedBlob({ origin: "https://node.example", authKey: "secret" }, blob, ticket, undefined,
      fetcher as unknown as typeof fetch, async () => "c".repeat(64))).rejects.toThrow(/SHA-256/);
  });

  it("rejects oversized Blob metadata without issuing a request", async () => {
    const fetcher = vi.fn(async () => response());
    const oversized = create(BlobRefSchema, {
      ...blob, byteSize: BigInt(MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES) + 1n
    });
    await expect(downloadVerifiedBlob({ origin: "https://node.example", authKey: "secret" }, oversized,
      create(BlobTransferTicketSchema, { ...ticket, maximumBytes: oversized.byteSize }), undefined,
      fetcher as unknown as typeof fetch, async () => hash)).rejects.toThrow(/bounded download metadata/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("authorizes a bounded streaming share without buffering the Blob", () => {
    const shareBlob = create(BlobRefSchema, {
      ...blob,
      fileName: "archive.bin",
      mediaType: "application/octet-stream",
      byteSize: BigInt(MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES) + 1n
    });
    const shareTicket = create(BlobTransferTicketSchema, {
      ...ticket,
      blobId: shareBlob.blobId,
      maximumBytes: shareBlob.byteSize,
      requiredMediaType: shareBlob.mediaType
    });

    expect(authorizeVerifiedBlobDownload(
      { origin: "https://node.example", authKey: "secret" }, shareBlob, shareTicket
    )).toEqual({
      url: "https://node.example/v1/blobs/ticket-1",
      headers: { authorization: "Bearer secret" },
      blobId: shareBlob.blobId,
      fileName: "archive.bin",
      mediaType: "application/octet-stream",
      byteSize: Number(shareBlob.byteSize),
      sha256Hex: hash
    });
  });

  it("fails closed before sharing for oversized, mismatched, expired, or unsafe tickets", () => {
    const oversized = create(BlobRefSchema, {
      ...blob, byteSize: BigInt(MOBILE_FILE_SHARE_MAXIMUM_BYTES) + 1n
    });
    expect(() => authorizeVerifiedBlobDownload(
      { origin: "https://node.example", authKey: "secret" }, oversized,
      create(BlobTransferTicketSchema, { ...ticket, maximumBytes: oversized.byteSize })
    )).toThrow(/bounded file-sharing metadata/);
    expect(() => authorizeVerifiedBlobDownload(
      { origin: "https://node.example", authKey: "secret" }, blob,
      create(BlobTransferTicketSchema, { ...ticket, maximumBytes: 5n })
    )).toThrow(/mismatched limits or media type/);
    expect(() => authorizeVerifiedBlobDownload(
      { origin: "https://node.example", authKey: "secret" }, blob,
      create(BlobTransferTicketSchema, { ...ticket, relativeEndpoint: "//evil.example/blob" })
    )).toThrow(/non-root-relative Blob endpoint/);
    expect(() => authorizeVerifiedBlobDownload(
      { origin: "https://node.example", authKey: "secret" }, blob,
      create(BlobTransferTicketSchema, { ...ticket, expiresAt: create(TimestampSchema, { seconds: 1n }) })
    )).toThrow(/expired Blob download ticket/);
  });
});

describe("authenticated mobile Blob uploads", () => {
  const hash = "c".repeat(64);
  const source = {
    uri: "file:///durable/profile/attachment-one",
    fileName: "proof.pdf",
    mediaType: "application/pdf",
    byteSize: 4,
    sha256Hex: hash
  };
  const pending = create(PendingBlobUploadSchema, {
    uploadId: "upload-one",
    expectedSha256Hex: hash,
    expectedByteSize: 4n,
    ticket: create(BlobTransferTicketSchema, {
      ticketId: "ticket-one",
      blobId: "",
      direction: TransferDirection.UPLOAD,
      relativeEndpoint: "/v1/blob-uploads/ticket-one",
      maximumBytes: 4n,
      requiredMediaType: "application/pdf",
      expiresAt: { seconds: 4_102_444_800n }
    })
  });
  const committed = create(BlobRefSchema, {
    blobId: "blob-one",
    fileName: source.fileName,
    mediaType: source.mediaType,
    byteSize: 4n,
    sha256Hex: hash,
    disposition: BlobDisposition.ATTACHMENT
  });

  it("uses the authenticated root-relative ticket, then completes the exact upload identity", async () => {
    const calls: string[] = [];
    const uploader = vi.fn(async () => { calls.push("put"); return { status: 204 }; });
    const complete = vi.fn(async () => { calls.push("complete"); return committed; });

    await expect(uploadVerifiedBlob(
      { origin: "https://node.example", authKey: "secret" },
      source,
      pending,
      complete,
      undefined,
      uploader
    )).resolves.toEqual(committed);

    expect(calls).toEqual(["put", "complete"]);
    expect(uploader).toHaveBeenCalledWith(
      "https://node.example/v1/blob-uploads/ticket-one",
      source.uri,
      { authorization: "Bearer secret", "content-type": "application/octet-stream" },
      undefined
    );
    expect(complete).toHaveBeenCalledWith("upload-one", undefined);
  });

  it("fails closed before PUT for mismatched ticket metadata, expiry, and unsafe endpoints", async () => {
    const uploader = vi.fn(async () => ({ status: 204 }));
    const complete = vi.fn(async () => committed);
    const verify = async (candidate: typeof pending, pattern: RegExp) => {
      await expect(uploadVerifiedBlob(
        { origin: "https://node.example", authKey: "secret" }, source, candidate, complete, undefined, uploader
      )).rejects.toThrow(pattern);
    };

    await verify(create(PendingBlobUploadSchema, { ...pending, expectedSha256Hex: "d".repeat(64) }), /mismatched/u);
    await verify(create(PendingBlobUploadSchema, { ...pending, uploadId: "upload\nwrong" }), /mismatched/u);
    await verify(create(PendingBlobUploadSchema, {
      ...pending,
      ticket: create(BlobTransferTicketSchema, { ...pending.ticket!, ticketId: " ticket-one" })
    }), /mismatched/u);
    await verify(create(PendingBlobUploadSchema, {
      ...pending,
      ticket: create(BlobTransferTicketSchema, { ...pending.ticket!, maximumBytes: 5n })
    }), /mismatched/u);
    await verify(create(PendingBlobUploadSchema, {
      ...pending,
      ticket: create(BlobTransferTicketSchema, { ...pending.ticket!, direction: TransferDirection.DOWNLOAD })
    }), /mismatched/u);
    await verify(create(PendingBlobUploadSchema, {
      ...pending,
      ticket: create(BlobTransferTicketSchema, { ...pending.ticket!, blobId: "existing-blob" })
    }), /mismatched/u);
    await verify(create(PendingBlobUploadSchema, {
      ...pending,
      ticket: create(BlobTransferTicketSchema, { ...pending.ticket!, relativeEndpoint: "//evil.example/upload" })
    }), /non-root-relative/u);
    await verify(create(PendingBlobUploadSchema, {
      ...pending,
      ticket: create(BlobTransferTicketSchema, { ...pending.ticket!, expiresAt: create(TimestampSchema, { seconds: 1n }) })
    }), /expired/u);
    expect(uploader).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  it("never completes a failed PUT and rejects a mismatched committed Blob", async () => {
    const complete = vi.fn(async () => committed);
    await expect(uploadVerifiedBlob(
      { origin: "https://node.example", authKey: "secret" }, source, pending, complete, undefined,
      vi.fn(async () => ({ status: 413 }))
    )).rejects.toThrow(/upload failed \(413\)/u);
    expect(complete).not.toHaveBeenCalled();

    const mismatched = create(BlobRefSchema, { ...committed, sha256Hex: "d".repeat(64) });
    await expect(uploadVerifiedBlob(
      { origin: "https://node.example", authKey: "secret" }, source, pending,
      vi.fn(async () => mismatched), undefined, vi.fn(async () => ({ status: 204 }))
    )).rejects.toThrow(/committed a mismatched attachment Blob/u);
  });

  it("honors cancellation before PUT and between PUT and completion", async () => {
    const before = new AbortController();
    before.abort();
    const uploader = vi.fn(async () => ({ status: 204 }));
    await expect(uploadVerifiedBlob(
      { origin: "https://node.example", authKey: "secret" }, source, pending,
      vi.fn(async () => committed), before.signal, uploader
    )).rejects.toMatchObject({ name: "AbortError" });
    expect(uploader).not.toHaveBeenCalled();

    const during = new AbortController();
    const complete = vi.fn(async () => committed);
    await expect(uploadVerifiedBlob(
      { origin: "https://node.example", authKey: "secret" }, source, pending, complete, during.signal,
      vi.fn(async () => { during.abort(); return { status: 204 }; })
    )).rejects.toMatchObject({ name: "AbortError" });
    expect(complete).not.toHaveBeenCalled();
  });
});
