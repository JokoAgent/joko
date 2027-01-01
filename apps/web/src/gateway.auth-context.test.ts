import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type Transport } from "@connectrpc/connect";
import {
  BeginPairingResponseSchema,
  IssueIrohRelayInvitationResponseSchema,
  BackgroundTaskState,
  CompletePairingResponseSchema,
  DeviceKind,
  DiscoverNativeSessionsResponseSchema,
  EventSchema,
  GetRuntimeToolCatalogResponseSchema,
  GetConnectionResponseSchema,
  GetDeviceResponseSchema,
  type GetSnapshotRequest,
  GetServerInfoResponseSchema,
  GetSnapshotResponseSchema,
  WatchComputerAutomationResponseSchema,
  GitSafetyMode,
  ListManagedModelRuntimesResponseSchema,
  ListRuntimeCommandsResponseSchema,
  ListBackgroundTasksResponseSchema,
  NativeSessionCandidateState,
  NativeSessionPlacement,
  OperationState,
  PredictNextPromptResponseSchema,
  RuntimeCommandSource,
  RuntimeCommandInputMode,
  RuntimeToolSourceOrigin,
  RuntimeToolSourceScope,
  SessionState,
  ScanNativeSessionCatalogResponseSchema,
  SessionAttentionKind,
  SnapshotSchema,
  SubmitOperationResponseSchema,
  viewedTaskAttentionMutation,
  type ViewedTaskAttention
} from "@joko/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EndpointTrustError, rememberEndpointTransport, rememberEndpointTrust, reportEndpointTrustFailure } from "@joko/connection-transport/trust";
import {
  createOrchestratorGateway,
  discoverOrchestratorNodesAt,
  isUnauthenticatedError,
  mapSnapshot,
  projectSnapshotEvent,
  probeOrchestratorOrigin,
  reusablePairingDeviceId
} from "./gateway.js";

