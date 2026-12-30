import { create } from "@bufbuild/protobuf";
import { DevicePeerHostedAgentResultSchema, HostedAgentPeerMethod } from "@joko/contracts";
import { createInProcessDevicePeerHarness } from "@joko/device-peer";
import { OperationalStore, TaskShareStore } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DevicePeerOwner } from "./device-peer-owner.js";
import { createDevicePeerHistoryRemote, withHistoryReadPeerPort } from "./history-peer.js";
import { recordSessionHandoff } from "./session-handoff-links.js";
import { SessionHelperToolBridgeProvider } from "./session-helper-tool-provider.js";
import { persistSessionTaskActivity } from "./session-task-activity.js";
import { createRealtimeTaskControls } from "./voice-conversation/realtime-task-controls.js";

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

    const links: { sessionId: string; partnerId: string; role: string }[] = [];
    const profiles: { id: string; displayName: string; lifecycle: "active" | "paused" | "archived" }[] = [];
    const remoteProvider = new SessionHelperToolBridgeProvider({
      store: remoteStore,
      taskHistory: { serverId: "remote-server", profiles: () => profiles, partnerLink: id => links.find(link => link.sessionId === id),
        relationships: id => links.filter(link => link.partnerId === id) },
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
      remoteProvider, links, profiles,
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

  it("only reads terminal errors on explicit request and sanitizes every returned diagnostic field", async () => {
    const { remoteStore, localProvider } = setupTwoNodes();
    for (const terminal of [false, true]) {
      remoteStore.appendEvent({ id: "diagnostic-" + String(terminal), sessionId: "remote-s1", backendId: "pi", targetId: "remote-target",
        generation: 7, emittedAt: NOW + 100, traceId: "diagnostic", payload: { type: "error", terminal, error: {
          code: "SILENT_STOP_EXHAUSTED", phase: "stream", message: "Failed at /home/user/private/agent.json",
          retryable: false, stateMayHaveChanged: true, recovery: "Protect token=sk-test0123456789abcdefghijk"
        } } });
    }
    const session_ids = ["dev-mac::remote-s1"];
    const read = (args: Record<string, unknown> = {}) => callNested(localProvider, "get_chat_history", { session_ids, order: "asc", ...args });
    expect(await read()).toMatchObject({ data: { messages: [{ role: "user" }, { role: "assistant" }] } });
    const first = await read({ roles: ["user", "error"], limit: 1 });
    expect(first).toMatchObject({ data: { messages: [{ role: "user" }], hasMore: true } });
    const next = await read({ roles: ["user", "error"], limit: 1, cursor: (first["data"] as { nextCursor: string }).nextCursor });
    expect(next).toMatchObject({ data: { messages: [{ role: "error", id: "diagnostic-true", sessionId: "dev-mac::remote-s1",
      content: { code: "SILENT_STOP_EXHAUSTED", message: expect.stringContaining("[redacted-absolute-path]") } }], hasMore: false } });
    expect(JSON.stringify(next)).not.toMatch(/agent\.json|test0123456789|diagnostic-false/u);
    expect(await callNested(localProvider, "search_chat_history", { roles: ["error"], query: "Failed" })).toMatchObject({ errorCode: "INVALID_ARGS" });
  });

  it("filters search roles before counting, paging and expanding same-role context", async () => {
    const { localProvider, localStore: store } = setupTwoNodes();
    seedNode(store, "local", [{ id: "roles", title: "Test", messages: [
      { id: "q-first", role: "user", text: "earlier prompt" },
      ...Array.from({ length: 10 }, (_, i) => ({ id: "a" + i, role: "assistant" as const, text: "needle" })),
      { id: "q-match", role: "user", text: "needle" },
      ...Array.from({ length: 10 }, (_, i) => ({ id: "b" + i, role: "assistant" as const, text: "needle" })),
      { id: "q-last", role: "user", text: "next prompt" }
    ] }]);
    const search = await callNested(localProvider, "search_chat_history",
      { session_ids: ["roles"], roles: ["user"], query: "needle", context_radius: 1, limit: 1 });
    expect(search).toMatchObject({ ok: true, data: { pool_size: 1, hasMore: false,
      hits: [{ messageId: "q-match", context: [{ id: "q-first" }, { id: "q-match", isHit: true }, { id: "q-last" }] }] } });
  });

  it.each(["local", "dev-mac"])("keeps shared previews and live actions out of %s task results, matches and suggestions", async device => {
    const { localStore, remoteStore, localProvider } = setupTwoNodes();
    const store = device === "local" ? localStore : remoteStore;
    seedNode(store, "fixture", [{ id: "review", title: "Budget review",
      messages: [{ id: "ask", role: "user", text: "Confidential worksheet" }] }]);
    store.createRun({ id: "review-run", sessionId: "review", state: "running", source: "user", createdAt: NOW });
    store.appendEvent({ id: "called", sessionId: "review", runId: "review-run", backendId: "pi", targetId: "fixture-target",
      traceId: "call", generation: 7, emittedAt: NOW + 100, payload: { type: "tool_start", callId: "c", name: "privateWorkbook", input: "{}" } });
    const list = async (query: string) => {
      const result = await callNested(localProvider, "list_tasks", { device, query, view: "working" });
      expect(result).toMatchObject({ ok: true });
      const data = result["data"] as { groups?: unknown[] };
      return device === "local" ? data : data.groups![0];
    };
    const id = device === "local" ? "review" : "dev-mac::review";
    const visible = { id, title: "Budget review", phase: "running" };
    const details = { ...visible, preview: "Confidential worksheet", action: "privateWorkbook" };
    expect(await list("worksheet privateWorkbook")).toMatchObject({ tasks: [details] });
    const shares = new TaskShareStore(store);
    shares.create({ sessionId: "review", shareId: "share", invitationSha256Hex: "b".repeat(64) });
    const page = await list("Budget");
    expect(page).toMatchObject({ tasks: [visible], totalMatching: 1 });
    expect(JSON.stringify(page)).not.toMatch(/worksheet|privateWorkbook|"action"|"preview"/u);
    for (const query of ["worksheet", "privateWorkbook"]) {
      const miss = await list(query);
      expect(miss).toMatchObject({ tasks: [], totalMatching: 0, queryMatched: false, recentInView: [visible] });
      expect(JSON.stringify(miss)).not.toMatch(/worksheet|privateWorkbook|"action"|"preview"/u);
    }
    shares.end("share");
    expect(await list("worksheet privateWorkbook")).toMatchObject({ tasks: [details] });
  });

  it("binds task digests to the exact device and masks shared exchanges, tools, questions and queues", async () => {
    const { remoteStore, remoteProvider, localProvider } = setupTwoNodes();
    const digest = (id: string) => callNested(localProvider, "get_task_digest", { session_id: "dev-mac::" + id });
    expect(await digest("remote-s1")).toMatchObject({ ok: true, data: {
      session_id: "dev-mac::remote-s1", device: "dev-mac", phase: "idle", sessionUrl: "joko://task/remote-s1?server=remote-server",
      last_user_ask: "Why did alpha deployment checklist fail on Mac Studio?", last_assistant_line: "Found stale cache on Mac Studio."
    } });
    expect(await remoteProvider.executeRemoteHistoryQuery("get_task_digest", { session_id: "dev-mac::remote-s1" }))
      .toMatchObject({ errorCode: "INVALID_ARGS" });
    remoteStore.openInteraction({ sessionId: "remote-s1", traceId: "prompt", generation: 7, payload: {
      id: "p", kind: "question", title: "Choose", prompt: "Pending private question",
      fields: [{ id: "answer", kind: "text", label: "Answer", required: true, multiline: false }]
    } });
    expect(await digest("remote-s1")).toMatchObject({ data: { phase: "waiting-answer", pending_question: "Pending private question" } });
    new TaskShareStore(remoteStore).create({ sessionId: "remote-s1", shareId: "shared", invitationSha256Hex: "1".repeat(64) });
    const shared = await digest("remote-s1");
    expect(shared).toMatchObject({ data: { shared_task: true, pending_question: null, last_user_ask: null, last_assistant_line: null } });
    expect(JSON.stringify(shared)).not.toMatch(/stale cache|private question|queue_paused|tool_in_flight|invitation/u);
    remoteStore.updateSession("remote-s2", { title: "超".repeat(255) }, remoteStore.getSession("remote-s2").revision, NOW);
    const large = await digest("remote-s2");
    expect(large).toMatchObject({ ok: true, data: { session_id: "dev-mac::remote-s2", title: expect.any(String) } });
    expect(Buffer.byteLength(JSON.stringify(large["data"]))).toBeLessThanOrEqual(2048);
  });

  it("continues dispatched tasks by activity and ID and never includes shared lines or unrelated handoffs", async () => {
    const { localStore: store, localProvider } = setupTwoNodes();
    const list = (args: Record<string, unknown> = {}) => callNested(localProvider, "list_dispatched_tasks", args);
    seedNode(store, "local", Array.from({ length: 34 }, (_, index) => ({
      id: "child-" + index, title: "回".repeat(90), messages: [{ id: "letter-" + index, role: "user", text: "private " + index }]
    })));
    for (let i = 0; i < 34; i++) {
      recordSessionHandoff(store, i ? "local-caller" : "another-task", "child-" + i, "local-target", "/work/local");
    }
    store.updateSession("child-1", { archived: true }, store.getSession("child-1").revision, NOW);
    new TaskShareStore(store).create({ sessionId: "child-33", shareId: "shared", invitationSha256Hex: "a".repeat(64) });
    const first = await list();
    expect(first).toMatchObject({ ok: true, data: { total: 32, truncated: true, next_cursor: expect.any(String) } });
    const page = first["data"] as { tasks: { session_id: string }[]; next_cursor: string };
    expect(page.tasks.length).toBeLessThanOrEqual(30);
    expect(page.tasks[0]?.session_id).toBe("child-33");
    expect(JSON.stringify(first)).not.toContain("private 33");
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(12288);
    const second = (await list({ cursor: page.next_cursor }))["data"] as typeof page;
    expect(new Set([...page.tasks, ...second.tasks].map(task => task.session_id))).toEqual(
      new Set(Array.from({ length: 32 }, (_, i) => "child-" + (i + 2))));
    expect(await list({ include_archived: true })).toMatchObject({ data: { total: 33 } });
    expect(await list({ cursor: "malformed" })).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(await list({ origin_session_id: "another-task" })).toMatchObject({ errorCode: "INVALID_ARGS" });
  });

  it("uses saved teammate relationships across devices and removes archived profiles from every remote history tool", async () => {
    const { remoteStore, localProvider, remoteProvider, links, profiles } = setupTwoNodes();
    links.push({ sessionId: "remote-s1", partnerId: "a", role: "routine" }, { sessionId: "remote-s2", partnerId: "b", role: "history" });
    profiles.push({ id: "a", displayName: "Ada", lifecycle: "paused" }, { id: "b", displayName: "Ben", lifecycle: "archived" });
    const read = (tool: string, args: Record<string, unknown> = {}) => callNested(localProvider, tool, { device: "dev-mac", ...args });
    expect(await read("list_teammates")).toMatchObject({ data: { groups: [{
      teammates: [{ id: "a", name: "Ada", status: "paused" }], hasMore: false
    }] } });
    expect(await read("list_teammates", { teammate_id: "a" })).toMatchObject({ data: { groups: [{
      relationships: [{ sessionId: "dev-mac::remote-s1", role: "routine" }]
    }] } });
    expect(await read("list_teammates", { teammate_id: "b" })).toMatchObject({ data: { groups: [{ relationships: [] }] } });
    expect(await read("list_sessions", { teammate_id: "a", source: "bot" })).toMatchObject({ data: { groups: [{
      sessions: [{ id: "dev-mac::remote-s1", source: "bot", companion: { id: "a", role: "routine" },
        sessionUrl: "joko://task/remote-s1?server=remote-server" }]
    }] } });
    expect(await read("list_tasks")).toMatchObject({ data: { groups: [{ tasks: [{ id: "dev-mac::remote-s1", ownerBotId: "a" }] }] } });
    expect(await read("search_chat_history", { query: "stale cache", source: "bot", teammate_id: "a" }))
      .toMatchObject({ data: { groups: [{ hits: [{ sessionId: "dev-mac::remote-s1" }] }] } });
    expect(await read("search_chat_history", { query: "stale cache", source: "task" })).toMatchObject({ data: { groups: [{ hits: [] }] } });
    expect(await read("search_chat_history", { query: "Chunk" })).toMatchObject({ data: { groups: [{ hits: [], pool_size: 0 }] } });
    expect(await callNested(localProvider, "get_chat_history", { session_ids: ["dev-mac::remote-s2"] })).toMatchObject({ errorCode: "NOT_FOUND" });
    expect(await remoteProvider.executeRemoteHistoryQuery("list_teammates", { device: "all" })).toMatchObject({ errorCode: "INVALID_ARGS" });
    const owner = new SessionHelperToolBridgeProvider({ store: remoteStore, host: () => undefined, taskHistory: {
      profiles: () => profiles, relationships: id => links.filter(link => link.partnerId === id)
    } });
    seedNode(remoteStore, "local", [{ id: "local-caller", title: "owner", messages: [] }]);
    const first = await callNested(owner, "list_teammates", { limit: 1, cursor: "bad" });
    expect(first).toMatchObject({ data: { teammates: [{ id: "a" }], hasMore: true } });
    profiles.shift();
    expect(await callNested(owner, "list_teammates", { cursor: (first["data"] as { nextCursor: string }).nextCursor }))
      .toMatchObject({ data: { teammates: [{ id: "b", status: "archived" }], hasMore: false } });
  });

  it("orders and filters by the latest task activity independently of creation time", async () => {
    const { localProvider, remoteStore } = setupTwoNodes();
    const from = new Date(NOW + 10000).toISOString();
    remoteStore.appendEvent({ id: "late", sessionId: "remote-s1", generation: 7, traceId: "late", backendId: "pi",
      targetId: "remote-target", emittedAt: NOW + 10000, payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "late" }] } });
    expect(await callNested(localProvider, "list_sessions", { device: "dev-mac", from })).toMatchObject({ data: { groups: [{ sessions: [] }] } });
    expect(await callNested(localProvider, "list_sessions", { device: "dev-mac", time_field: "activity", from }))
      .toMatchObject({ data: { groups: [{ sessions: [{ id: "dev-mac::remote-s1", lastActivityAt: from, source: "task" }] }] } });
    expect(await callNested(localProvider, "list_sessions", { time_field: "unknown" })).toMatchObject({ errorCode: "INVALID_ARGS" });
  });

  it("intersects host visibility before counting and ranking even beyond the client ID filter limit", () => {
    const { remoteStore } = setupTwoNodes();
    const permitted = new Set(["remote-s2", ...Array.from({ length: 1001 }, (_, i) => "other-" + i)]);
    const input = { query: "stale cache", scope: { owner: true as const }, limit: 5 };
    expect(remoteStore.searchSessionMessages(input, { permittedSessionIds: permitted, roles: ["assistant"] })).toMatchObject({ totalSize: 0, matches: [] });
    permitted.add("remote-s1");
    expect(remoteStore.searchSessionMessages(input, { permittedSessionIds: permitted, roles: ["assistant"] })).toMatchObject({ totalSize: 1, matches: [{ sessionId: "remote-s1" }] });
    expect(remoteStore.searchSessionMessages({ ...input, filters: { sessionIds: ["remote-s2"] } }, { permittedSessionIds: permitted, roles: ["assistant"] })).toMatchObject({ totalSize: 0 });
    expect(() => remoteStore.searchSessionMessages({ ...input, filters: { sessionIds: [...permitted] } }, { permittedSessionIds: permitted, roles: ["assistant"] })).toThrow(/at most/);
  });

  it("uses the owner inbox projection without revealing interactions, archived tasks or private task data", async () => {
    const { localProvider, localStore: store } = setupTwoNodes();
    seedNode(store, "local", ["grant", "answer", "busy", "later", "archive"].map(id => ({
      id, title: id === "answer" ? "产品的发布计划" : id, messages: []
    })));
    store.openInteraction({ sessionId: "grant", generation: 7, traceId: "permission", payload: {
      id: "p", kind: "permission", title: "Permission", summary: "do not reveal", toolName: "write", risk: "high", choices: ["deny_once"]
    } });
    store.openInteraction({ sessionId: "answer", generation: 7, traceId: "question", payload: {
      id: "q", kind: "question", title: "Question", prompt: "do not reveal",
      fields: [{ id: "answer", kind: "text", label: "Answer", required: true, multiline: false }]
    } });
    store.createRun({ id: "ongoing", sessionId: "busy", state: "running", source: "user", createdAt: NOW });
    store.setSessionSnooze("later", NOW + 100_000, NOW);
    store.updateSession("archive", { archived: true }, store.getSession("archive").revision, NOW);
    const list = (args: Record<string, unknown>) => callNested(localProvider, "list_tasks", args);
    const all = await list({});
    expect(all).toMatchObject({ ok: true, data: { totalMatching: 5, counts: {
      inbox: 3, working: 1, snoozed: 1, archived: 1, needsAttention: 2
    }, tasks: expect.arrayContaining([expect.objectContaining({ id: "local-caller", isCurrent: true })]) } });
    expect(JSON.stringify(all)).not.toContain("do not reveal");
    expect(await list({ view: "needs_attention", phase: "waiting-permission" })).toMatchObject({
      data: { tasks: [{ id: "grant", section: "inbox", waitingKind: "permission", phase: "waiting_interaction" }] }
    });
    expect(await list({ view: "inbox", phase: "waiting-answer", query: "产品发布" })).toMatchObject({
      data: { tasks: [{ id: "answer", waitingKind: "answer" }] }
    });
    expect(await list({ view: "working", active_within_minutes: 1 })).toMatchObject({ data: { tasks: [{ id: "busy", phase: "running" }] } });
    expect(await list({ view: "snoozed" })).toMatchObject({ data: { tasks: [{ id: "later", snoozedUntil: new Date(NOW + 100_000).toISOString() }] } });
    expect(await list({ view: "archived" })).toMatchObject({ data: { tasks: [{ id: "archive", archived: true }] } });
    expect(await list({ idle_at_least_minutes: 1 })).toMatchObject({ data: { tasks: [] } });
    for (const invalid of [{ limit: 101 }, { scope: "all", teammate_id: "one" }, { cursor: "e30" }, { view: "unknown" }, { include_deleted: true }]) {
      expect(await list(invalid)).toMatchObject({ ok: false, errorCode: "INVALID_ARGS" });
    }
  });

  it("excludes a handled live checkout from both active directories and restores only its original inbox row", async () => {
    const { localProvider, localStore: store } = setupTwoNodes();
    const id = "release";
    store.createSession({ ...store.getSession("local-caller").descriptor, id, title: "Release checklist",
      binding: { opaqueRef: "release.jsonl", generation: 7 }, worktree: {
        leaseId: "lease", workspaceId: "branch", sourceCommit: "a".repeat(40), path: "/work/release",
        repositoryRoot: "/work/local", branch: "joko/release", sourceStrategy: "explicit", sourceRef: "refs/heads/main",
        sourceRefreshed: false, state: "active", acquiredAt: NOW, updatedAt: NOW } });
    store.createRun({ id: "quiet", sessionId: id, state: "running", source: "user", createdAt: NOW });
    store.setRunNotification(id, "quiet", "silent");
    persistSessionTaskActivity(store, id, { runId: "quiet", inboxPolicy: "silent" });
    store.updateRunState({ runId: "quiet", state: "completed", traceId: "settle", endedAt: NOW + 1 });
    expect(store.findSessionAttention(id)?.unread).not.toBe(true);
    const handledAt = store.markInboxHandled(id, { silentLeaseId: "lease" }, NOW + 1000);
    const list = (view: string) => callNested(localProvider, "list_tasks", { view, query: "release" });
    const voice = createRealtimeTaskControls({ store, sessionId: "local-caller", generation: 7, callId: "call",
      assertCurrent: () => {}, submit: async () => false, openTask: async () => true, isCanonical: () => false });
    expect(await list("all")).toMatchObject({ data: { counts: { archived: 1 }, tasks: [], totalMatching: 0 } });
    expect(await list("archived")).toMatchObject({ data: { tasks: [{ id, section: "archived",
      lastActivityAt: new Date(handledAt).toISOString() }] } });
    expect(await voice({ name: "list_tasks", view: "all", query: "release", limit: 1 }, "q"))
      .toMatchObject({ state: { tasks: [] } });
    expect(await voice({ name: "open_task", sessionId: id }, "q")).toEqual({ status: "not_accepted" });
    store.reopenHandledInboxTask(id, handledAt);
    expect(await list("inbox")).toMatchObject({ data: { tasks: [{ id, section: "inbox" }], counts: { archived: 0 } } });
    expect(await voice({ name: "list_tasks", view: "all", query: "release", limit: 1 }, "next"))
      .toMatchObject({ state: { tasks: [{ task_id: id, section: "inbox" }] } });
    expect(store.getSession(id).descriptor).toMatchObject({ archived: false, worktree: { leaseId: "lease", state: "active" } });
  });

  it("ages persisted errors at four hours by the original subject without acknowledging or hiding new failures", async () => {
    const { localProvider, remoteStore: store } = setupTwoNodes();
    const cutoff = NOW - 4 * 60 * 60 * 1000;
    const notice = (sessionId: string, kind: "error" | "done", at: number) => {
      const event = store.appendEvent({ id: sessionId + "-" + at, sessionId, generation: 7, traceId: "notice",
        backendId: "pi", targetId: "remote-target", emittedAt: at, payload: { type: "session_changed" } });
      return store.recordSessionAttention({ sessionId, kind, sourceCursor: event.globalCursor, traceId: "notice", at });
    };
    const stale = notice("remote-s1", "error", cutoff);
    const advanced = notice("remote-s1", "done", NOW - 10);
    expect(advanced).toMatchObject({ kind: "error", subjectCursor: stale.subjectCursor, updatedAt: NOW - 10 });
    notice("remote-s2", "error", cutoff + 1);
    const list = (phase?: string) => callNested(localProvider, "list_tasks", { device: "dev-mac", phase });
    expect(await list("errored")).toMatchObject({ data: { groups: [{ counts: { needsAttention: 1 }, totalMatching: 1,
      tasks: [{ id: "dev-mac::remote-s2", errored: true }] }] } });
    expect(await list("idle")).toMatchObject({ data: { groups: [{
      tasks: [{ id: "dev-mac::remote-s1", attention: false, phase: "idle" }]
    }] } });
    const voice = createRealtimeTaskControls({ store, sessionId: "remote-s2", generation: 7, callId: "call",
      assertCurrent: () => {}, submit: async () => false, openTask: async () => true, isCanonical: () => false });
    const clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
    try {
      const request = { name: "list_tasks", view: "needs_attention", query: "Remote", limit: 3 } as const;
      expect(await voice(request, "before")).toMatchObject({ state: { tasks: [{ task_id: "remote-s2", awaiting: true }] } });
      clock.mockReturnValue(NOW + 1);
      expect(await voice(request, "after")).toMatchObject({ state: { tasks: [] } });
    } finally { clock.mockRestore(); }
    expect(store.getSessionAttention("remote-s1")).toEqual(advanced);
    expect(advanced.errorExpiresAt).toBe(NOW);
    expect(store.getSession("remote-s2").descriptor.attention?.errorExpiresAt).toBe(NOW + 1);
    const renewed = notice("remote-s1", "error", NOW);
    expect(renewed.errorExpiresAt).toBe(NOW + 4 * 60 * 60 * 1000);
    expect(await list("errored")).toMatchObject({ data: { groups: [{ counts: { needsAttention: 2 }, totalMatching: 2 }] } });
    const done = notice("remote-s2", "done", NOW + 1);
    expect(done).toMatchObject({ kind: "done", unread: true, subjectCursor: done.attentionCursor });
    expect(done.errorExpiresAt).toBeUndefined();
  });

  it("distinguishes unresolved schedule failures from successful notices, stopped runs and private routines", async () => {
    const { localProvider, localStore: store } = setupTwoNodes();
    const ids = ["failure", "interrupt", "success", "stopped", "cancel", "routine", "quiet", "recovered", "dismissed", "rebound"];
    seedNode(store, "local", ids.map(id => ({ id, title: "Checks " + id, messages: [] })));
    for (const id of ids) {
      store.upsertSchedule({ id, name: "Check", targetId: "local-target", backendId: "pi", sessionMode: "bound",
        sessionId: id === "rebound" ? "stopped" : id,
        kind: "manual", enabled: id !== "interrupt", timezone: "UTC", now: NOW - 1000,
        prompt: { text: "Check", images: [], files: [], mentions: [], disposition: "prompt" },
        overlapPolicy: "skip", misfirePolicy: "skip", executionSnapshot: id === "routine" ? { partnerRoutine: {} } : {} });
    }
    let tick = NOW - 500;
    const record = (id: string, status: string, detail?: unknown) => store.recordScheduleOccurrence({
      scheduleId: id, sessionId: id, status, runId: "occurrence-" + ++tick, firedAt: tick, finishedAt: tick, detail
    });
    const first = record("failure", "failed", { preRunHook: { decision: "block", status: "failed" } });
    const healthy = { status: "skipped", decision: "skip", checkSucceeded: true, timedOut: false, aborted: false,
      stdoutTruncated: false, exitCode: 2 };
    record("failure", "skipped", { preRunHook: { ...healthy, checkSource: "pr-status", exitCode: null } });
    record("interrupt", "interrupted");
    record("success", "completed");
    record("stopped", "aborted");
    record("cancel", "cancelled");
    const previous = record("rebound", "failed");
    record("routine", "failed");
    record("quiet", "failed", { transientQuiet: true });
    record("recovered", "interrupted");
    const recovered = record("recovered", "succeeded");
    store.markScheduleRunRead("recovered", recovered.id, NOW);
    const dismissed = record("dismissed", "failed");
    store.markScheduleRunRead("dismissed", dismissed.id, NOW, "explicit");
    const list = (args: Record<string, unknown>) => callNested(localProvider, "list_tasks", { query: "Checks", ...args });
    const page = await list({ view: "needs_attention" });
    expect(page).toMatchObject({ data: { counts: { needsAttention: 3 }, totalMatching: 3, tasks: [
      { id: "interrupt", phase: "error", errored: true }, { id: "failure", phase: "error", errored: true },
      { id: "success", unread: true, following: true }
    ] } });
    const errors = await list({ phase: "errored" });
    expect(errors).toMatchObject({ data: { totalMatching: 2, tasks: [{ id: "interrupt" }, { id: "failure" }] } });
    expect(JSON.stringify(errors)).not.toContain('"unread"');
    const privateTask = await list({ query: "routine" });
    expect(privateTask).toMatchObject({ data: { tasks: [{ id: "routine", attention: false }] } });
    expect(JSON.stringify(privateTask)).not.toContain('"following"');
    const voice = createRealtimeTaskControls({ store, sessionId: "local-caller", generation: 7, callId: "call",
      assertCurrent: () => {}, submit: async () => false, openTask: async () => true, isCanonical: () => false });
    expect(await voice({ name: "list_tasks", view: "needs_attention", query: "Checks", limit: 3 }, "first"))
      .toMatchObject({ state: { tasks: [{ task_id: "interrupt", awaiting: true }, { task_id: "failure", awaiting: true },
        { task_id: "success", awaiting: false }] } });
    record("failure", "skipped", { preRunHook: healthy });
    expect(await list({ phase: "errored" })).toMatchObject({ data: { totalMatching: 1, tasks: [{ id: "interrupt" }] } });
    expect(store.getScheduleRun(first.id).readAt).toBeUndefined();
    expect(store.getScheduleRun(previous.id)).toMatchObject({ sessionId: "rebound", status: "failed" });
    expect(store.countUnreadScheduleRuns("rebound")).toBe(1);
    expect(store.countUnreadScheduleRuns("stopped")).toBe(1);
    expect(store.countUnreadScheduleRuns("routine")).toBe(1);
  });

  it("keeps latest successes and unresolved errors beyond the paired computer's 200 recent unread runs", async () => {
    const { localProvider, remoteStore: store } = setupTwoNodes();
    seedNode(store, "remote", ["old", "latest", "fault", "other"].map(id => ({ id, title: "Notices " + id, messages: [] })));
    const record = (id: string, status: string, n: number) => store.recordScheduleOccurrence({
      scheduleId: id, runId: "occurrence-" + n, sessionId: id, status, firedAt: NOW, finishedAt: NOW
    });
    for (const id of ["old", "latest", "fault", "other"]) {
      store.upsertSchedule({ id, name: "Check", targetId: "remote-target", backendId: "pi", sessionMode: "bound", sessionId: id,
        kind: "manual", enabled: true, timezone: "UTC", now: NOW,
        prompt: { text: "Check", images: [], files: [], mentions: [], disposition: "prompt" },
        overlapPolicy: "skip", misfirePolicy: "skip", executionSnapshot: {} });
    }
    record("fault", "failed", 0);
    record("latest", "success", 1);
    record("old", "success", 2);
    // Same fire time. A newer read receipt supersedes the older success only
    // once the latter drops out of the recent unread window.
    store.markScheduleRunRead("old", record("old", "completed", 3).id, NOW);
    for (let n = 4; n < 203; n++) record("other", "aborted", n);
    const list = () => callNested(localProvider, "list_tasks", { device: "dev-mac", view: "needs_attention", query: "Notices" });
    expect(await list()).toMatchObject({ data: { groups: [{ totalMatching: 3, tasks: [
      { id: "dev-mac::fault", errored: true }, { id: "dev-mac::latest", unread: true }, { id: "dev-mac::old", unread: true }
    ] }] } });
    record("other", "aborted", 203);
    expect(await list()).toMatchObject({ data: { groups: [{ totalMatching: 2, tasks: [
      { id: "dev-mac::fault", errored: true }, { id: "dev-mac::latest", unread: true }
    ] }] } });
    expect(store.countUnreadScheduleRuns("old")).toBe(1);
  });

  it("keeps running snoozed work discoverable and ranks unread voice results before limiting navigation", async () => {
    const { localProvider, localStore: store } = setupTwoNodes();
    seedNode(store, "local", ["notice", "running", "later"].map(id => ({ id, title: "Review " + id, messages: [] })));
    const event = store.appendEvent({ id: "finished", sessionId: "notice", generation: 7, traceId: "done", backendId: "pi",
      targetId: "local-target", emittedAt: NOW, payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "done" }] } });
    store.recordSessionAttention({ sessionId: "notice", kind: "done", sourceCursor: event.globalCursor, traceId: "notice", at: NOW });
    store.createRun({ id: "active", sessionId: "running", state: "running", source: "user", createdAt: NOW });
    store.setSessionSnooze("running", "indefinitely", NOW);
    const voice = createRealtimeTaskControls({ store, sessionId: "local-caller", generation: 7, callId: "call",
      assertCurrent: () => {}, submit: async () => false, openTask: async () => true, isCanonical: () => false });
    for (const view of ["all", "needs_attention"] as const) {
      expect(await voice({ name: "list_tasks", view, query: "review", limit: 1 }, "q"))
        .toMatchObject({ state: { tasks: [{ task_id: "notice", awaiting: false }] } });
      expect(await voice({ name: "open_task", sessionId: "later" }, "q")).toEqual({ status: "not_accepted" });
    }
    expect(await callNested(localProvider, "list_tasks", { view: "working" })).toMatchObject({ data: {
      counts: { snoozed: 1, working: 1, needsAttention: 1 }, tasks: [{ id: "running", section: "snoozed", phase: "running" }] } });
    expect(await voice({ name: "list_tasks", view: "working", query: "", limit: 1 }, "r"))
      .toMatchObject({ state: { tasks: [{ task_id: "running", section: "snoozed", state: "running" }] } });
    expect(await voice({ name: "open_task", sessionId: "notice" }, "q")).toEqual({ status: "not_accepted" });
  });

  it("keeps a quiet canonical chat out of the peer inbox while applying owner mute and per-turn overrides to the exact task", async () => {
    const { localProvider, remoteStore: store, links, profiles } = setupTwoNodes();
    links.push({ sessionId: "remote-s1", partnerId: "a", role: "canonical" });
    profiles.push({ id: "a", displayName: "Ada", lifecycle: "active" });
    store.upsertTarget({ ...store.getTarget("remote-target").descriptor, id: "muted", workspaceRoot: "/work/muted" },
      { projectNotificationsMuted: true });
    const id = "owned";
    store.createSession({ ...store.getSession("remote-s2").descriptor, id, targetId: "muted", projectId: "muted",
      title: "Check report", binding: { opaqueRef: "owned.jsonl", generation: 7 } });
    const list = () => callNested(localProvider, "list_tasks", { device: "dev-mac", view: "inbox" });
    const single = { data: { groups: [{ counts: { inbox: 1 }, tasks: [{ id: "dev-mac::remote-s2" }] }] } };
    expect(await list()).toMatchObject(single);
    store.createRun({ id: "override", sessionId: id, state: "completed", source: "user", createdAt: NOW, endedAt: NOW + 1 });
    persistSessionTaskActivity(store, id, { runId: "override", inboxPolicy: "notify" });
    expect(await list()).toMatchObject({ data: { groups: [{ counts: { inbox: 2 },
      tasks: expect.arrayContaining([expect.objectContaining({ id: "dev-mac::owned" })]) }] } });
    store.createRun({ id: "next", sessionId: id, state: "completed", source: "user", createdAt: NOW + 2, endedAt: NOW + 3 });
    expect(await list()).toMatchObject(single);
  });

  it("does not disclose remote dispatch relationships for a hidden or archived origin", async () => {
    const { localProvider, remoteStore: store } = setupTwoNodes();
    recordSessionHandoff(store, "remote-s1", "remote-s2", "remote-target", "/work/remote");
    const list = (query?: string) => callNested(localProvider, "list_tasks",
      { device: "dev-mac", origin_session_id: "remote-s1", query });
    const visible = { data: { groups: [{ totalMatching: 1, tasks: [{ id: "dev-mac::remote-s2" }] }] } };
    expect(await list()).toMatchObject(visible);
    for (const state of [{ hidden: true }, { hidden: false, archived: true }]) {
      store.updateSession("remote-s1", state);
      for (const query of [undefined, "unrelated"]) {
        const page = await list(query);
        expect(page).toMatchObject({ data: { groups: [{ totalMatching: 0, counts: { inbox: 0 }, tasks: [] }] } });
        expect(JSON.stringify(page)).not.toMatch(/recentInView|remote-s2|Large Transcript/u);
      }
      expect(await callNested(localProvider, "list_tasks", { device: "dev-mac", query: "Large" })).toMatchObject(visible);
    }
    store.updateSession("remote-s1", { archived: false });
    expect(await list()).toMatchObject(visible);
  });

  it("keeps teammate visibility distinct from an explicit teammate inbox filter", async () => {
    const { localStore: store } = setupTwoNodes();
    seedNode(store, "local", [{ id: "delegated", title: "Delegated", messages: [] },
      { id: "external", title: "External", messages: [] }]);
    store.createRun({ id: "work", sessionId: "delegated", state: "completed", source: "user", createdAt: NOW, endedAt: NOW + 1 });
    persistSessionTaskActivity(store, "delegated", { runId: "work", completionNotification: "teammate" });
    const partner = new SessionHelperToolBridgeProvider({ store, host: () => undefined, now: () => NOW,
      taskHistory: { partnerLink: id => id === "external" ? undefined :
        { partnerId: "a", role: id === "local-caller" ? "canonical" : "routine" } } });
    const list = (args: Record<string, unknown>) => callNested(partner, "list_tasks", { view: "inbox", ...args });
    expect(await list({})).toMatchObject({ data: { counts: { inbox: 0 }, tasks: [] } });
    expect(await list({ scope: "all" })).toMatchObject({ data: { totalMatching: 0, tasks: [] } });
    for (const filter of [{ scope: "mine" }, { teammate_id: "a" }]) {
      expect(await list(filter)).toMatchObject({ data: { totalMatching: 1, tasks: [{ id: "delegated" }] } });
    }
  });

  it("qualifies task results and no-match suggestions and keeps mine tied to the original controller", async () => {
    const { localProvider, localStore, remoteStore, remoteProvider } = setupTwoNodes();
    recordSessionHandoff(remoteStore, "dev-local::local-caller", "remote-s1", "remote-target", "/work/remote");
    recordSessionHandoff(remoteStore, "local-caller", "remote-s2", "remote-target", "/work/remote");
    const list = (args: Record<string, unknown>) => callNested(localProvider, "list_tasks", args);
    expect(await list({ device: "all", scope: "mine" })).toMatchObject({ ok: true, data: {
      partial: true, groups: expect.arrayContaining([
        expect.objectContaining({ deviceId: "local", tasks: [] }),
        expect.objectContaining({ deviceId: "dev-mac", tasks: [expect.objectContaining({
          id: "dev-mac::remote-s1", sessionUrl: "joko://task/remote-s1?server=remote-server"
        })] }),
        expect.objectContaining({ deviceId: "dev-offline", errorCode: "REMOTE_DEVICE_OFFLINE" })
      ])
    } });
    expect(await list({ device: "dev-mac", query: "nonexistent", limit: 1 })).toMatchObject({ data: { groups: [{
      totalMatching: 0, tasks: [], queryMatched: false, recentInView: [{ id: "dev-mac::remote-s2" }]
    }] } });
    expect(await list({ device: "dev-mac", query: "stale cache" })).toMatchObject({ data: { groups: [{
      tasks: [{ id: "dev-mac::remote-s1", preview: "Found stale cache on Mac Studio." }]
    }] } });
    expect(await remoteProvider.executeRemoteHistoryQuery("list_tasks", { device: "all" })).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(await remoteProvider.executeRemoteHistoryQuery("list_tasks", { scope: "mine" })).toMatchObject({ errorCode: "INVALID_ARGS" });

    const partner = new SessionHelperToolBridgeProvider({ store: localStore, host: () => undefined,
      taskHistory: { partnerLink: id => id === "local-caller" ? { partnerId: "alice", role: "canonical" } : undefined } });
    seedNode(localStore, "local", [{ id: "unrelated", title: "private", messages: [] }]);
    expect(await callNested(partner, "list_tasks", { scope: "all" })).toMatchObject({ data: { tasks: [{ id: "local-caller", ownerBotId: "alice" }] } });
    for (const args of [{ teammate_id: "bob" }, { device: "all" }]) {
      expect(await callNested(partner, "list_tasks", args)).toMatchObject({ errorCode: "HISTORY_SCOPE_DENIED" });
    }
  });

  it("paginates tasks within the byte budget even after qualifying a page of long Unicode titles", async () => {
    const { localProvider, remoteStore } = setupTwoNodes();
    seedNode(remoteStore, "remote", Array.from({ length: 70 }, (_, i) => ({ id: "long-" + i, title: "查".repeat(240), messages: [] })));
    let cursor: string | null = null;
    const ids: string[] = [];
    do {
      const result = await callNested(localProvider, "list_tasks", { device: "dev-mac", limit: 100, query: "查", ...(cursor ? { cursor } : {}) });
      const page = (result["data"] as { groups: Array<{ tasks: { id: string }[]; nextCursor: string | null }> }).groups[0]!;
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(16384);
      expect(page.tasks.length).toBeGreaterThan(0);
      ids.push(...page.tasks.map(item => item.id));
      expect(ids.length).toBeLessThanOrEqual(70);
      cursor = page.nextCursor;
    } while (cursor);
    expect(new Set(ids)).toEqual(new Set(Array.from({ length: 70 }, (_, i) => "dev-mac::long-" + i)));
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
