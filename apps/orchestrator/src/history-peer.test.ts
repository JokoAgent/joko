import { create } from "@bufbuild/protobuf";
import { DevicePeerHostedAgentResultSchema, HostedAgentPeerMethod } from "@joko/contracts";
import { createInProcessDevicePeerHarness } from "@joko/device-peer";
import { OperationalStore } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DevicePeerOwner } from "./device-peer-owner.js";
import { createDevicePeerHistoryRemote, withHistoryReadPeerPort } from "./history-peer.js";
import { SessionHelperToolBridgeProvider } from "./session-helper-tool-provider.js";

const NOW = Date.UTC(2026, 6, 1, 12, 0, 0);

function seedNode(store: OperationalStore, prefix: string, sessions: readonly { id: string; title: string; messages: readonly { id: string; role: "user" | "assistant"; text: string }[] }[]) {
  store.upsertBackend({
    id: "pi",
    displayName: "Pi",
    version: "test",
    health: "healthy",
    adapterKind: "pi",
    instanceGeneration: 1,
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  store.upsertTarget({
    id: `${prefix}-target`,
    backendId: "pi",
    displayName: `${prefix} Workspace`,
    workspaceRoot: `/work/${prefix}`,
    managed: false,
    trusted: true
  });
  for (let i = 0; i < sessions.length; i += 1) {
    const spec = sessions[i]!;
    store.createSession({
      id: spec.id,
      backendId: "pi",
      targetId: `${prefix}-target`,
      title: spec.title,
      binding: { opaqueRef: `${spec.id}.jsonl`, generation: 7 },
      pinned: false,
      archived: false,
      fastMode: false,
      permissionMode: "ask",
      planMode: false,
      createdAt: NOW + i * 1_000,
      updatedAt: NOW + i * 1_000 + 500
    });
    for (let m = 0; m < spec.messages.length; m += 1) {
      const msg = spec.messages[m]!;
      store.appendEvent({
        id: msg.id,
        backendId: "pi",
        targetId: `${prefix}-target`,
        sessionId: spec.id,
        generation: 7,
        emittedAt: NOW + i * 1_000 + m * 100,
        traceId: `test:${msg.id}`,
        payload: {
          type: "message_complete",
          role: msg.role,
          blocks: [{ kind: "text", text: msg.text }]
        }
      });
    }
  }
}

async function callNested(provider: SessionHelperToolBridgeProvider, name: string, args: Record<string, unknown>, sessionId = "local-caller") {
  const result = await provider.callTool("call_tool", { name, args }, undefined, {
    sessionId,
    targetId: "local-target",
    generation: 7,
    assertCurrent: () => undefined
  });
  return (result.structuredContent ?? {}) as Record<string, unknown>;
}

describe("cross-device history discovery, search, and read", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  });

  function setupTwoNodes(beforeRemoteQuery?: () => Promise<void>) {
    const localStore = new OperationalStore(":memory:");
    const remoteStore = new OperationalStore(":memory:");
    cleanups.push(() => { localStore.close(); remoteStore.close(); });

    seedNode(localStore, "local", [
      {
        id: "local-caller",
        title: "Remote Build Investigation",
        messages: [
          { id: "lm-1", role: "user", text: "Check deployment checklist for alpha" },
          { id: "lm-2", role: "assistant", text: "Alpha deployment checklist verified locally." }
        ]
      }
    ]);

    seedNode(remoteStore, "remote", [
      {
        id: "remote-s1",
        title: "Remote Build Investigation",
        messages: [
          { id: "rm-1", role: "user", text: "Why did alpha deployment checklist fail on Mac Studio?" },
          { id: "rm-2", role: "assistant", text: "Found stale cache on Mac Studio." }
        ]
      },
      {
        id: "remote-s2",
        title: "Remote Large Transcript",
        messages: Array.from({ length: 12 }, (_, idx) => ({
          id: `rm-big-${idx}`,
          role: idx % 2 === 0 ? "user" as const : "assistant" as const,
          text: `Chunk ${idx}: ` + "x".repeat(9_000)
        }))
      }
    ]);

    const localConn = localStore.createConnection({
      id: "conn-local",
      deviceId: "dev-local",
      name: "Local Workstation",
      authKeyDigest: "local-digest",
      device: { defaultName: "Local Workstation", kind: "desktop", platform: "windows" }
    });
    const remoteConn = localStore.createConnection({
      id: "conn-remote",
      deviceId: "dev-mac",
      name: "Mac Studio",
      authKeyDigest: "mac-digest",
      device: { defaultName: "Mac Studio", kind: "desktop", platform: "macos" }
    });
    const offlineConn = localStore.createConnection({
      id: "conn-offline",
      deviceId: "dev-offline",
      name: "Offline Server",
      authKeyDigest: "offline-digest",
      device: { defaultName: "Offline Server", kind: "service", platform: "linux" }
    });
    const legacyConn = localStore.createConnection({
      id: "conn-legacy",
      deviceId: "dev-legacy",
      name: "Legacy Linux",
      authKeyDigest: "legacy-digest",
      device: { defaultName: "Legacy Linux", kind: "service", platform: "linux" }
    });
    const disabledConn = localStore.createConnection({
      id: "conn-disabled",
      deviceId: "dev-disabled",
      name: "Disabled Desktop",
      authKeyDigest: "disabled-digest",
      device: { defaultName: "Disabled Desktop", kind: "desktop", platform: "linux" }
    });
    localStore.createConnection({
      id: "conn-phone",
      deviceId: "dev-phone",
      name: "iPhone",
      authKeyDigest: "phone-digest",
      device: { defaultName: "iPhone", kind: "mobile", platform: "ios" }
    });

    for (const id of [localConn.deviceId, remoteConn.deviceId, offlineConn.deviceId, legacyConn.deviceId]) {
      localStore.setDeviceRemoteControlEnabled(id, true);
    }
    localStore.setDeviceControlRelation({ controllerDeviceId: localConn.deviceId, targetDeviceId: remoteConn.deviceId, outboundEnabled: true, inboundAllowed: true });
    localStore.setDeviceControlRelation({ controllerDeviceId: localConn.deviceId, targetDeviceId: offlineConn.deviceId, outboundEnabled: true, inboundAllowed: true });
    localStore.setDeviceControlRelation({ controllerDeviceId: localConn.deviceId, targetDeviceId: legacyConn.deviceId, outboundEnabled: true, inboundAllowed: true });
    localStore.setDeviceControlRelation({ controllerDeviceId: localConn.deviceId, targetDeviceId: disabledConn.deviceId, outboundEnabled: true, inboundAllowed: false });

    const remoteProvider = new SessionHelperToolBridgeProvider({
      store: remoteStore,
      host: () => undefined,
      now: () => NOW
    });
    const remotePort = withHistoryReadPeerPort(
      { invoke: vi.fn(async () => new Uint8Array()), retire: async () => {} },
      { execute: async (tool, args, signal) => {
        await beforeRemoteQuery?.();
        return remoteProvider.executeRemoteHistoryQuery(tool, args, signal);
      } }
    );

    const peers = new DevicePeerOwner({
      store: localStore,
      localDesktopHostConnection: c => c.id === localConn.id
    });
    cleanups.push(() => { peers.shutdown(); });

    peers.registerRoute(localConn, createInProcessDevicePeerHarness({
      targetDeviceId: localConn.deviceId,
      capabilities: ["files", "process", "history_read"],
      agent: { handle: async () => { throw new Error("local route should not be dispatched over network"); } }
    }).transport);

    const macLease = peers.registerRoute(remoteConn, createInProcessDevicePeerHarness({
      targetDeviceId: remoteConn.deviceId,
      capabilities: ["files", "process", "history_read"],
      agent: {
        handle: async (frame, signal) => {
          const command = frame.payload as { action?: { case?: string; value?: { method?: HostedAgentPeerMethod; requestBytes?: Uint8Array } } };
          const action = command?.action;
          if (action?.case !== "invokeHostedAgent" || !action.value) throw new Error("unexpected command");
          const responseBytes = await remotePort.invoke(
            action.value.method!,
            action.value.requestBytes ?? new Uint8Array(),
            signal,
            { controllerDeviceId: localConn.deviceId }
          );
          return {
            outcome: "completed",
            value: {
              case: "hostedAgent",
              value: create(DevicePeerHostedAgentResultSchema, { responseBytes })
            }
          };
        }
      }
    }).transport);

    peers.registerRoute(legacyConn, createInProcessDevicePeerHarness({
      targetDeviceId: legacyConn.deviceId,
      capabilities: ["files", "process"],
      agent: { handle: async () => { throw new Error("legacy peer has no history_read"); } }
    }).transport);

    const historyRemote = createDevicePeerHistoryRemote({ store: localStore, peers });
    let partnerCanonical = false;
    const localProvider = new SessionHelperToolBridgeProvider({
      store: localStore,
      host: () => undefined,
      historyRemote: () => historyRemote,
      isPartnerCanonicalTask: () => partnerCanonical,
      now: () => NOW
    });

    return {
      localStore,
      remoteStore,
      localConn,
      remoteConn,
      peers,
      macLease,
      localProvider,
      remoteProvider,
      setPartnerCanonical: (value: boolean) => { partnerCanonical = value; }
    };
  }

  it("discovers authorized computers with explicit availability reasons and excludes mobile devices", async () => {
    const env = setupTwoNodes();
    const res = await callNested(env.localProvider, "list_history_devices", {});
    expect(res["ok"]).toBe(true);
    const devices = (res["data"] as { devices: Array<Record<string, unknown>> }).devices;
    expect(devices).toEqual([
      { deviceId: "local", deviceName: "Local Workstation", local: true, available: true },
      { deviceId: "dev-disabled", deviceName: "Disabled Desktop", local: false, available: false, unavailableReason: "REMOTE_DISABLED" },
      { deviceId: "dev-legacy", deviceName: "Legacy Linux", local: false, available: false, unavailableReason: "REMOTE_UNSUPPORTED" },
      { deviceId: "dev-mac", deviceName: "Mac Studio", local: false, available: true },
      { deviceId: "dev-offline", deviceName: "Offline Server", local: false, available: false, unavailableReason: "REMOTE_DEVICE_OFFLINE" }
    ]);
  });

  it("lists and searches across all authorized computers with grouped per-device pagination and qualified IDs", async () => {
    const env = setupTwoNodes();

    const allSessions = await callNested(env.localProvider, "list_sessions", { device: "all" });
    expect(allSessions["ok"]).toBe(true);
    const listData = allSessions["data"] as {
      partial: boolean;
      groups: Array<Record<string, unknown>>;
    };
    expect(listData.partial).toBe(true);
    const localGroup = listData.groups.find(g => g["deviceId"] === "local")!;
    const macGroup = listData.groups.find(g => g["deviceId"] === "dev-mac")!;
    const offlineGroup = listData.groups.find(g => g["deviceId"] === "dev-offline")!;
    expect(localGroup).toMatchObject({ ok: true, sessions: [{ id: "local-caller", title: "Remote Build Investigation" }] });
    expect(macGroup["ok"]).toBe(true);
    expect((macGroup["sessions"] as Array<{ id: string }>).map(s => s.id)).toEqual(
      expect.arrayContaining(["dev-mac::remote-s1", "dev-mac::remote-s2"])
    );
    expect(offlineGroup).toMatchObject({ ok: false, errorCode: "REMOTE_DEVICE_OFFLINE" });

    const firstPage = await callNested(env.localProvider, "list_sessions", { device: "all", limit: 1 });
    const firstPageData = firstPage["data"] as { groups: Array<Record<string, unknown>> };
    const firstLocal = firstPageData.groups.find(g => g["deviceId"] === "local")!;
    const firstRemote = firstPageData.groups.find(g => g["deviceId"] === "dev-mac")!;
    expect(firstLocal["hasMore"]).toBe(false);
    expect(firstRemote).toMatchObject({ ok: true, hasMore: true, nextCursor: expect.any(String),
      sessions: [{ id: "dev-mac::remote-s2" }] });
    const nextPage = await callNested(env.localProvider, "list_sessions", {
      device: "dev-mac", limit: 1, cursor: firstRemote["nextCursor"]
    });
    expect(nextPage).toMatchObject({ ok: true, data: { partial: false, groups: [
      { deviceId: "dev-mac", hasMore: false, sessions: [{ id: "dev-mac::remote-s1", title: "Remote Build Investigation" }] }
    ] } });

    // device="all" rejects cursor
    const badCursor = await callNested(env.localProvider, "list_sessions", { device: "all", cursor: "abc" });
    expect(badCursor).toMatchObject({ ok: false, errorCode: "INVALID_ARGS" });

    // Search across all devices qualifies hits and session metadata
    const searchAll = await callNested(env.localProvider, "search_chat_history", { device: "all", query: "deployment checklist" });
    expect(searchAll["ok"]).toBe(true);
    const searchData = searchAll["data"] as { groups: Array<Record<string, unknown>> };
    const macSearch = searchData.groups.find(g => g["deviceId"] === "dev-mac")!;
    expect(macSearch["ok"]).toBe(true);
    expect((macSearch["hits"] as Array<{ sessionId: string }>)[0]?.sessionId).toBe("dev-mac::remote-s1");
    expect(Object.keys(macSearch["sessions"] as Record<string, unknown>)).toContain("dev-mac::remote-s1");

    // Local search rejects remote qualified session_ids
    const badLocal = await callNested(env.localProvider, "search_chat_history", {
      query: "deployment",
      session_ids: ["dev-mac::remote-s1"]
    });
    expect(badLocal).toMatchObject({ ok: false, errorCode: "INVALID_ARGS" });
  });

  it("reads single remote sessions via get_chat_history with 64 KiB soft budget pagination and fails closed on revocation", async () => {
    const env = setupTwoNodes();

    // Mixed local + remote IDs rejected
    const mixed = await callNested(env.localProvider, "get_chat_history", {
      session_ids: ["local-caller", "dev-mac::remote-s1"]
    });
    expect(mixed).toMatchObject({ ok: false, errorCode: "INVALID_ARGS" });

    // Read single remote session
    const remoteRead = await callNested(env.localProvider, "get_chat_history", {
      session_ids: ["dev-mac::remote-s1"],
      order: "asc"
    });
    expect(remoteRead["ok"]).toBe(true);
    const readData = remoteRead["data"] as {
      sessions: Record<string, { title: string }>;
      messages: Array<{ sessionId: string; content: unknown }>;
    };
    expect(readData.sessions["dev-mac::remote-s1"]?.title).toBe("Remote Build Investigation");
    expect(readData.messages).toHaveLength(2);
    expect(readData.messages[0]?.sessionId).toBe("dev-mac::remote-s1");
    expect(JSON.stringify(readData.messages[1]?.content)).toContain("stale cache on Mac Studio");

    // 64 KiB soft budget splits large transcript cleanly and continues via nextCursor
    const page1 = await callNested(env.localProvider, "get_chat_history", {
      session_ids: ["dev-mac::remote-s2"],
      order: "asc",
      limit: 50
    });
    expect(page1["ok"]).toBe(true);
    const page1Data = page1["data"] as { messages: Array<{ id: string }>; hasMore: boolean; nextCursor: string | null };
    expect(page1Data.messages.length).toBeGreaterThan(0);
    expect(page1Data.messages.length).toBeLessThan(12);
    expect(page1Data.hasMore).toBe(true);
    expect(page1Data.nextCursor).toBeTruthy();

    const page2 = await callNested(env.localProvider, "get_chat_history", {
      session_ids: ["dev-mac::remote-s2"],
      order: "asc",
      limit: 50,
      cursor: page1Data.nextCursor!
    });
    expect(page2["ok"]).toBe(true);
    const page2Data = page2["data"] as { messages: Array<{ id: string }>; hasMore: boolean };
    expect(page1Data.messages.length + page2Data.messages.length).toBe(12);
    expect(page2Data.hasMore).toBe(false);

    // Non-recursive guarantee on target executor
    const recursiveAttempt = await env.remoteProvider.executeRemoteHistoryQuery("list_sessions", { device: "all" });
    expect(recursiveAttempt).toMatchObject({ ok: false, errorCode: "INVALID_ARGS" });

    // Revoking relation fails closed immediately (no stale cache fallback)
    env.localStore.setDeviceControlRelation({
      controllerDeviceId: env.localConn.deviceId,
      targetDeviceId: env.remoteConn.deviceId,
      outboundEnabled: true,
      inboundAllowed: false
    });
    const afterRevoke = await callNested(env.localProvider, "get_chat_history", {
      session_ids: ["dev-mac::remote-s1"]
    });
    expect(afterRevoke).toMatchObject({ ok: false, errorCode: "REMOTE_DISABLED" });
  });

  it("blocks scoped/partner canonical tasks from expanding history access across devices", async () => {
    const env = setupTwoNodes();
    env.setPartnerCanonical(true);
    const deniedList = await callNested(env.localProvider, "list_history_devices", {});
    expect(deniedList).toMatchObject({ ok: false, errorCode: "HISTORY_SCOPE_DENIED" });
    const deniedRemote = await callNested(env.localProvider, "get_chat_history", {
      session_ids: ["dev-mac::remote-s1"]
    });
    expect(deniedRemote).toMatchObject({ ok: false, errorCode: "HISTORY_SCOPE_DENIED" });
  });

  it("discards a history response when the captured peer permission changes in flight", async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const env = setupTwoNodes(() => {
      enter();
      return released;
    });
    const read = callNested(env.localProvider, "get_chat_history", { session_ids: ["dev-mac::remote-s1"] });
    try {
      expect(await Promise.race([entered.then(() => "entered"), read])).toBe("entered");
      env.localStore.setDeviceControlRelation({
        controllerDeviceId: env.localConn.deviceId,
        targetDeviceId: env.remoteConn.deviceId,
        outboundEnabled: true,
        inboundAllowed: false
      });
    } finally {
      release();
    }
    const result = await read;
    expect(result).toMatchObject({ ok: false, errorCode: "REMOTE_ACCESS_REVOKED" });
    expect(result).not.toHaveProperty("data.messages");
    expect(JSON.stringify(result)).not.toContain("stale cache on Mac Studio");
  });
});