const governance = {
  auxiliaryText: { revision: { value: 0n }, runtimeRevision: "fixture:0" },
  agentResource: {},
  collaboration: {},
  gitSafety: { mode: GitSafetyMode.EXISTING_GIT },
  modelFavorites: { revision: { value: 0n } }
} as const;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("connection credential lifecycle", () => {
  it("keeps live computer driver receipts in their original generation across a stale settings refresh and disconnect", async () => {
    const profile = { id: "driver-owner", deviceId: "device", serverId: "node", name: "Owner", origin: "https://driver.example" };
    const snapshots: ReturnType<typeof mapSnapshot>[] = [];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const receipt = { fromVersion: "1.2.3", version: "1.3.0", at: { seconds: 123n }, permissionsNeedAttention: true };
    const initial = { installed: true, driverVersion: "1.2.3", autoUpdateMonitored: true, runtimeRevision: 3n };
    const update = (generation: bigint, runtimeRevision: bigint, driverVersion: string) =>
      create(WatchComputerAutomationResponseSchema, { generation,
        settings: { ...initial, runtimeRevision, driverVersion, lastAutoUpdate: receipt } });
    async function* observation() {
      yield update(4n, 99n, "4.0.0");
      yield update(1n, 4n, "1.3.0");
      yield update(1n, 2n, "1.0.0");
      await pending;
      yield update(1n, 5n, "1.4.0");
    }
    const transport = {
      unary: async (method: Parameters<Transport["unary"]>[0]) => response(method, create(GetSnapshotResponseSchema, {
        snapshot: { generation: 1n, resumeCursor: { generation: 1n }, settings: { ...governance, computerAutomation: initial } }
      })),
      stream: async (method: Parameters<Transport["stream"]>[0]) =>
        response(method, method.localName === "watchComputerAutomation" ? observation() : idleStream(), true)
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(profile, "driver-credential", { onSnapshot: s => snapshots.push(s) }, () => transport);
    try {
      await gateway.connect();
      await vi.waitFor(() => expect(snapshots.at(-1)?.settings.computerAutomation.lastAutoUpdate)
        .toEqual({ ...receipt, at: 123_000 }));
      await gateway.refresh();
      expect(snapshots.at(-1)?.settings.computerAutomation.driverVersion).toBe("1.3.0");
      expect(new Set(snapshots.map(s => s.settings.computerAutomation.driverVersion))).toEqual(new Set(["1.2.3", "1.3.0"]));
    } finally { gateway.disconnect(); release(); }
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(snapshots.at(-1)?.settings.computerAutomation.driverVersion).toBe("1.3.0");
  });

  it.each(["new receipt", "retained receipt", "wrong owner"] as const)(
    "reconciles an original task view without its event for a %s", async scenario => {
      const profile = { id: "receipt-owner", deviceId: "device", serverId: "node", name: "Owner", origin: "https://task-view.example" };
      const row: ViewedTaskAttention = { operationId: "00000000-0000-4000-8000-000000000002", sessionId: "viewed-task",
        backendId: "backend", targetId: "target", runtimeGeneration: "2", serviceGeneration: "1", requireOrdinaryTask: true,
        state: scenario === "retained receipt" ? "accepted" : "issued", cursor: { generation: "1", sequence: "5", opaqueToken: "original-cursor" } };
      const cursor = { generation: 1n, sequence: 5n, opaqueToken: row.cursor.opaqueToken };
      let remoteUnread = true;
      const calls: string[] = [];
      const snapshots: ReturnType<typeof mapSnapshot>[] = [];
      const transport = { unary: async (method: Parameters<Transport["unary"]>[0], _signal: unknown, _timeout: unknown, _headers: unknown, input: unknown) => {
        calls.push(method.localName);
        if (method.localName === "getSnapshot") return response(method, create(GetSnapshotResponseSchema, { snapshot: {
          generation: 1n, resumeCursor: cursor, sessions: [{ sessionId: row.sessionId, backendId: row.backendId, targetId: row.targetId,
            state: SessionState.IDLE, location: { kind: { case: "serviceNode", value: {} } },
            attention: { kind: SessionAttentionKind.DONE, unread: remoteUnread,
              attentionCursor: cursor, ...(remoteUnread ? {} : { readThroughCursor: cursor }) } }]
        } }));
        if (method.localName === "listManagedModelRuntimes") return response(method, create(ListManagedModelRuntimesResponseSchema));
        if (method.localName !== "submitOperation") throw new Error(`Unexpected method: ${method.localName}`);
        expect(input).toMatchObject({ operationId: row.operationId, connectionId: profile.id, mutation: viewedTaskAttentionMutation(row) });
        remoteUnread = false;
        return response(method, create(SubmitOperationResponseSchema, { operation: { operationId: row.operationId,
          connectionId: scenario === "wrong owner" ? "another-connection" : profile.id, mutation: viewedTaskAttentionMutation(row),
          state: OperationState.SUCCEEDED, result: { payload: { case: "sessionAttention", value: { readThroughCursor: cursor } } }
        } }));
      } } as unknown as Transport;
      const gateway = createOrchestratorGateway(profile, "paired-credential", { onSnapshot: snapshot => snapshots.push(snapshot) }, () => transport);
      try {
        await gateway.connect({ snapshotOnly: true });
        expect(snapshots.at(-1)?.sessions[0]?.attention?.unread).toBe(true);
        calls.length = 0;
        if (scenario === "retained receipt") remoteUnread = false;
        await gateway.viewedTaskAttentionOperation!(profile, row, scenario !== "retained receipt", new AbortController().signal);
        if (scenario === "wrong owner") {
          expect(calls).toEqual(["submitOperation"]);
          expect(snapshots.at(-1)?.sessions[0]?.attention?.unread).toBe(true);
        } else {
          await vi.waitFor(() => expect(snapshots.at(-1)?.sessions[0]?.attention).toMatchObject({ unread: false, readThroughCursor: cursor }));
          expect(calls).toEqual(scenario === "retained receipt"
            ? ["getSnapshot", "listManagedModelRuntimes"] : ["submitOperation", "getSnapshot", "listManagedModelRuntimes"]);
        }
      } finally { gateway.disconnect(); }
    });

  it.each(['https', 'webrtc'] as const)('allows the pinned %s identity handshake to finish after the ordinary discovery budget', async kind => {
    const origin = `https://${kind}-probe.example`, endpointPublicKey = `ed25519:${'3'.repeat(64)}`;
    rememberEndpointTrust({ origin, endpointPublicKey, transportKind: kind });
    const transport = { unary: async (method: any, signal: AbortSignal | undefined) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 2_100);
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      });
      return response(method, create(GetServerInfoResponseSchema, { server: { serverId: 'pinned-node', endpointPublicKey, apiVersion: 'joko.v1' } }));
    } } as unknown as Transport;
    const identity = expect(probeOrchestratorOrigin(origin, undefined, () => transport)).resolves.toMatchObject({ serverId: 'pinned-node' });
    const discovery = kind === 'https'
      ? expect(discoverOrchestratorNodesAt(origin, undefined, () => transport)).rejects.toMatchObject({ name: 'TimeoutError' })
      : undefined;
    await Promise.all([identity, discovery]);
  }, 5_000);
  it.each(['valid', 'foreign-recipient', 'expired', 'lost-response'] as const)('issues a B-only relay lease before pairing and preserves scope for %s responses', async mode => {
    const profile = { id: `relay-${mode}`, deviceId: 'owner-device', name: 'Relay node', origin: `https://relay-${mode}.example`, serverId: 'relay-node', endpointPublicKey: `ed25519:${'a'.repeat(64)}`, transportKind: 'iroh' as const };
    const selected = { kind: 'iroh' as const, endpointId: 'b'.repeat(64), ticket: 'A-iroh-private-ticket', clientKey: 'c'.repeat(64), clientEndpointId: 'd'.repeat(64), relayUrls: ['https://relay.example'], relayToken: 'A-only-lease', relayTokenExpiresAt: Date.now() + 3600000 };
    rememberEndpointTransport(profile.origin, profile.endpointPublicKey, selected);
    const request = { requestId: '00000000-0000-4000-8000-000000000001', recipientEndpointId: 'e'.repeat(64) };
    const calls: string[] = [], checkpoint = vi.fn(async () => undefined);
    let loseResponse = mode === 'lost-response';
    const transport = { unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
      calls.push(method.localName);
      if (method.localName === 'getServerInfo') return response(method, create(GetServerInfoResponseSchema, { server: { serverId: profile.serverId, endpointPublicKey: profile.endpointPublicKey } }));
      if (method.localName === 'issueIrohRelayInvitation') {
        expect(input).toMatchObject({ ...request, nodeEndpointId: selected.endpointId });
        if (loseResponse) { loseResponse = false; throw new ConnectError('The relay result was lost.', Code.Unavailable); }
        return response(method, create(IssueIrohRelayInvitationResponseSchema, { invitation: { ...request, nodeEndpointId: selected.endpointId, ticket: 'B-iroh-private-ticket',
          origin: profile.origin, serverId: profile.serverId, endpointPublicKey: profile.endpointPublicKey,
          recipientEndpointId: mode === 'foreign-recipient' ? 'f'.repeat(64) : request.recipientEndpointId,
          relayUrls: ['https://relay.example'], relayToken: 'B-only-lease', expiresAt: { seconds: BigInt(Math.floor(Date.now() / 1000) + (mode === 'expired' ? -60 : 3600)) } } }));
      }
      if (method.localName === 'beginPairing') {
        expect(checkpoint).toHaveBeenCalledOnce();
        return response(method, create(BeginPairingResponseSchema, { challenge: { challengeId: 'new-device', humanCode: '1234-5678', verificationUri: `${profile.origin}/pair`, expiresAt: { seconds: BigInt(Math.floor(Date.now() / 1000) + 300) } } }));
      }
      return response(method, create(GetSnapshotResponseSchema, { snapshot: { generation: 1n } }));
    }) } as unknown as Transport;
    const gateway = createOrchestratorGateway(profile, 'owner-credential', {}, () => transport);
    try {
      await gateway.connect({ snapshotOnly: true }); calls.length = 0;
      const authorize = () => gateway.authorizeNewDevice!({ irohRelay: request, onIrohRelayLease: checkpoint });
      if (mode === 'foreign-recipient' || mode === 'expired') {
        await expect(authorize()).rejects.toThrow();
        expect(calls).not.toContain('beginPairing');
        expect(checkpoint).toHaveBeenCalledTimes(mode === 'expired' ? 1 : 0);
      } else {
        if (mode === 'lost-response') { await expect(authorize()).rejects.toThrow(); expect(calls).not.toContain('beginPairing'); }
        const invitation = await authorize();
        expect(invitation.endpointTransport).toMatchObject({ kind: 'iroh', clientEndpointId: request.recipientEndpointId, relayToken: 'B-only-lease' });
        expect(invitation.endpointTransport).not.toHaveProperty('clientKey');
        expect(invitation.trustedInvitation).not.toContain(selected.relayToken);
        expect(calls.slice(-3)).toEqual(['getServerInfo', 'issueIrohRelayInvitation', 'beginPairing']);
      }
    } finally { gateway.disconnect(); }
  });

  it("stops a failed endpoint security check instead of reconnecting the event stream", async () => {
    const failure = new Error("wrapped", { cause: new EndpointTrustError() });
    const transport = {
      unary: vi.fn(async (method: any) => response(method, create(GetSnapshotResponseSchema, {
        snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
      }))),
      stream: vi.fn(async (method: any) => response(method, failingStream(failure), true))
    } as unknown as Transport;
    const invalidated = vi.fn(async () => undefined);
    const gateway = createOrchestratorGateway({ id: "security-stream", deviceId: "device", name: "Pinned", origin: "https://security-stream.example", serverId: "node" },
      "credential-kept-by-host", { onAuthenticationInvalidated: invalidated }, () => transport);
    try {
      await gateway.connect();
      await vi.waitFor(() => expect(invalidated).toHaveBeenCalledOnce());
      expect(invalidated).toHaveBeenCalledWith(expect.objectContaining({ code: "ENDPOINT_TRUST_FAILED", offline: false }));
      expect(transport.stream).toHaveBeenCalledOnce();
    } finally { gateway.disconnect(); }
  });

  it("immediately suspends a current pinned owner when another application request fails its handshake", async () => {
    const profile = { id: "security-request", deviceId: "device", name: "Pinned", origin: "https://security-request.example", serverId: "node", endpointPublicKey: `ed25519:${"e".repeat(64)}` };
    const transport = { unary: vi.fn(async (method: any) => response(method, create(GetSnapshotResponseSchema, {
      snapshot: create(SnapshotSchema, { generation: 1n })
    }))), stream: vi.fn(async (method: any) => response(method, idleStream(), true)) } as unknown as Transport;
    const invalidated = vi.fn(async () => undefined);
    const gateway = createOrchestratorGateway(profile, "credential-kept-by-host", { onAuthenticationInvalidated: invalidated }, () => transport);
    try {
      await gateway.connect({ snapshotOnly: true });
      reportEndpointTrustFailure(profile, new EndpointTrustError());
      await vi.waitFor(() => expect(invalidated).toHaveBeenCalledOnce());
      await expect(gateway.refresh()).rejects.toThrow(/before performing this action/u);
    } finally { gateway.disconnect(); }
  });

  it.each(["caller", "connection"] as const)(
    "rejects a late prediction after %s cancellation even when transport ignores its signal",
    async (cancellation) => {
      let resolvePrediction!: (prompt: string) => void;
      let dispatchedSignal: AbortSignal | undefined;
      const transport = {
        unary: vi.fn(async (method: any, signal: AbortSignal | undefined) => {
          if (method.localName === "getSnapshot") return response(method, create(GetSnapshotResponseSchema, {
            snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
          }));
          if (method.localName !== "predictNextPrompt") throw new Error(`Unexpected method: ${method.localName}`);
          dispatchedSignal = signal;
          const prompt = await new Promise<string>((resolve) => { resolvePrediction = resolve; });
          return response(method, create(PredictNextPromptResponseSchema, { prompt }));
        }),
        stream: vi.fn(async (method: any) => response(method, idleStream(), true))
      } as unknown as Transport;
      const gateway = createOrchestratorGateway(
        { id: "prediction-connection", deviceId: "prediction-device", serverId: "server-test", name: "Browser", origin: "https://orchestrator.example" },
        "secret", {}, () => transport
      );
      await gateway.connect();
      try {
        const cancelledBeforeDispatch = new AbortController();
        cancelledBeforeDispatch.abort();
        await expect(gateway.predictNextPrompt("session-1", 100, 1n, cancelledBeforeDispatch.signal))
          .rejects.toMatchObject({ name: "AbortError" });
        expect(vi.mocked(transport.unary).mock.calls.filter(([method]) => method.localName === "predictNextPrompt"))
          .toHaveLength(0);

        const caller = new AbortController();
        const pending = gateway.predictNextPrompt("session-1", 100, 1n, caller.signal);
        await vi.waitFor(() => expect(dispatchedSignal).toBeDefined());
        expect(dispatchedSignal!.aborted).toBe(false);
        if (cancellation === "caller") caller.abort();
        else gateway.disconnect();
        expect(dispatchedSignal!.aborted).toBe(true);
        resolvePrediction("Outdated recommendation");
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
        expect(vi.mocked(transport.unary).mock.calls.filter(([method]) => method.localName === "predictNextPrompt"))
          .toHaveLength(1);
      } finally {
        gateway.disconnect();
      }
    }
  );

  it("classifies an unauthenticated stream failure through an error cause as terminal", () => {
    const revoked = new ConnectError("revoked", Code.Unauthenticated);
    expect(isUnauthenticatedError(revoked)).toBe(true);
    expect(isUnauthenticatedError(new Error("wrapped", { cause: revoked }))).toBe(true);
    expect(isUnauthenticatedError(new ConnectError("offline", Code.Unavailable))).toBe(false);
  });

  it("terminates an unauthenticated event stream instead of reconnecting", async () => {
    const revoked = new ConnectError("revoked", Code.Unauthenticated);
    const transport = {
      unary: vi.fn(async (method: any) => response(method, create(GetSnapshotResponseSchema, {
        snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
      }))),
      stream: vi.fn(async (method: any) => response(method, failingStream(revoked), true))
    } as unknown as Transport;
    const invalidated = vi.fn(async () => undefined);
    const states: string[] = [];
    const errors: string[] = [];
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-1", name: "Local", origin: "http://127.0.0.1:4318" , serverId: "server-test" },
      "secret",
      {
        onState: (state) => states.push(state),
        onError: (error) => errors.push(error.message),
        onAuthenticationInvalidated: invalidated
      },
      () => transport
    );

    await gateway.connect();
    await vi.waitFor(() => expect(invalidated).toHaveBeenCalledOnce());

    expect(transport.stream).toHaveBeenCalledTimes(1);
    expect(states.at(-1)).toBe("disconnected");
    expect(errors.at(-1)).toContain("revoked or logged out");
  });

  it("reuses a device only with a credential scoped to the exact origin", () => {
    const profile = { id: "connection-1", deviceId: "device-1", serverId: "orchestrator-1", name: "Local", origin: "https://orchestrator.example" };
    expect(reusablePairingDeviceId(profile, "secret", "https://orchestrator.example/", "orchestrator-1")).toBe("device-1");
    expect(reusablePairingDeviceId(profile, undefined, "https://orchestrator.example", "orchestrator-1")).toBeUndefined();
    expect(reusablePairingDeviceId(profile, "secret", "https://other.example", "orchestrator-1")).toBeUndefined();
    expect(reusablePairingDeviceId(profile, "secret", profile.origin, "replacement-orchestrator")).toBeUndefined();
    expect(reusablePairingDeviceId({ ...profile, managedLocal: true }, "rejected-secret", profile.origin, "orchestrator-1")).toBeUndefined();
  });

  it("persists the returned device identity and sends it only on authenticated same-device pairing", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { platform: "test" });
    const requests: any[] = [];
    const factoryAuthKeys: Array<string | undefined> = [];
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        requests.push({ method: method.localName, input });
        if (method.localName === "getServerInfo") {
          return response(method, serverInfoResponse());
        }
        if (method.localName === "beginPairing") {
          return response(method, create(BeginPairingResponseSchema, { challenge: { challengeId: "challenge-1" } }));
        }
        return response(method, create(CompletePairingResponseSchema, { result: {
          connection: { connectionId: "connection-2", deviceId: "device-1", displayName: "Browser" },
          device: { deviceId: "device-1", displayName: "Browser" },
          authKey: "new-secret"
        } }));
      })
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-1", serverId: "orchestrator-1", name: "Browser", origin: "https://orchestrator.example" },
      "old-secret",
      {},
      (_origin, authKey) => {
        factoryAuthKeys.push(authKey);
        return transport;
      }
    );

    const paired = await gateway.pair("https://orchestrator.example", "123456", "Browser");

    expect(factoryAuthKeys).toEqual([undefined, "old-secret"]);
    expect(requests.find((request) => request.method === "completePairing")?.input.deviceId).toBe("device-1");
    expect(paired.profile.deviceId).toBe("device-1");
    expect(requests.find((request) => request.method === "beginPairing")?.input.deviceNameSource).toBeUndefined();
    expect(requests.find((request) => request.method === "completePairing")?.input.deviceNameSource).toBeUndefined();
  });

  it("samples the native default name once and sends the same source in both Desktop pairing requests", async () => {
    const getInfo = vi.fn(async () => ({
      name: "Joko", defaultDeviceName: "Actual workstation", version: "0.1.0", platform: "win32", electronVersion: "41", persistentCredentialStorage: true
    }));
    vi.stubGlobal("window", { jokoDesktop: { appInfo: { get: getInfo } } });
    vi.stubGlobal("navigator", { platform: "test" });
    const requests: Array<{ method: string; input: Record<string, unknown> }> = [];
    const transport = {
      unary: vi.fn(async (method: Parameters<Transport["unary"]>[0], _signal: unknown, _timeout: unknown, _headers: unknown, input: unknown) => {
        requests.push({ method: method.localName, input: input as Record<string, unknown> });
        if (method.localName === "getServerInfo") return response(method, serverInfoResponse());
        if (method.localName === "beginPairing") {
          getInfo.mockResolvedValue({ name: "Joko", defaultDeviceName: "Later OS name", version: "0.1.0", platform: "win32", electronVersion: "41", persistentCredentialStorage: true });
          return response(method, create(BeginPairingResponseSchema, { challenge: { challengeId: "challenge-native" } }));
        }
        return response(method, create(CompletePairingResponseSchema, { result: {
          connection: { connectionId: "native-connection", deviceId: "native-device", displayName: "Connection label" },
          device: { deviceId: "native-device", displayName: "Chosen name" }, authKey: "native-key"
        } }));
      })
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(undefined, undefined, {}, () => transport);
    await gateway.pair("https://orchestrator.example", "123456", "Chosen name");
    expect(getInfo).toHaveBeenCalledOnce();
    for (const method of ["beginPairing", "completePairing"]) {
      expect(requests.find((request) => request.method === method)?.input).toMatchObject({
        deviceKind: DeviceKind.DESKTOP, deviceDisplayName: "Chosen name", deviceNameSource: { defaultDisplayName: "Actual workstation" }
      });
    }
  });

  it.each([DeviceKind.DESKTOP, DeviceKind.WEB])("reports live native default names only for an authenticated Desktop Device %s", async (kind) => {
    const getInfo = vi.fn(async () => ({ defaultDeviceName: "First OS name" }));
    vi.stubGlobal("window", Object.assign(new EventTarget(), {
      navigator: { onLine: true }, jokoDesktop: { appInfo: { get: getInfo } }
    }));
    const requests: GetSnapshotRequest[] = [];
    const snapshots: ReturnType<typeof mapSnapshot>[] = [];
    const calls: string[] = [];
    const transport = {
      unary: vi.fn(async (method: Parameters<Transport["unary"]>[0], _signal: unknown, _timeout: unknown, _headers: unknown, input: unknown) => {
        calls.push(method.localName);
        if (method.localName === "getConnection") return response(method, create(GetConnectionResponseSchema, {
          connection: { connectionId: "native-source-connection", deviceId: "native-source-device" }
        }));
        if (method.localName === "getDevice") return response(method, create(GetDeviceResponseSchema, {
          device: { deviceId: "native-source-device", kind, defaultDisplayName: "Previous name", displayName: "Manual", manualDisplayName: "Manual", version: { revision: { value: 1n } } }
        }));
        if (method.localName === "getSnapshot") {
          const request = input as GetSnapshotRequest;
          requests.push(request);
          return response(method, create(GetSnapshotResponseSchema, { snapshot: {
            generation: 1n, resumeCursor: { generation: 1n, sequence: BigInt(requests.length) }, devices: [{
              deviceId: "native-source-device", kind, defaultDisplayName: request.currentDeviceNameSource?.defaultDisplayName ?? "Web Device",
              displayName: "Manual", manualDisplayName: "Manual", version: { revision: { value: BigInt(requests.length + 1) } }
            }]
          } }));
        }
        throw new Error(`Unexpected method: ${method.localName}`);
      }),
      stream: vi.fn(async (method: Parameters<Transport["stream"]>[0]) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(
      { id: "native-source-connection", deviceId: "native-source-device", serverId: "server-test", name: "Local", origin: "https://orchestrator.example" },
      "secret", { onSnapshot: (snapshot) => snapshots.push(snapshot) }, () => transport
    );
    try {
      await gateway.connect();
      getInfo.mockResolvedValue({ defaultDeviceName: "Updated OS name" });
      await gateway.refresh();
      expect(calls.filter((call) => call === "getConnection")).toHaveLength(1);
      expect(calls.filter((call) => call === "getDevice")).toHaveLength(1);
      if (kind === DeviceKind.DESKTOP) {
        expect(getInfo).toHaveBeenCalledTimes(2);
        expect(requests.map((request) => request.currentDeviceNameSource?.defaultDisplayName)).toEqual(["First OS name", "Updated OS name"]);
        expect(snapshots.at(-1)?.devices[0]).toMatchObject({ name: "Manual", defaultDisplayName: "Updated OS name", manualDisplayName: "Manual", revision: 3n });
      } else {
        expect(getInfo).not.toHaveBeenCalled();
        expect(requests.every((request) => request.currentDeviceNameSource === undefined)).toBe(true);
        expect(snapshots.at(-1)?.devices[0]).toMatchObject({ name: "Manual", defaultDisplayName: "Web Device", revision: 3n });
      }
    } finally { gateway.disconnect(); }
  });

  it.each([
    ["the anonymous identity belongs to another node", { serverId: "old-orchestrator" }],
    ["a Desktop-managed credential is being recovered", { serverId: "orchestrator-1", managedLocal: true }]
  ])("never attaches a saved bearer when %s", async (_case, profileOverrides) => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { platform: "test" });
    const factoryAuthKeys: Array<string | undefined> = [];
    const requests: any[] = [];
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        requests.push({ method: method.localName, input });
        if (method.localName === "getServerInfo") return response(method, serverInfoResponse());
        if (method.localName === "beginPairing") {
          return response(method, create(BeginPairingResponseSchema, { challenge: { challengeId: "challenge-1" } }));
        }
        return response(method, create(CompletePairingResponseSchema, { result: {
          connection: { connectionId: "connection-2", deviceId: "device-2", displayName: "Browser" },
          device: { deviceId: "device-2", displayName: "Browser" },
          authKey: "new-secret"
        } }));
      })
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(
      { id: "connection-1", deviceId: "device-1", name: "Browser", origin: "https://orchestrator.example", ...profileOverrides },
      "old-secret",
      {},
      (_origin, authKey) => {
        factoryAuthKeys.push(authKey);
        return transport;
      }
    );

    await gateway.pair("https://orchestrator.example", "123456", "Browser");

    expect(factoryAuthKeys).toEqual([undefined]);
    expect(requests.find((request) => request.method === "completePairing")?.input.deviceId).toBeUndefined();
  });

  it("completes a trusted CLI-issued challenge when the anonymous pairing window is explicitly closed", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { platform: "test" });
    const requests: any[] = [];
    const factoryAuthKeys: Array<string | undefined> = [];
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        requests.push({ method: method.localName, input });
        if (method.localName === "getServerInfo") return response(method, serverInfoResponse());
        if (method.localName === "beginPairing") {
          throw new ConnectError("Pairing is not currently enabled by the owner.", Code.FailedPrecondition);
        }
        if (method.localName === "completePairing") {
          return response(method, create(CompletePairingResponseSchema, { result: {
            connection: { connectionId: "connection-cli", deviceId: "device-cli", displayName: "Browser" },
            device: { deviceId: "device-cli", displayName: "Browser" },
            authKey: "cli-secret"
          } }));
        }
        throw new Error(`Unexpected method: ${method.localName}`);
      })
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(undefined, undefined, {}, (_origin, authKey) => {
      factoryAuthKeys.push(authKey);
      return transport;
    });

    const paired = await gateway.pair("https://orchestrator.example", " 654321 ", "Browser");

    expect(factoryAuthKeys).toEqual([undefined]);
    expect(requests.map((request) => request.method)).toEqual([
      "getServerInfo",
      "beginPairing",
      "completePairing"
    ]);
    expect(requests.at(-1)?.input).toMatchObject({
      challengeId: "",
      humanCode: "654321"
    });
    expect(requests.at(-1)?.input.deviceId).toBeUndefined();
    expect(paired).toMatchObject({
      profile: { id: "connection-cli", deviceId: "device-cli", serverId: "orchestrator-1" },
      authKey: "cli-secret"
    });
  });

  it.each([
    ["another failed precondition", new ConnectError("Pairing policy changed.", Code.FailedPrecondition)],
    ["pairing rate limiting", new ConnectError("Pairing requests are temporarily rate limited.", Code.ResourceExhausted)],
    ["an unavailable service", new ConnectError("offline", Code.Unavailable)]
  ])("does not swallow %s from BeginPairing", async (_label, beginError) => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { platform: "test" });
    const methods: string[] = [];
    const transport = {
      unary: vi.fn(async (method: any) => {
        methods.push(method.localName);
        if (method.localName === "getServerInfo") return response(method, serverInfoResponse());
        if (method.localName === "beginPairing") throw beginError;
        throw new Error("CompletePairing must not run.");
      })
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(undefined, undefined, {}, () => transport);

    await expect(gateway.pair("https://orchestrator.example", "654321", "Browser")).rejects.toBe(beginError);
    expect(methods).toEqual(["getServerInfo", "beginPairing"]);
  });
});

describe("Backend-neutral runtime commands", () => {
  it("uses SessionService and maps live RuntimeCommand values", async () => {
    const calls: Array<{ service: string; method: string; sessionId: string }> = [];
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        if (method.localName === "getSnapshot") {
          return response(method, create(GetSnapshotResponseSchema, {
            snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
          }));
        }
        calls.push({ service: method.parent.typeName, method: method.localName, sessionId: input.sessionId });
        return response(method, create(ListRuntimeCommandsResponseSchema, {
          commands: [{
            commandId: "runtime-review",
            resourceId: "bundle",
            extensionResource: { discoveredRevision: "sha256:" + "a".repeat(64), resourceVersion: 9007199254740993n, sessionGeneration: 2n },
            sessionId: "session-commands",
            name: "review",
            description: "Review this change",
            source: RuntimeCommandSource.EXTENSION,
            inputMode: RuntimeCommandInputMode.TEXT,
            loaded: true
          }]
        }));
      }),
      stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(
      { id: "connection-commands", deviceId: "device-test", name: "Browser", origin: "https://orchestrator.example" , serverId: "server-test" },
      "secret",
      {},
      () => transport
    );
    await gateway.connect();
    calls.length = 0;

    await expect(gateway.listCommands("session-commands")).resolves.toEqual([{
      id: "runtime-review",
      resourceId: "bundle",
      extensionResource: { discoveredRevision: "sha256:" + "a".repeat(64), resourceVersion: 9007199254740993n, sessionGeneration: 2n },
      sessionId: "session-commands",
      name: "review",
      description: "Review this change",
      source: "extension",
      inputMode: "text",
      loaded: true
    }]);
    expect(calls).toEqual([{
      service: "joko.v1.SessionService",
      method: "listRuntimeCommands",
      sessionId: "session-commands"
    }]);
    gateway.disconnect();
  });

  it.each(["caller", "connection"] as const)(
    "rejects a late runtime-command catalog after %s cancellation",
    async (cancellation) => {
      let resolveCommands!: () => void;
      let dispatchedSignal: AbortSignal | undefined;
      const transport = {
        unary: vi.fn(async (method: any, signal: AbortSignal | undefined) => {
          if (method.localName === "getSnapshot") return response(method, create(GetSnapshotResponseSchema, {
            snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
          }));
          if (method.localName !== "listRuntimeCommands") throw new Error(`Unexpected method: ${method.localName}`);
          dispatchedSignal = signal;
          await new Promise<void>((resolve) => { resolveCommands = resolve; });
          return response(method, create(ListRuntimeCommandsResponseSchema, {
            commands: [{
              commandId: "late-skill",
              sessionId: "session-commands",
              name: "learn",
              source: RuntimeCommandSource.SKILL,
              inputMode: RuntimeCommandInputMode.TEXT,
              loaded: true
            }]
          }));
        }),
        stream: vi.fn(async (method: any) => response(method, idleStream(), true))
      } as unknown as Transport;
      const gateway = createOrchestratorGateway(
        { id: "connection-command-cancel", deviceId: "device-test", name: "Browser", origin: "https://orchestrator.example", serverId: "server-test" },
        "secret",
        {},
        () => transport
      );
      await gateway.connect();
      try {
        const cancelledBeforeDispatch = new AbortController();
        cancelledBeforeDispatch.abort();
        await expect(gateway.listCommands("session-commands", cancelledBeforeDispatch.signal))
          .rejects.toMatchObject({ name: "AbortError" });
        expect(vi.mocked(transport.unary).mock.calls.filter(([method]) => method.localName === "listRuntimeCommands"))
          .toHaveLength(0);

        const caller = new AbortController();
        const pending = gateway.listCommands("session-commands", caller.signal);
        await vi.waitFor(() => expect(dispatchedSignal).toBeDefined());
        expect(dispatchedSignal!.aborted).toBe(false);
        if (cancellation === "caller") caller.abort();
        else gateway.disconnect();
        expect(dispatchedSignal!.aborted).toBe(true);
        resolveCommands();
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
        expect(vi.mocked(transport.unary).mock.calls.filter(([method]) => method.localName === "listRuntimeCommands"))
          .toHaveLength(1);
      } finally {
        gateway.disconnect();
      }
    }
  );

  it("rejects a runtime command scoped to a different task", async () => {
    const transport = {
      unary: vi.fn(async (method: any) => {
        if (method.localName === "getSnapshot") return response(method, create(GetSnapshotResponseSchema, {
          snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
        }));
        return response(method, create(ListRuntimeCommandsResponseSchema, {
          commands: [{
            commandId: "foreign-skill",
            sessionId: "another-session",
            name: "learn",
            source: RuntimeCommandSource.SKILL,
            inputMode: RuntimeCommandInputMode.TEXT,
            loaded: true
          }]
        }));
      }),
      stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(
      { id: "connection-command-owner", deviceId: "device-test", name: "Browser", origin: "https://orchestrator.example", serverId: "server-test" },
      "secret",
      {},
      () => transport
    );
    await gateway.connect();
    await expect(gateway.listCommands("session-commands"))
      .rejects.toThrow("runtime command for a different task");
    gateway.disconnect();
  });
});

describe("Backend-neutral live runtime tools", () => {
  it("uses ToolService and maps the observed catalog without inventing permission flags", async () => {
    const calls: Array<{ service: string; method: string; sessionId: string }> = [];
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        if (method.localName === "getSnapshot") {
          return response(method, create(GetSnapshotResponseSchema, {
            snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
          }));
        }
        calls.push({ service: method.parent.typeName, method: method.localName, sessionId: input.sessionId });
        return response(method, create(GetRuntimeToolCatalogResponseSchema, {
          catalog: {
            runtimeGeneration: 9n,
            observedAt: { seconds: 12n, nanos: 345_000_000 },
            tools: [{
              name: "project_search",
              description: "Search the project.",
              resourceId: "resource-project-search",
              active: true,
              promptGuidelines: ["Prefer exact terms."],
              inputSchema: {
                allowsAdditionalFields: false,
                fields: [{
                  fieldPath: "query",
                  title: "Query",
                  description: "Text to find.",
                  type: 1,
                  required: true,
                  secret: false,
                  enumValues: [],
                  constraints: { minimumLength: 1 }
                }]
              },
              sourceInfo: {
                path: "extensions/search.ts",
                source: "project-search",
                scope: RuntimeToolSourceScope.PROJECT,
                origin: RuntimeToolSourceOrigin.TOP_LEVEL,
                baseDir: "D:\\workspace"
              }
            }]
          }
        }));
      }),
      stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(
      { id: "connection-tools", deviceId: "device-test", name: "Browser", origin: "https://orchestrator.example" , serverId: "server-test" },
      "secret",
      {},
      () => transport
    );
    await gateway.connect();
    calls.length = 0;

    await expect(gateway.listRuntimeTools("session-tools")).resolves.toEqual({
      runtimeGeneration: 9n,
      observedAt: 12_345,
      tools: [{
        name: "project_search",
        description: "Search the project.",
        resourceId: "resource-project-search",
        active: true,
        promptGuidelines: ["Prefer exact terms."],
        fields: [{
          path: "query",
          title: "Query",
          description: "Text to find.",
          type: "string",
          required: true,
          secret: false,
          enumValues: [],
          constraints: { minimumLength: 1 }
        }],
        allowsAdditionalFields: false,
        source: {
          path: "extensions/search.ts",
          name: "project-search",
          scope: "project",
          origin: "topLevel",
          baseDirectory: "D:\\workspace"
        }
      }]
    });
    expect(calls).toEqual([{
      service: "joko.v1.ToolService",
      method: "getRuntimeToolCatalog",
      sessionId: "session-tools"
    }]);
    gateway.disconnect();
  });
});

describe("durable background-task history", () => {
  it("collects every page and preserves unknown progress separately from measured zero", async () => {
    const requests: any[] = [];
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        if (method.localName === "getSnapshot") {
          return response(method, create(GetSnapshotResponseSchema, {
            snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
          }));
        }
        requests.push(input);
        const second = input.page?.pageToken === "page-2";
        return response(method, create(ListBackgroundTasksResponseSchema, {
          backgroundTasks: [second ? {
            backgroundTaskId: "task-finished",
            backendId: "backend-a",
            targetId: "target-a",
            sessionId: "session-background",
            displayName: "Finished",
            state: BackgroundTaskState.SUCCEEDED,
            progressRatio: 0,
            startedAt: { seconds: 3n },
            endedAt: { seconds: 4n },
            createdAt: { seconds: 2n },
            updatedAt: { seconds: 4n },
            version: { revision: { value: 12n } }
          } : {
            backgroundTaskId: "task-running",
            parentTaskId: "parent-a",
            backendId: "backend-a",
            targetId: "target-a",
            sessionId: "session-background",
            runId: "run-a",
            displayName: "Running",
            state: BackgroundTaskState.RUNNING,
            statusText: "Inspecting",
            startedAt: { seconds: 1n },
            createdAt: { seconds: 1n },
            updatedAt: { seconds: 2n },
            version: { revision: { value: 11n } }
          }],
          page: { nextPageToken: second ? "" : "page-2", totalSize: 2n }
        }));
      }),
      stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(
      { id: "connection-background", deviceId: "device-test", name: "Browser", origin: "https://orchestrator.example" , serverId: "server-test" },
      "secret",
      {},
      () => transport
    );
    await gateway.connect();
    requests.length = 0;

    const tasks = await gateway.listBackgroundTasks("session-background");

    expect(requests).toEqual([
      { sessionId: "session-background", page: { pageSize: 500, pageToken: "" } },
      { sessionId: "session-background", page: { pageSize: 500, pageToken: "page-2" } }
    ]);
    expect(tasks[0]).toMatchObject({
      id: "task-running",
      state: "running",
      parentTaskId: "parent-a",
      runId: "run-a",
      createdAt: 1_000,
      updatedAt: 2_000,
      revision: 11n
    });
    expect(tasks[0]?.progressRatio).toBeUndefined();
    expect(tasks[1]).toMatchObject({
      id: "task-finished",
      state: "completed",
      progressRatio: 0,
      endedAt: 4_000,
      revision: 12n
    });
    gateway.disconnect();
  });
});

describe("Backend-neutral native session discovery", () => {
  it("uses SessionService without sending or branching on a Backend ID", async () => {
    const calls: Array<{ service: string; method: string; input: unknown }> = [];
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        if (method.localName === "getSnapshot") {
          return response(method, create(GetSnapshotResponseSchema, {
            snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
          }));
        }
        calls.push({ service: method.parent.typeName, method: method.localName, input });
        return response(method, create(DiscoverNativeSessionsResponseSchema, {
          sessions: [{
            nativeSessionId: "native-1",
            nativeReference: "opaque-native-reference",
            name: "Recovered task",
            workspaceRoot: "workspace",
            messageCount: 7n,
            modifiedAt: { seconds: 2n },
            state: NativeSessionCandidateState.READY
          }, {
            nativeSessionId: "native-error",
            nativeReference: "opaque-error-reference",
            name: "Unreadable task",
            workspaceRoot: "workspace",
            state: NativeSessionCandidateState.ERROR
          }, {
            nativeSessionId: "native-unknown",
            nativeReference: "opaque-unknown-reference",
            name: "Unknown task",
            workspaceRoot: "workspace",
            state: NativeSessionCandidateState.UNSPECIFIED
          }]
        }));
      }),
      stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(
      { id: "connection-discovery", deviceId: "device-test", name: "Browser", origin: "https://orchestrator.example" , serverId: "server-test" },
      "secret",
      {},
      () => transport
    );
    await gateway.connect();
    calls.length = 0;

    await expect(gateway.discoverNativeSessions("target-1")).resolves.toEqual([
      {
        id: "native-1",
        reference: "opaque-native-reference",
        name: "Recovered task",
        workspaceRoot: "workspace",
        messageCount: 7,
        modifiedAt: 2_000,
        state: "ready"
      },
      {
        id: "native-error",
        reference: "opaque-error-reference",
        name: "Unreadable task",
        workspaceRoot: "workspace",
        messageCount: 0,
        modifiedAt: 0,
        state: "error"
      },
      {
        id: "native-unknown",
        reference: "opaque-unknown-reference",
        name: "Unknown task",
        workspaceRoot: "workspace",
        messageCount: 0,
        modifiedAt: 0,
        state: "error"
      }
    ]);
    expect(calls).toEqual([{
      service: "joko.v1.SessionService",
      method: "discoverNativeSessions",
      input: { targetId: "target-1", page: { pageSize: 500, pageToken: "" } }
    }]);
    gateway.disconnect();
  });

  it.each(["caller", "connection"] as const)(
    "rejects native discovery after %s cancellation even when the transport returns a late page",
    async (cancellation) => {
      let resolveDiscovery!: () => void;
      let dispatchedSignal: AbortSignal | undefined;
      const transport = {
        unary: vi.fn(async (method: any, signal: AbortSignal | undefined) => {
          if (method.localName === "getSnapshot") {
            return response(method, create(GetSnapshotResponseSchema, {
              snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
            }));
          }
          if (method.localName !== "discoverNativeSessions") throw new Error(`Unexpected method: ${method.localName}`);
          dispatchedSignal = signal;
          await new Promise<void>((resolve) => { resolveDiscovery = resolve; });
          return response(method, create(DiscoverNativeSessionsResponseSchema, {
            sessions: [{
              nativeSessionId: "native-late",
              nativeReference: "opaque-late",
              name: "Late task",
              workspaceRoot: "workspace",
              state: NativeSessionCandidateState.READY
            }]
          }));
        }),
        stream: vi.fn(async (method: any) => response(method, idleStream(), true))
      } as unknown as Transport;
      const gateway = createOrchestratorGateway(
        { id: "connection-discovery-cancel", deviceId: "device-test", name: "Browser", origin: "https://orchestrator.example", serverId: "server-test" },
        "secret",
        {},
        () => transport
      );
      await gateway.connect();
      try {
        const cancelledBeforeDispatch = new AbortController();
        cancelledBeforeDispatch.abort();
        await expect(gateway.discoverNativeSessions("target-1", cancelledBeforeDispatch.signal))
          .rejects.toMatchObject({ name: "AbortError" });
        expect(vi.mocked(transport.unary).mock.calls.filter(([method]) => method.localName === "discoverNativeSessions"))
          .toHaveLength(0);

        const caller = new AbortController();
        const pending = gateway.discoverNativeSessions("target-1", caller.signal);
        await vi.waitFor(() => expect(dispatchedSignal).toBeDefined());
        expect(dispatchedSignal!.aborted).toBe(false);
        if (cancellation === "caller") caller.abort();
        else gateway.disconnect();
        expect(dispatchedSignal!.aborted).toBe(true);
        resolveDiscovery();
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
        expect(vi.mocked(transport.unary).mock.calls.filter(([method]) => method.localName === "discoverNativeSessions"))
          .toHaveLength(1);
      } finally {
        gateway.disconnect();
      }
    }
  );

  it("collects every native Session discovery page beyond the first 100 candidates", async () => {
    const candidates = Array.from({ length: 101 }, (_, index) => ({
      nativeSessionId: `native-${index + 1}`,
      nativeReference: `opaque-${index + 1}`,
      name: `Recovered task ${index + 1}`,
      workspaceRoot: "workspace",
      state: NativeSessionCandidateState.READY
    }));
    const pageTokens: string[] = [];
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        if (method.localName === "getSnapshot") {
          return response(method, create(GetSnapshotResponseSchema, {
            snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
          }));
        }
        const token = input.page?.pageToken ?? "";
        pageTokens.push(token);
        return response(method, create(DiscoverNativeSessionsResponseSchema, token === ""
          ? { sessions: candidates.slice(0, 100), page: { nextPageToken: "native-page-2", totalSize: 101n } }
          : { sessions: candidates.slice(100), page: { totalSize: 101n } }));
      }),
      stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(
      { id: "connection-discovery-pages", deviceId: "device-test", name: "Browser", origin: "https://orchestrator.example" , serverId: "server-test" },
      "secret",
      {},
      () => transport
    );
    await gateway.connect();
    pageTokens.length = 0;

    const result = await gateway.discoverNativeSessions("target-1");
    expect(result).toHaveLength(101);
    expect(result.at(-1)).toMatchObject({ id: "native-101", reference: "opaque-101" });
    expect(pageTokens).toEqual(["", "native-page-2"]);
    gateway.disconnect();
  });

  it("rejects a cyclic native Session discovery cursor instead of returning a partial picker", async () => {
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        if (method.localName === "getSnapshot") {
          return response(method, create(GetSnapshotResponseSchema, {
            snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
          }));
        }
        const token = input.page?.pageToken ?? "";
        return response(method, create(DiscoverNativeSessionsResponseSchema, {
          page: { nextPageToken: token === "" ? "loop" : "loop", totalSize: 1n }
        }));
      }),
      stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(
      { id: "connection-discovery-cycle", deviceId: "device-test", name: "Browser", origin: "https://orchestrator.example" , serverId: "server-test" },
      "secret",
      {},
      () => transport
    );
    await gateway.connect();

    await expect(gateway.discoverNativeSessions("target-1"))
      .rejects.toThrow("cyclic native Session discovery page token");
    gateway.disconnect();
  });

  it("maps one Backend task catalog without coupling it to a Target request", async () => {
    const calls: Array<{ method: string; input: unknown }> = [];
    let sourceSizeBytes: bigint | undefined;
    const transport = {
      unary: vi.fn(async (method: any, _signal: unknown, _timeout: unknown, _headers: unknown, input: any) => {
        if (method.localName === "getSnapshot") {
          return response(method, create(GetSnapshotResponseSchema, {
            snapshot: create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } })
          }));
        }
        calls.push({ method: method.localName, input });
        return response(method, create(ScanNativeSessionCatalogResponseSchema, {
          entries: [{
            nativeSessionId: "native-dialogue",
            nativeReference: "opaque-dialogue",
            ...(sourceSizeBytes === undefined ? {} : { sourceSizeBytes }),
            title: "Recovered dialogue",
            workingDirectory: "D:\\workspace",
            createdAt: { seconds: 1n },
            modifiedAt: { seconds: 3n },
            archived: true,
            placement: NativeSessionPlacement.DIALOGUE,
            targetId: "target-existing",
            existingSessionId: "session-existing"
          }],
          rejectedCount: 7n,
          existingCount: 5n,
          snapshotToken: "snapshot-token"
        }));
      }),
      stream: vi.fn(async (method: any) => response(method, idleStream(), true))
    } as unknown as Transport;
    const gateway = createOrchestratorGateway(
      { id: "connection-catalog", deviceId: "device-test", name: "Browser", origin: "https://orchestrator.example", serverId: "server-test" },
      "secret",
      {},
      () => transport
    );
    await gateway.connect();
    calls.length = 0;

    await expect(gateway.scanNativeSessionCatalog("codex")).resolves.toEqual({
      entries: [{
        id: "native-dialogue",
        reference: "opaque-dialogue",
        title: "Recovered dialogue",
        workingDirectory: "D:\\workspace",
        createdAt: 1_000,
        modifiedAt: 3_000,
        archived: true,
        placement: "dialogue",
        targetId: "target-existing",
        existingSessionId: "session-existing"
      }],
      rejectedCount: 7,
      existingCount: 5,
      snapshotToken: "snapshot-token"
    });
    expect(calls).toEqual([{
      method: "scanNativeSessionCatalog",
      input: { backendId: "codex", force: false }
    }]);
    for (const measured of [0n, 9_007_199_254_740_993n]) {
      sourceSizeBytes = measured;
      const scan = await gateway.scanNativeSessionCatalog("codex", { force: true });
      expect(scan.entries[0]?.sourceSizeBytes).toBe(measured);
    }
    gateway.disconnect();
  });
});

describe("authoritative session context state", () => {
  const session = {
    sessionId: "session-1",
    backendId: "pi-1",
    targetId: "target-1",
    location: { kind: { case: "serviceNode" as const, value: {} } },
    state: SessionState.IDLE,
    context: {
      usedTokens: 10n,
      contextWindowTokens: 100n,
      cumulativeUsage: { inputTokens: 4n, outputTokens: 2n, cacheReadTokens: 1n, cacheWriteTokens: 3n, totalTokens: 10n }
    }
  };

  it("projects the active collaboration lead warning only from the owner's Session", () => {
    const mapped = mapSnapshot(create(SnapshotSchema, { sessions: [
      { ...session, activeCollaborationLead: true }, { ...session, sessionId: "ordinary" }
    ] }));
    expect(mapped.sessions.find(task => task.id === session.sessionId)?.activeCollaborationLead).toBe(true);
    expect(mapped.sessions.find(task => task.id === "ordinary")?.activeCollaborationLead).toBeUndefined();
  });

  it("uses only the backend-neutral session state and never infers policy from adapter settings", () => {
    const withContextState = create(SnapshotSchema, {
      sessions: [{ ...session, contextState: { autoCompaction: true, autoRetry: false } }],
      settings: { ...governance, pi: [{ backendId: "pi-1", autoCompaction: false, autoRetry: true }] },
      pi: { sessions: [{
        backendId: "pi-1",
        targetId: "target-1",
        productSessionId: "session-1",
        sessionState: { autoCompaction: false, autoRetry: true }
      }] }
    });
    expect(mapSnapshot(withContextState).sessions[0]?.context).toMatchObject({ autoCompact: true, autoRetry: false });
    expect(mapSnapshot(withContextState).sessions[0]?.usage?.cacheWriteTokens).toBe(3);
    expect(mapSnapshot(withContextState).sessions[0]?.usage?.totalTokens).toBe(10);

    const fromSettings = create(SnapshotSchema, {
      sessions: [session],
      settings: { ...governance, pi: [{ backendId: "pi-1", autoCompaction: false, autoRetry: true }] }
    });
    expect(mapSnapshot(fromSettings).sessions[0]?.context).not.toHaveProperty("autoCompact");
    expect(mapSnapshot(fromSettings).sessions[0]?.context).not.toHaveProperty("autoRetry");

    const withoutAuthority = mapSnapshot(create(SnapshotSchema, { sessions: [session] }));
    expect(withoutAuthority.sessions[0]?.context).not.toHaveProperty("autoCompact");
    expect(withoutAuthority.sessions[0]?.context).not.toHaveProperty("autoRetry");
  });

  it("does not rewrite authoritative session context when adapter settings change", () => {
    const raw = create(SnapshotSchema, {
      generation: 1n,
      resumeCursor: { generation: 1n, sequence: 0n },
      sessions: [{ ...session, contextState: { autoCompaction: false, autoRetry: false } }],
      settings: { ...governance, pi: [{ backendId: "pi-1", autoCompaction: false, autoRetry: false }] }
    });
    const event = create(EventSchema, {
      eventId: "settings-1",
      cursor: { generation: 1n, sequence: 1n },
      payload: { kind: { case: "settingsChanged", value: { settings: {
        ...governance,
        pi: [{ backendId: "pi-1", autoCompaction: true, autoRetry: true }]
      } } } }
    });

    const projected = projectSnapshotEvent(raw, mapSnapshot(raw), event).snapshot;
    expect(projected.sessions[0]?.context).toMatchObject({ autoCompact: false, autoRetry: false });
  });
});

function response(method: any, message: any, stream = false): any {
  return {
    stream,
    service: method.parent,
    method,
    header: new Headers(),
    trailer: new Headers(),
    message
  };
}

function failingStream(error: Error): AsyncIterable<never> {
  return {
    async *[Symbol.asyncIterator]() {
      throw error;
    }
  };
}

async function* idleStream(): AsyncIterable<never> {
  await new Promise<never>(() => undefined);
}

function serverInfoResponse() {
  return create(GetServerInfoResponseSchema, {
    server: {
      serverId: "orchestrator-1",
      displayName: "Orchestrator",
      version: "0.1.0",
      apiVersion: "joko.v1",
      pairingEnabled: false
    }
  });
}
