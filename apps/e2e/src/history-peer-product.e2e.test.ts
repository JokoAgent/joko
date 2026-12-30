import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { create } from "@bufbuild/protobuf";
import { PiBackendAdapter } from "@joko/adapter-pi";
import { Code, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { DesktopHostedAgentService, DeviceKind, HostedAgentPeerMethod, OperationMutationSchema, OperationState, PartnerDraftSchema,
  PermissionDecisionKind, PermissionMode, RunState, SessionState, TaskModelGroupSchema, TaskModelGroupStrategy, WorkspaceKind, parseTaskShareInvitation } from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import { NodeDevicePeerAgentExecutor, runNodeDevicePeerAgentRoute, type DevicePeerNativeAgentPort } from "@joko/device-peer";
import { startServiceDevicePeerAgent } from "@joko/orchestrator";
import { makeWindowsDirectoryPrivate, serveProjectGit, writePrivateFixture } from "@joko/testkit";
import { expect, it, vi } from "vitest";

import type { PairedClient } from "./connect-clients.js";
import { waitFor } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, resolvePermissionMutation, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture, type RealPiProviderReply } from "./real-pi-fixture.js";

interface HistoryResult {
  readonly ok: boolean;
  readonly errorCode?: string;
  readonly data?: {
    readonly queued_message_id?: string;
    readonly partial?: boolean;
    readonly groups?: readonly { readonly deviceId: string; readonly nextCursor?: string }[];
    readonly messages?: readonly { readonly id: string; readonly sessionId: string }[];
    readonly nextCursor?: string;
  };
}

const sameTitle = "Deployment checklist";
const originalRemoteText = "Deployment checklist for the remote workspace only";
const revokedText = "Violet history belongs to the remote workspace only";

it("continues history from two authorized computers through real Pi and drops an in-flight reply on revocation", { timeout: 120_000 }, async () => {
  const replies: HistoryResult[] = [];
  let calls: readonly ((replies: readonly HistoryResult[]) => RealPiProviderReply)[] = [];
  const local = await RealPiSystemFixture.start({
    workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content) as HistoryResult);
      return calls[replies.length]?.(replies) ?? { kind: "text", text: "Finished the history checks." };
    }
  });
  let remote: RealPiSystemFixture | undefined;
  const routes = new AbortController();
  const pendingRoutes: Promise<void>[] = [];
  let bufferedReply: string | undefined;
  let releaseReply!: () => void;
  const replyReleased = new Promise<void>(resolve => { releaseReply = resolve; });
  let delegate: DevicePeerNativeAgentPort | undefined;
  try {
    remote = await RealPiSystemFixture.start({ workspaceTrusted: true });
    const here = authorizeDesktop(local, "Main workstation");
    const there = authorizeDesktop(remote, "Remote workspace owner");
    const peer = await local.pair("Remote workstation", DeviceKind.SERVICE);
    const offline = await local.pair("Offline workstation", DeviceKind.SERVICE);
    await authorizePeer(here, peer);
    await authorizePeer(here, offline);

    const localId = await createTask(here, sameTitle);
    const remoteId = await createTask(there, sameTitle);
    const privateId = await createTask(there, "Second remote task");
    seedHistory(remote, remoteId, [originalRemoteText]);
    seedHistory(remote, privateId, Array.from({ length: 12 }, (_, index) => `${revokedText} ${index} ${"word ".repeat(1_600)}`));

    let holdPeerReply = false;
    delegate = await openHistoryDelegate(remote, there, async bytes => {
      if (!holdPeerReply) return;
      bufferedReply = new TextDecoder().decode(bytes);
      await replyReleased;
    });
    pendingRoutes.push(startRoute(local, here, DeviceKind.DESKTOP, routes.signal));
    pendingRoutes.push(startRoute(local, peer, DeviceKind.SERVICE, routes.signal, delegate));
    const settledRoutes = Promise.all(pendingRoutes);
    void settledRoutes.catch(() => undefined);
    await waitFor(async () => (
      local.application.devicePeers?.captureLocalDesktopController()?.connection.id === here.connectionId
      && (await here.clients.devicePeer.listDevicePeers({})).peers.some(item => item.route?.targetDeviceId === peer.deviceId)
    ), ready => ready, "one managed controller and the live remote Device route");

    const qualified = (id: string) => `${peer.deviceId}::${id}`;
    const listPage = (result: HistoryResult | undefined) => result?.data?.groups?.find(group => group.deviceId === peer.deviceId)?.nextCursor;
    calls = [
      () => tool("list_history_devices", {}),
      () => tool("list_sessions", { device: "all", limit: 1 }),
      results => tool("list_sessions", { device: peer.deviceId, limit: 1, cursor: listPage(results[1]) }),
      () => tool("search_chat_history", { device: "all", query: "deployment checklist" }),
      () => tool("get_chat_history", { session_ids: [qualified(remoteId)] }),
      () => tool("get_chat_history", { session_ids: [qualified(privateId)], order: "asc", limit: 50 }),
      results => tool("get_chat_history", { session_ids: [qualified(privateId)], order: "asc", limit: 50, cursor: results[5]?.data?.nextCursor }),
      () => tool("list_tasks", { device: "all", query: sameTitle }),
      () => tool("get_task_digest", { session_id: qualified(remoteId) }),
      () => {
        holdPeerReply = true;
        return tool("get_chat_history", { session_ids: [qualified(privateId)], limit: 1 });
      },
      () => tool("get_chat_history", { session_ids: [qualified(privateId)], limit: 1 })
    ];
    const task = await here.clients.session.getSession({ sessionId: localId });
    const generation = task.session?.nativeBinding?.runtimeGeneration;
    if (generation === undefined) throw new Error("The real Pi task lacked a binding.");
    expect((await submit(here.clients.operation, here.connectionId, sendInputMutation(localId, generation, "Check history from my computers."))).state).toBe(OperationState.SUCCEEDED);

    const completed = await waitFor(async () => bufferedReply, bytes => bytes !== undefined, "the buffered remote history reply", 50_000);
    expect(completed).toContain(revokedText);
    await setPeerAccess(here, create(OperationMutationSchema, { payload: { case: "setDeviceControlTargetEnabled", value: { enabled: false, targetDeviceId: peer.deviceId } } }));
    releaseReply();
    await waitFor(async () => replies.length, count => count === calls.length, "all real Pi history tool receipts", 30_000);

    expect(replies[0]).toMatchObject({ ok: true, data: { devices: expect.arrayContaining([
      { deviceId: "local", deviceName: "Main workstation", local: true, available: true },
      { deviceId: peer.deviceId, deviceName: "Remote workstation", local: false, available: true },
      { deviceId: offline.deviceId, deviceName: "Offline workstation", local: false, available: false, unavailableReason: "REMOTE_DEVICE_OFFLINE" }
    ]) } });
    expect(replies[1]).toMatchObject({ ok: true, data: { partial: true, groups: expect.arrayContaining([
      expect.objectContaining({ deviceId: "local", deviceName: "Main workstation", ok: true, hasMore: false,
        sessions: [expect.objectContaining({ id: localId, title: sameTitle })] }),
      expect.objectContaining({ deviceId: peer.deviceId, hasMore: true, nextCursor: expect.any(String), sessions: [expect.objectContaining({ id: qualified(privateId) })] }),
      expect.objectContaining({ deviceId: offline.deviceId, ok: false, errorCode: "REMOTE_DEVICE_OFFLINE" })
    ]) } });
    expect(replies[2]).toMatchObject({ ok: true, data: { partial: false, groups: [
      { deviceId: peer.deviceId, hasMore: false, sessions: [expect.objectContaining({ id: qualified(remoteId), title: sameTitle })] }
    ] } });
    expect(replies[3]).toMatchObject({ ok: true, data: { partial: true, groups: expect.arrayContaining([
      expect.objectContaining({ deviceId: peer.deviceId, hits: [expect.objectContaining({ sessionId: qualified(remoteId) })] })
    ]) } });
    expect(replies[4]).toMatchObject({ ok: true, data: { messages: [expect.objectContaining({ sessionId: qualified(remoteId) })] } });
    expect(JSON.stringify(replies[4])).toContain(originalRemoteText);
    expect(replies[5]).toMatchObject({ ok: true, data: { hasMore: true, nextCursor: expect.any(String) } });
    expect(replies[6]).toMatchObject({ ok: true, data: { hasMore: false } });
    const pageMessages = [...(replies[5]?.data?.messages ?? []), ...(replies[6]?.data?.messages ?? [])];
    expect(pageMessages).toHaveLength(12);
    expect(new Set(pageMessages.map(message => message.id)).size).toBe(12);
    expect(pageMessages.every(message => message.sessionId === qualified(privateId))).toBe(true);
    expect(replies[7]).toMatchObject({ ok: true, data: { partial: true, groups: expect.arrayContaining([
      expect.objectContaining({ deviceId: "local", tasks: [expect.objectContaining({ id: localId, isCurrent: true,
        sessionUrl: "joko://task/" + encodeURIComponent(localId) + "?server=" + encodeURIComponent(local.application.serverId) })] }),
      expect.objectContaining({ deviceId: peer.deviceId, totalMatching: 1, tasks: [expect.objectContaining({
        id: qualified(remoteId), title: sameTitle,
        sessionUrl: "joko://task/" + encodeURIComponent(remoteId) + "?server=" + encodeURIComponent(remote.application.serverId)
      })] }),
      expect.objectContaining({ deviceId: offline.deviceId, errorCode: "REMOTE_DEVICE_OFFLINE" })
    ]) } });
    expect(replies[8]).toMatchObject({ ok: true, data: { session_id: qualified(remoteId), title: sameTitle,
      sessionUrl: "joko://task/" + encodeURIComponent(remoteId) + "?server=" + encodeURIComponent(remote.application.serverId) } });
    expect(Buffer.byteLength(JSON.stringify(replies[8]!.data))).toBeLessThanOrEqual(2048);
    expect(replies[9]).toMatchObject({ ok: false, errorCode: "REMOTE_ACCESS_REVOKED" });
    expect(replies[10]).toMatchObject({ ok: false, errorCode: "REMOTE_DISABLED" });
    expect(JSON.stringify(replies.slice(7))).not.toContain(revokedText);
  } finally {
    releaseReply();
    routes.abort();
    try { await Promise.all(pendingRoutes); }
    finally {
      try { await delegate?.retire(); }
      finally { await Promise.all([local.close(), remote?.close()]); }
    }
  }
});

it("controls tasks on the original authorized service in order and never resends a lost completion", { timeout: 120_000 }, async () => {
  const replies: HistoryResult[] = [];
  let calls: RealPiProviderReply[] = [];
  const local = await RealPiSystemFixture.start({
    workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content) as HistoryResult);
      return calls[replies.length] ?? { kind: "text", text: "Finished the task controls." };
    }
  });
  let remote: RealPiSystemFixture | undefined, agent: Awaited<ReturnType<typeof startServiceDevicePeerAgent>> | undefined;
  const routes = new AbortController();
  let route: Promise<void> | undefined;
  try {
    remote = await RealPiSystemFixture.start({ workspaceTrusted: true, providerSupportsThinking: true });
    const here = authorizeDesktop(local, "Original controlling device"), there = authorizeDesktop(remote, "Task owner");
    const peer = await local.pair("Execution computer", DeviceKind.SERVICE);
    await authorizePeer(here, peer);
    const directory = join(await realpath(remote.rootDirectory), "task-peer");
    await mkdir(directory, { mode: 0o700 });
    if (process.platform === "win32") await makeWindowsDirectoryPrivate(directory);
    const credentialPath = join(directory, "credential");
    await writePrivateFixture(credentialPath, peer.authKey);
    agent = await startServiceDevicePeerAgent(remote.application, { controllerOrigin: local.baseUrl, controllerServerId: local.application.serverId,
      connectionId: peer.connectionId, deviceId: peer.deviceId, stateDirectory: directory, credentialPath });
    route = startRoute(local, here, DeviceKind.DESKTOP, routes.signal);
    void route.catch(() => undefined);
    const peers = local.application.devicePeers!;
    const original = local.application.store.getConnection(here.connectionId);
    await waitFor(async () => peers.listForCapabilities(original, ["task_control"]).some(row => row.targetDeviceId === peer.deviceId)
      && peers.captureLocalDesktopController()?.connection.id === here.connectionId, Boolean, "a live authorized task control route", 30_000);
    const caller = await createTask(here, "Current task"), untouched = await createTask(here, sameTitle);
    const first = await createTask(there, sameTitle), pinned = await createTask(there, "Keep open");
    const later = await createTask(there, "Must stay open"), unknown = await createTask(there, "Private late result");
    const store = remote.application.store;
    const q = (id: string) => peer.deviceId + "::" + id;
    const dispatch = peers.dispatch.bind(peers);
    const issued: string[] = [];
    vi.spyOn(peers, "dispatch").mockImplementation(async (authority, input) => {
      const reply = await dispatch(authority, input);
      if (input.capability === "task_control") {
        issued.push(input.requestId!);
        if (store.getSession(unknown).descriptor.archived) {
          await setPeerAccess(here, create(OperationMutationSchema, {
            payload: { case: "setDeviceControlTargetEnabled", value: { enabled: false, targetDeviceId: peer.deviceId } }
          }));
        }
      }
      return reply;
    });
    const deadline = new Date(Date.now() + 86_400_000).toISOString();
    const runtime = async () => (await there.clients.session.getSessionRuntimeControl({ sessionId: later })).control!;
    const prior = await runtime();
    const selected = prior.effective?.effort === "high" ? "medium" : "high";
    const generation = Number(prior.generation);
    calls = [
      tool("archive_sessions", { session_ids: [untouched, q(first)] }),
      tool("archive_sessions", { session_ids: [q(first)], only_if_safe: true }),
      tool("archive_sessions", { session_ids: [q(first), q("missing"), q(later)] }),
      tool("unarchive_sessions", { session_ids: [q(first)] }),
      tool("pin_sessions", { session_ids: [q(pinned), q(first)] }),
      tool("unpin_sessions", { session_ids: [q(first), q("missing"), q(pinned)] }),
      tool("snooze_sessions", { session_ids: [q(pinned)], until: "indefinite" }),
      tool("snooze_sessions", { session_ids: [q(later)], until: deadline }),
      tool("snooze_sessions", { session_ids: [q(later)], until: "cancel" }),
      tool("complete_sessions", { session_ids: [q(pinned), q(first), q(pinned)] }),
      tool("get_session_runtime", { session_id: q(later) }),
      tool("set_session_runtime", { session_id: q(later), expected_generation: generation, effort: selected }),
      tool("set_session_runtime", { session_id: q(later), expected_generation: generation, effort: "low" }),
      tool("set_session_runtime", { session_id: q(later), expected_generation: generation, permission_mode: "ask" }),
      tool("set_session_runtime", { session_id: q(later), expected_generation: generation + 1,
        provider_device_id: "local", model: "missing-on-original-computer" }),
      tool("get_session_runtime", { session_id: q(later) }),
      tool("complete_sessions", { session_ids: [q(unknown), q(later)] }),
      tool("archive_sessions", { session_ids: [q(later)] }),
      tool("get_session_runtime", { session_id: q(later) })
    ];
    const task = await here.clients.session.getSession({ sessionId: caller });
    expect((await submit(here.clients.operation, here.connectionId,
      sendInputMutation(caller, task.session!.nativeBinding!.runtimeGeneration, "Update my other computer's tasks."))).state).toBe(OperationState.SUCCEEDED);
    await waitFor(async () => replies.length, count => count === calls.length, "ordered remote task receipts", 50_000);
    expect(replies[0]).toMatchObject({ ok: false, errorCode: "INVALID_ARGS" });
    expect(replies[1]).toMatchObject({ ok: false, errorCode: "INVALID_ARGS" });
    expect(replies[2]).toMatchObject({ ok: false, errorCode: "NOT_FOUND", data: { partial: true,
      changed: [{ session_id: q(first), title: sameTitle, status: "archived" }], failed_session_id: q("missing"), remaining_session_ids: [q(later)] } });
    expect(replies[3]).toMatchObject({ ok: true, data: { count: 1, changed: [{ session_id: q(first), status: "active" }] } });
    expect(replies[4]).toEqual({ ok: true, data: { count: 2, changed: [
      { session_id: q(pinned), pinned: true }, { session_id: q(first), pinned: true }
    ] } });
    expect(replies[5]).toMatchObject({ errorCode: "NOT_FOUND", data: { partial: true,
      changed: [{ session_id: q(first), pinned: false }], failed_session_id: q("missing"), remaining_session_ids: [q(pinned)] } });
    expect(replies[6]).toMatchObject({ ok: true, data: { snoozed_until: "indefinite", changed: [{ session_id: q(pinned), snoozed_until: "indefinite" }] } });
    expect(replies[7]).toMatchObject({ ok: true, data: { snoozed_until: deadline, changed: [{ session_id: q(later), snoozed_until: deadline }] } });
    expect(replies[8]).toMatchObject({ ok: true, data: { snoozed_until: null, changed: [{ session_id: q(later), snoozed_until: null }] } });
    expect(replies[9]).toMatchObject({ ok: true, data: { count: 2, changed: [
      { session_id: q(pinned), mode: "handled", inbox_handled_at: new Date(store.findInboxHandling(pinned)!.handledAt).toISOString() },
      { session_id: q(first), mode: "archived" }
    ] } });
    const model = { harness: "pi", model: REAL_PI_MODEL_ID, provider_id: REAL_PI_PROVIDER_ID };
    expect(replies[10]).toMatchObject({ ok: true, data: { session_id: q(later), generation, effective: model, active: false } });
    expect(replies[11]).toMatchObject({ ok: true, data: { session_id: q(later), status: "applied", effective_boundary: "immediate",
      generation: generation + 1, effective: { ...model, effort: selected } } });
    expect(replies[12]).toMatchObject({ ok: false, errorCode: "CONFLICT" });
    expect(replies[13]).toMatchObject({ ok: false, errorCode: "CONFLICT" });
    expect(replies[14]).toMatchObject({ ok: false, errorCode: "ROUTE_UNAVAILABLE" });
    expect(replies[15]).toMatchObject({ ok: true, data: { session_id: q(later), generation: generation + 1,
      effective: { ...model, effort: selected }, pending: null } });
    expect(await runtime()).toMatchObject({ generation: prior.generation + 1n, effective: { effort: selected } });
    expect(store.getSession(later).descriptor.permissionMode).toBe("bypassPermissions");
    expect(store.listRuns({ sessionId: later })).toEqual([]);
    expect(replies[16]).toMatchObject({ ok: false, errorCode: "REMOTE_RESULT_UNKNOWN", data: {
      partial: true, changed: [], failed_session_id: q(unknown), remaining_session_ids: [q(later)]
    } });
    expect(replies[17]).toMatchObject({ ok: false, errorCode: "REMOTE_DISABLED", data: { partial: false, changed: [] } });
    expect(replies[18]).toMatchObject({ ok: false, errorCode: "REMOTE_DISABLED" });
    expect(JSON.stringify(replies)).not.toContain("Private late result");
    expect(issued).toHaveLength(19);
    expect(new Set(issued).size).toBe(19);
    expect(local.application.store.getSession(untouched).descriptor.archived).toBe(false);
    for (const id of [first, unknown]) expect(store.getSession(id).descriptor.archived).toBe(true);
    for (const id of [pinned, later]) {
      expect(store.getSession(id).descriptor.archived).toBe(false);
      expect(store.getSession(id).descriptor.snooze).toBeUndefined();
    }
    expect(store.getSession(pinned).descriptor.pinned).toBe(true);
    expect(store.listRuns({ sessionId: first })).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    routes.abort();
    try { await Promise.all([route, agent?.close()]); }
    finally { await Promise.all([local.close(), remote?.close()]); }
  }
});

it("forks the exact visible Pi prompt from another owner task and looks up the original receipt without another turn", { timeout: 120_000 }, async () => {
  const replies: { ok: boolean; errorCode?: string; data?: {
    messages?: { id: string; role: string }[]; session_id?: string; request_id?: string; fork_outcome?: string;
  } }[] = [];
  const requestId = randomUUID();
  let source: string | undefined;
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      if (!source) return { kind: "text", text: "Source answer." };
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content));
      if (!replies.length) return tool("get_chat_history", { session_ids: [source], roles: ["user"], order: "desc" });
      const args = { session_id: source, message_client_id: replies[0]?.data?.messages?.[0]?.id, request_id: requestId };
      if (replies.length === 1) return tool("fork_session", args);
      if (replies.length === 2) return tool("fork_session", { ...args, check_result: true });
      if (replies.length === 3) return tool("fork_session", { ...args, message_client_id: replies[0]?.data?.messages?.at(-1)?.id });
      return { kind: "text", text: "Finished the branch." };
    } });
  try {
    const owner = authorizeDesktop(fixture, "Branch owner");
    const store = fixture.application.store;
    const run = async (id: string, text: string) => {
      const generation = BigInt(store.getSession(id).descriptor.binding.generation);
      const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId, sendInputMutation(id, generation, text)));
      await waitFor(() => owner.clients.run.getRun({ runId }), reply => reply.run?.state === RunState.SUCCEEDED, text, 30_000);
    };
    const original = await createTask(owner, "Branch source");
    await run(original, "Keep this turn.");
    const prior = store.findCompletedSessionAssistantOrigin(original)!;
    await run(original, "Branch before this prompt.");
    const anchor = store.findVisibleSessionMessageOrigin({ sessionId: original, role: "user", includeRetainedContext: false })!;
    const selected = store.findEvent(anchor.eventId)!.payload;
    if (selected.type !== "message_complete" || !selected.nativeHistory?.identity?.entryId) throw new Error("Missing Pi message identity.");
    const leaf = (await owner.clients.session.getNativeSessionTree({ sessionId: original })).tree!.activeEntryId;
    source = original;
    const caller = await createTask(owner, "Branch caller");
    await run(caller, "Fork the source before its second prompt and check the receipt.");
    expect(replies[0]?.data?.messages?.[0]).toMatchObject({ role: "user", id: anchor.eventId });
    expect(replies[1]).toMatchObject({ ok: true, data: { session_id: expect.any(String), request_id: requestId, fork_outcome: "native" } });
    expect(replies[2]).toEqual(replies[1]);
    expect(replies[3]).toMatchObject({ ok: false, errorCode: "REQUEST_CONFLICT" });
    const child = replies[1]!.data!.session_id!;
    expect(store.getSession(child).descriptor.derivationOrigin).toEqual({ kind: "fork", sourceSessionId: original,
      sourceMessageId: anchor.messageId, sourceEventId: anchor.eventId });
    const tree = (await owner.clients.session.getNativeSessionTree({ sessionId: child })).tree!.flatNodes.map(node => node.entryId);
    expect(tree).toContain(prior.nativeEntryId);
    expect(tree).not.toContain(selected.nativeHistory.identity.entryId);
    expect(tree).not.toContain(leaf);
    expect((await owner.clients.session.getNativeSessionTree({ sessionId: original })).tree!.activeEntryId).toBe(leaf);
    expect(store.listRuns({ sessionId: child })).toEqual([]);
    expect((await owner.clients.session.listSessions({ targetId: "workspace-real-pi" })).sessions.map(row => row.sessionId).sort())
      .toEqual([original, caller, child].sort());
  } finally { await fixture.close(); }
});

async function withPairedHistory(local: RealPiSystemFixture, remote: RealPiSystemFixture,
  run: (here: PairedClient, there: PairedClient, peer: PairedClient) => Promise<void>) {
  const routes = new AbortController();
  let agent: Awaited<ReturnType<typeof startServiceDevicePeerAgent>> | undefined, route: Promise<void> | undefined;
  try {
    const here = authorizeDesktop(local, "History controller"), there = authorizeDesktop(remote, "History owner");
    const peer = await local.pair("Task computer", DeviceKind.SERVICE);
    await authorizePeer(here, peer);
    const directory = join(await realpath(remote.rootDirectory), "history-control");
    await mkdir(directory, { mode: 0o700 });
    if (process.platform === "win32") await makeWindowsDirectoryPrivate(directory);
    const credentialPath = join(directory, "credential");
    await writePrivateFixture(credentialPath, peer.authKey);
    agent = await startServiceDevicePeerAgent(remote.application, { controllerOrigin: local.baseUrl, controllerServerId: local.application.serverId,
      connectionId: peer.connectionId, deviceId: peer.deviceId, stateDirectory: directory, credentialPath });
    route = startRoute(local, here, DeviceKind.DESKTOP, routes.signal);
    void route.catch(() => undefined);
    const peers = local.application.devicePeers!;
    const original = local.application.store.getConnection(here.connectionId);
    await waitFor(async () => peers.listForCapabilities(original, ["task_control", "history_read"]).some(row => row.targetDeviceId === peer.deviceId)
      && peers.captureLocalDesktopController()?.connection.id === here.connectionId, Boolean, "the owner history and control grants", 30_000);
    try { await run(here, there, peer); }
    finally { await local.application.hostedAgentSources?.releaseTransportSessions(); }
  } finally {
    vi.restoreAllMocks();
    routes.abort();
    await Promise.all([route, agent?.close()]);
  }
}

async function runHistoryPrompt(owner: PairedClient, sessionId: string, text: string) {
  const task = await owner.clients.session.getSession({ sessionId });
  const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
    sendInputMutation(sessionId, task.session!.nativeBinding!.runtimeGeneration, text)));
  await waitFor(() => owner.clients.run.getRun({ runId }), reply => reply.run?.state === RunState.SUCCEEDED, text, 45_000);
}

it("recovers a lost paired native fork and hands off a visible prefix only on the task computer", { timeout: 150_000 }, async () => {
  const replies: { ok: boolean; data?: { messages?: { id: string }[]; session_id?: string; request_id?: string } }[] = [];
  const nativeId = randomUUID(), handoffId = randomUUID();
  let source = "";
  const local = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content));
      if (!replies.length) return tool("get_chat_history", { session_ids: [source], roles: ["user"], order: "desc" });
      const args = { session_id: source, message_client_id: replies[0]?.data?.messages?.[0]?.id, request_id: nativeId };
      if (replies.length === 1) return tool("fork_session", args);
      if (replies.length === 2) return tool("fork_session", { ...args, check_result: true });
      if (replies.length === 3) return tool("fork_session", { ...args, message_client_id: replies[0]?.data?.messages?.[1]?.id });
      if (replies.length === 4) return tool("fork_session", { ...args, request_id: handoffId, target: {
        agentKind: "pi", providerId: REAL_PI_PROVIDER_ID, model: REAL_PI_MODEL_ID, agentDeviceId: null
      } });
      return { kind: "text", text: "Finished the two remote branches." };
    } });
  let remote: RealPiSystemFixture | undefined;
  try {
    const target = remote = await RealPiSystemFixture.start({ workspaceTrusted: true });
    await withPairedHistory(local, target, async (here, there, peer) => {
      const store = target.application.store;
      const id = await createTask(there, "Paired original");
      await runHistoryPrompt(there, id, "Keep this remote prompt.");
      const prior = store.findCompletedSessionAssistantOrigin(id)!;
      await runHistoryPrompt(there, id, "Omit this remote prompt.");
      const anchor = store.findVisibleSessionMessageOrigin({ sessionId: id, role: "user", includeRetainedContext: false })!;
      const leaf = (await there.clients.session.getNativeSessionTree({ sessionId: id })).tree!.activeEntryId;
      source = peer.deviceId + "::" + id;
      const peers = local.application.devicePeers!, dispatch = peers.dispatch.bind(peers);
      let issued = 0;
      vi.spyOn(peers, "dispatch").mockImplementation(async (authority, input) => {
        const reply = await dispatch(authority, input);
        if (input.capability === "task_control" && ++issued === 1) throw new Error("Lost paired fork receipt.");
        return reply;
      });
      const caller = await createTask(here, "Request a paired branch");
      await runHistoryPrompt(here, caller, "Branch before the last prompt on the other computer.");
      expect(replies[0]?.data?.messages?.[0]?.id).toBe(anchor.eventId);
      expect(replies[1]).toMatchObject({ ok: false, errorCode: "REMOTE_RESULT_UNKNOWN", data: { request_id: nativeId } });
      expect(replies[2]).toMatchObject({ ok: true, data: { fork_outcome: "native", request_id: nativeId } });
      expect(replies[3]).toMatchObject({ ok: false, errorCode: "REQUEST_CONFLICT" });
      expect(replies[4]).toMatchObject({ ok: true, data: { fork_outcome: "history-handoff", request_id: handoffId } });
      expect(issued).toBe(4);
      const children = [replies[2], replies[4]].map(reply => {
        const qualified = reply!.data!.session_id!;
        expect(qualified.startsWith(peer.deviceId + "::")).toBe(true);
        const child = qualified.slice(peer.deviceId.length + 2);
        expect(local.application.store.findSession(child)).toBeUndefined();
        expect(store.getSession(child).descriptor.derivationOrigin).toMatchObject({
          kind: "fork", sourceSessionId: id, sourceMessageId: anchor.messageId, sourceEventId: anchor.eventId
        });
        expect(store.listRuns({ sessionId: child })).toEqual([]);
        return child;
      });
      expect(new Set(children).size).toBe(2);
      const tree = (await there.clients.session.getNativeSessionTree({ sessionId: children[0]! })).tree!.flatNodes.map(node => node.entryId);
      expect(tree).toContain(prior.nativeEntryId);
      expect(tree).not.toContain(leaf);
      const prefix = JSON.stringify(store.listEvents({ sessionId: children[1]!, messageCompleteOnly: true }).map(event => event.payload));
      expect(prefix).toContain("Keep this remote prompt.");
      expect(prefix).not.toContain("Omit this remote prompt.");
      expect(store.listSessions({ includeArchived: true }).map(row => row.descriptor.id).sort()).toEqual([id, ...children].sort());
      expect((await there.clients.session.getNativeSessionTree({ sessionId: id })).tree!.activeEntryId).toBe(leaf);
    });
  } finally { await Promise.all([local.close(), remote?.close()]); }
});

it.each(["local", "paired"])("requires the original device every time before a real Pi rewind restores its checkpoint even in bypass mode (%s)", { timeout: 150_000 }, async route => {
  let writeChanges: (() => Promise<void>) | undefined;
  let args: { session_id: string; message_client_id: string } | undefined;
  const replies: { ok: boolean; errorCode?: string; data?: { session_id: string; files_restored: number } }[] = [];
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
    providerResponder: async ({ request }) => {
      if (!args) {
        await writeChanges?.();
        return { kind: "text", text: "Checkpoint captured." };
      }
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content));
      if (replies.length < 2) return tool("rewind_session", args);
      return { kind: "text", text: "Rewind finished." };
    } });
  const verify = async (source: RealPiSystemFixture, owner: PairedClient, writer: PairedClient, device: string) => {
    const other = authorizeDesktop(fixture, "Another device");
    const { store, sessionHost } = source.application;
    const controller = fixture.application.store;
    const sessionId = await createTask(writer, "Checkpoint source");
    const file = join(source.workspaceDirectory, "tracked-note.txt");
    await writeFile(file, "original");
    const send = async (on: PairedClient, id: string, text: string) => {
      const session = await on.clients.session.getSession({ sessionId: id });
      return queueRunIdFrom(await submit(on.clients.operation, on.connectionId,
        sendInputMutation(id, session.session!.nativeBinding!.runtimeGeneration, text)));
    };
    const capture = async (text: string) => {
      const runId = await send(writer, sessionId, text);
      await waitFor(() => writer.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED, text, 30_000);
      await sessionHost.currentQueueDrain(sessionId);
      await waitFor(() => writer.clients.workspace.listWorkspaceChangeSets({ workspaceId: "workspace-real-pi", sessionId }),
        result => result.changeSets.some(row => row.runId === runId && row.completeBaseline), "the original checkpoint");
    };
    await capture("Retain this turn.");
    const kept = store.findCompletedSessionAssistantOrigin(sessionId)!;
    writeChanges = () => writeFile(file, "changed");
    await capture("Change the note.");
    writeChanges = undefined;
    const selected = store.findVisibleSessionMessageOrigin({ sessionId, role: "user", includeRetainedContext: false })!;
    const target = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, {
      payload: { case: "createTarget", value: { backendId: "pi", displayName: "Rewind controller",
        workspace: { kind: WorkspaceKind.MANAGED_DIALOGUE, createIfMissing: true } } } }));
    if (target.result?.payload.case !== "target") throw new Error("Missing controller workspace.");
    const { workspaceId, targetId } = target.result.payload.value;
    expect((await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, {
      payload: { case: "setWorkspaceTrust", value: { workspaceId, trusted: true } } }))).state).toBe(OperationState.SUCCEEDED);
    const caller = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      backendId: "pi", targetId, displayName: "Rewind caller", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID,
      permissionMode: PermissionMode.BYPASS_PERMISSIONS })));
    const qualified = device + sessionId;
    args = { session_id: qualified, message_client_id: selected.eventId };
    const runId = await send(owner, caller, "Request this rewind twice. I will reject the first and confirm the second.");
    const answered = new Set<string>();
    for (const decision of [PermissionDecisionKind.DENY_ONCE, PermissionDecisionKind.ALLOW_ONCE]) {
      const open = await waitFor(async () => controller.listInteractions({ sessionId: caller, runId, status: "open" })[0],
        request => !!request && !answered.has(request.id), "the original high-risk permission", 35_000);
      expect(open!.payload).toMatchObject({ kind: "permission", toolName: "rewind_session", risk: "high",
        summary: expect.stringContaining(selected.eventId), choices: ["allow_once", "deny_once"] });
      expect(open!.payload).toMatchObject({ summary: expect.stringContaining(qualified) });
      if (device) expect(store.listInteractions({ sessionId, status: "open" })).toHaveLength(0);
      answered.add(open!.id);
      const answer = (device: PairedClient, value: PermissionDecisionKind) => submit(device.clients.operation, device.connectionId,
        resolvePermissionMutation({ connectionId: device.connectionId, generation: BigInt(open!.generation), interactionId: open!.id, decision: value }));
      await expect(answer(other, PermissionDecisionKind.ALLOW_ONCE)).rejects.toMatchObject({ code: Code.Unauthenticated });
      expect(controller.getInteraction(open!.id).status).toBe("open");
      expect(await readFile(file, "utf8")).toBe("changed");
      expect(store.findVisibleSessionMessageOrigin({ sessionId, eventId: selected.eventId })).toEqual(selected);
      expect((await answer(owner, decision)).state).toBe(OperationState.SUCCEEDED);
    }
    await waitFor(() => owner.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED, "the owner rewind", 45_000);
    expect(replies).toMatchObject([{ ok: false, errorCode: "PERMISSION_DENIED" },
      { ok: true, data: { session_id: qualified, files_restored: 1, stopped: false } }]);
    expect(await readFile(file, "utf8")).toBe("original");
    expect(store.findVisibleSessionMessageOrigin({ sessionId, eventId: selected.eventId })).toBeUndefined();
    expect((await writer.clients.session.getNativeSessionTree({ sessionId })).tree?.activeEntryId).toBe(kept.nativeEntryId);
    expect(store.listRuns({ sessionId })).toHaveLength(2);
  };
  let remote: RealPiSystemFixture | undefined;
  try {
    if (route === "local") {
      const owner = authorizeDesktop(fixture, "Rewind owner");
      await verify(fixture, owner, owner, "");
    } else {
      const target = remote = await RealPiSystemFixture.start({ workspaceTrusted: true, providerResponder: async () => {
        await writeChanges?.();
        return { kind: "text", text: "Checkpoint captured." };
      } });
      await withPairedHistory(fixture, target, async (here, there, peer) => verify(target, here, there, peer.deviceId + "::"));
    }
  } finally { await Promise.all([fixture.close(), remote?.close()]); }
});

it.each(["allowed", "regranted", "outbound-only"])("limits a paired Pi reply to the original task and both original grants (%s)", { timeout: 150_000 }, async mode => {
  const outbound: HistoryResult[] = [], inbound: HistoryResult[] = [];
  let destination = "", address = "", unrelated = "", revoke: (() => Promise<void>) | undefined;
  const returned = "There are three changes in the draft.";
  const local = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") outbound.push(JSON.parse(last.content));
      if (!outbound.length) return tool("send_to_session", { target_session_id: destination, message: "Review the draft and reply once." });
      return { kind: "text", text: "Ready." };
    } });
  let remote: RealPiSystemFixture | undefined;
  const prompts: string[] = [];
  try {
    const target = remote = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
      providerResponder: async ({ request }) => {
        const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
        if (last?.role === "tool") inbound.push(JSON.parse(last.content));
        if (!inbound.length) {
          prompts.push(JSON.stringify(request.body["messages"]));
          await waitFor(async () => outbound.length, count => count === 1, "the admitted task receipt");
          await revoke?.();
        }
        if (!inbound.length) return tool("send_to_session", { target_session_id: unrelated, message: "Local copy" });
        if (inbound.length < 3) return tool("send_to_session", { target_session_id: address, message: returned });
        if (inbound.length === 3) return tool("archive_sessions", { session_ids: [unrelated] });
        return { kind: "text", text: "Finished the review." };
      } });
    await withPairedHistory(local, target, async (owner, writer, peer) => {
      if (mode === "outbound-only") {
        await setPeerAccess(peer, create(OperationMutationSchema, {
          payload: { case: "setDeviceControlTargetEnabled", value: { enabled: true, targetDeviceId: owner.deviceId } }
        }));
        await setPeerAccess(owner, create(OperationMutationSchema, {
          payload: { case: "setDeviceRemoteControlEnabled", value: { enabled: true } }
        }));
        expect(local.application.store.getDeviceControlRelation(peer.deviceId, owner.deviceId).revision).toBeGreaterThan(0n);
      } else await authorizePeer(peer, owner);
      const caller = await createTask(owner, "Original sender"), recipient = await createTask(writer, "Reviewer");
      unrelated = await createTask(writer, "No local authority");
      destination = peer.deviceId + "::" + recipient;
      address = owner.deviceId + "::" + caller;
      if (mode === "regranted") revoke = async () => {
        for (const allowed of [false, true]) await setPeerAccess(owner, create(OperationMutationSchema, {
          payload: { case: "setDeviceControllerAllowed", value: { controllerDeviceId: peer.deviceId, allowed } }
        }));
      };
      await runHistoryPrompt(owner, caller, "Request a reply from my other computer.");
      if (mode === "outbound-only") {
        expect(outbound).toMatchObject([{ ok: true, data: { reply_access_note: expect.stringContaining("get_chat_history") } }]);
        expect(outbound[0]?.data).not.toHaveProperty("reply_access");
      } else expect(outbound).toMatchObject([{ ok: true, data: { reply_access: "one_reply" } }]);
      await waitFor(async () => inbound.length, count => count === 4, "a bounded reply and denied owner actions", 45_000);
      if (mode === "outbound-only") {
        expect(prompts[0]).not.toContain(address);
        expect(prompts[0]).toContain("Leave the result in this task");
      } else {
        expect(prompts[0]).toContain(address);
        expect(prompts[0]).toContain("one reply");
      }
      for (const index of [0, 2, 3]) expect(inbound[index]).toMatchObject({ ok: false, errorCode: "PERMISSION_DENIED" });
      expect(target.application.store.getSession(unrelated).descriptor.archived).toBe(false);
      expect(target.application.store.listQueueItems({ sessionId: unrelated })).toHaveLength(0);
      const store = local.application.store;
      if (mode !== "allowed") {
        expect(inbound[1]).toMatchObject({ ok: false, errorCode: "PERMISSION_DENIED" });
        expect(store.listQueueItems({ sessionId: caller })).toHaveLength(1);
      } else {
        expect(inbound[1]).toMatchObject({ ok: true, data: { target_session_id: address } });
        const items = store.listQueueItems({ sessionId: caller });
        expect(items).toHaveLength(2);
        const reply = items.find(row => row.body.text === returned)!;
        const receipt = store.getOperation(reply.operationId);
        expect(receipt.connectionId).toBeUndefined();
        expect(receipt.body).toMatchObject({ source: "system", taskMessageOrigin: {
          senderDeviceId: peer.deviceId, senderSessionId: recipient, replyUnavailable: true
        } });
        await waitFor(async () => store.getRun(reply.runId), row => row.descriptor.state === "completed", "the returned result", 30_000);
      }
      expect(target.application.store.listQueueItems({ sessionId: recipient })).toHaveLength(1);
      expect(JSON.stringify([...outbound, ...inbound])).not.toMatch(/replyToken|reply_token|authKey/u);
    });
  } finally { await Promise.all([local.close(), remote?.close()]); }
});

it("reads paired artwork, updates the ordered project profile and clones through separate approvals on the original Pi task", { timeout: 150_000 }, async () => {
  const replies: unknown[] = [];
  let device = "", project_key = "", extra = "", destination = "";
  let origin: Awaited<ReturnType<typeof serveProjectGit>> | undefined;
  const local = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content));
      if (!replies.length) return tool("get_project_info", { device, project_key });
      if (replies.length === 1) return tool("get_project_icon", { device, project_key });
      if (replies.length === 2) return tool("update_project_info", { device, project_key, field: "profile",
        value: { name: "Remote review", icon: "text:RR:teal", directories: [{ path: extra, access: "write" }] } });
      if (replies.length === 3) return tool("get_project_info", { device, project_key });
      if (replies.length === 4) return tool("create_project", { device, working_dir: destination, repository_url: origin!.url,
        name: "Remote checkout", icon: "text:RC:blue" });
      if (replies.length === 5) return tool("get_project_info", { device, project_key: "local:" + destination });
      return { kind: "text", text: "Saved the paired project." };
    } });
  let remote: RealPiSystemFixture | undefined;
  try {
    const target = remote = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true });
    await withPairedHistory(local, target, async (owner, _writer, peer) => {
      const caller = await createTask(owner, "Review the paired project");
      const store = local.application.store;
      const task = store.getSession(caller).descriptor;
      const original = store.getTarget(task.targetId);
      const project = target.application.store.getTarget("workspace-real-pi");
      const root = project.descriptor.workspaceRoot;
      device = peer.deviceId;
      project_key = "local:" + root;
      const base = await realpath(target.rootDirectory);
      extra = join(base, "paired-extra");
      destination = join(base, "paired-clone");
      await mkdir(extra);
      await mkdir(destination);
      origin = await serveProjectGit(base);
      await writeFile(join(root, "favicon.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="15"/></svg>');
      const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
        sendInputMutation(caller, BigInt(task.binding.generation), "Review the paired icon and directory settings, then clone the requested project on that computer.")));
      const review = await waitFor(async () => store.listInteractions({ sessionId: caller, runId, status: "open" })[0],
        Boolean, "the paired artwork permission on the sender", 30_000);
      expect(review!.payload).toMatchObject({ kind: "permission", toolName: "get_project_icon", summary: expect.stringContaining(root) });
      expect(JSON.stringify(review!.payload)).toContain(device);
      expect(replies, JSON.stringify(replies)).toMatchObject([{ ok: true, data: { project: {
        device, project_key, main_directory: root, settings_version: 9, directories: [], notifications_muted: false
      } } }]);
      const decide = (client: PairedClient) => submit(client.clients.operation, client.connectionId, resolvePermissionMutation({
        connectionId: client.connectionId, generation: BigInt(review!.generation), interactionId: review!.id,
        decision: PermissionDecisionKind.ALLOW_ONCE }));
      await expect(decide(authorizeDesktop(local, "Another device"))).rejects.toMatchObject({ code: Code.Unauthenticated });
      expect((await decide(owner)).state).toBe(OperationState.SUCCEEDED);
      const edit = await waitFor(async () => store.listInteractions({ sessionId: caller, runId, status: "open" })[0],
        current => !!current && current.id !== review!.id, "the paired profile approval on the sender", 30_000);
      expect(edit!.payload).toMatchObject({ kind: "permission", toolName: "update_project_info", summary: expect.stringContaining(extra) });
      expect(target.application.store.getTarget(project.descriptor.id)).toEqual(project);
      expect(target.application.sessionHost.extraDirectories.projectSnapshot(project.descriptor.id).records).toHaveLength(0);
      expect((await submit(owner.clients.operation, owner.connectionId, resolvePermissionMutation({
        connectionId: owner.connectionId, generation: BigInt(edit!.generation), interactionId: edit!.id,
        decision: PermissionDecisionKind.ALLOW_ONCE }))).state).toBe(OperationState.SUCCEEDED);
      const registration = await waitFor(async () => store.listInteractions({ sessionId: caller, runId, status: "open" })[0],
        current => !!current && current.id !== edit!.id, "the paired Git approval on the sender", 30_000);
      expect(registration!.payload).toMatchObject({ kind: "permission", toolName: "create_project", summary: expect.stringContaining(origin.url) });
      expect(registration!.payload).toMatchObject({ summary: expect.stringContaining(destination) });
      expect(origin.requests).toEqual([]);
      expect((await submit(owner.clients.operation, owner.connectionId, resolvePermissionMutation({
        connectionId: owner.connectionId, generation: BigInt(registration!.generation), interactionId: registration!.id,
        decision: PermissionDecisionKind.ALLOW_ONCE }))).state).toBe(OperationState.SUCCEEDED);
      await waitFor(() => owner.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED,
        "the paired project profile, icon and Git checkout", 30_000);
      expect(replies[1], JSON.stringify(replies[1])).toMatchObject({ ok: true, data: { icon: {
        kind: "local", source: "favicon.svg", image: expect.stringMatching(/^data:image\/png;base64,/u), candidate: false
      } } });
      expect(replies[2]).toMatchObject({ ok: true, data: { saved: true, replayed: false } });
      expect(replies[3]).toMatchObject({ ok: true, data: { project: { device, project_key, name: "Remote review",
        icon: "text:RR:teal", directories: [{ path: extra, access: "write" }] } } });
      expect(replies[4]).toMatchObject({ ok: true, data: { device, project_key: "local:" + destination, project_path: destination, replayed: false } });
      expect(replies[5]).toMatchObject({ ok: true, data: { project: { device, main_directory: destination, name: "Remote checkout", icon: "text:RC:blue" } } });
      expect(origin.requests).toContain("POST /example.git/git-upload-pack");
      expect(await readFile(join(destination, "version.txt"), "utf8")).toBe("second");
      expect(target.application.store.listTargets().filter(row => row.descriptor.workspaceRoot === destination))
        .toMatchObject([{ descriptor: { displayName: "Remote checkout", trusted: false } }]);
      expect(store.listTargets().some(row => row.descriptor.workspaceRoot === destination)).toBe(false);
      expect(target.application.store.getTarget(project.descriptor.id).descriptor.displayName).toBe("Remote review");
      expect(target.application.sessionHost.extraDirectories.projectSnapshot(project.descriptor.id).records)
        .toMatchObject([{ path: extra, access: "read_write" }]);
      expect(store.getTarget(task.targetId)).toEqual(original);
      expect(JSON.stringify(replies)).not.toContain(original.descriptor.workspaceRoot);
    });
  } finally { await Promise.all([origin?.close(), local.close(), remote?.close()]); }
});

it.each(["project", "dialogue", "worktree"])("discovers a remote Pi model and creates one task in the selected computer's %s", { timeout: 150_000 }, async mode => {
  type Choice = { select: Record<string, string>; member?: string };
  const replies: { ok: boolean; data?: { choices?: Choice[]; tool?: { create_options?: { choices?: Choice[] } };
    members?: Record<string, { source: string }>; sources?: Record<string, { provider_id: string }>;
    projects?: { project_path: string; hidden: boolean; trusted: boolean }[];
    target_session_id?: string; queued_message_id?: string } }[] = [];
  let device = "", working_dir = "", sourceRoot = "";
  const message = "Check your project status and leave the result here.";
  const local = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content));
      if (!replies.length) return { kind: "tool", name: "mcp__joko_session_helper__list_tools",
        arguments: { name: "send_to_session", device }, callId: `options-${randomUUID()}` };
      if (replies.length === 1) return tool("list_available_models", { device, query: REAL_PI_MODEL_ID, agent: "pi" });
      if (mode === "project" && replies.length === 2) return tool("list_projects", { device, include_hidden: false });
      const selected = replies[1]?.data?.choices?.find(row => row.select["provider_id"] === REAL_PI_PROVIDER_ID
        && row.select["model"] === REAL_PI_MODEL_ID)?.select;
      const step = replies.length - Number(mode === "project");
      const project = replies[2]?.data?.projects?.find(row => row.trusted && !row.hidden);
      if (selected && step < (mode === "worktree" ? 5 : 4)) return tool("send_to_session", { ...selected,
        ...(step === 2 ? { working_dir: sourceRoot } : mode === "dialogue" ? {} : mode === "project"
          ? { project_path: project?.project_path } : { working_dir }),
        ...(mode === "worktree" && replies.length >= 3 && { use_worktree: true, base_ref: replies.length === 3 ? "origin/absent" : "origin/release" }),
        title: "Remote review", message });
      return { kind: "text", text: "Check the remote receipt." };
    } });
  let remote: RealPiSystemFixture | undefined;
  const prompts: string[] = [];
  try {
    const target = remote = await RealPiSystemFixture.start({ workspaceTrusted: true, providerResponder: ({ request }) => {
      prompts.push(JSON.stringify(request.body["messages"]));
      return { kind: "text", text: "Reviewed the original task computer." };
    } });
    await withPairedHistory(local, target, async (owner, _writer, peer) => {
      const caller = await createTask(owner, "Create on the other computer");
      device = peer.deviceId;
      const store = target.application.store;
      sourceRoot = local.application.store.getTarget("workspace-real-pi").descriptor.workspaceRoot;
      working_dir = store.getTarget("workspace-real-pi").descriptor.workspaceRoot;
      expect(sourceRoot).not.toBe(working_dir);
      const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", args, { cwd, windowsHide: true })).stdout.trim();
      let base = "";
      if (mode === "worktree") {
        await git(working_dir, "init", "-b", "main");
        await git(working_dir, "-c", "user.name=Joko Test", "-c", "user.email=test@invalid.example", "commit", "--allow-empty", "-m", "release");
        base = await git(working_dir, "rev-parse", "HEAD");
        await git(working_dir, "remote", "add", "origin", join(target.rootDirectory, "offline.git"));
        await git(working_dir, "update-ref", "refs/remotes/origin/release", base);
        await git(working_dir, "-c", "user.name=Joko Test", "-c", "user.email=test@invalid.example", "commit", "--allow-empty", "-m", "after release");
      }
      await runHistoryPrompt(owner, caller, "Find the model on the other computer and send one task to its " + mode + ".");
      const select = { device, agent_kind: "pi", provider_device_id: "local", provider_id: REAL_PI_PROVIDER_ID, model: REAL_PI_MODEL_ID };
      expect(replies[0], JSON.stringify(replies[0])).toMatchObject({ ok: true, data: { tool: { create_options: {
        choices: expect.arrayContaining([expect.objectContaining({ select })])
      } } } });
      expect(replies[1], JSON.stringify(replies[1])).toMatchObject({ ok: true, data: { choices: expect.arrayContaining([expect.objectContaining({ select })]) } });
      const directory = replies[1]!.data!;
      const key = directory.choices!.find(row => row.select["provider_id"] === REAL_PI_PROVIDER_ID && row.select["model"] === REAL_PI_MODEL_ID)!.member!;
      expect(directory.members?.[key]).toMatchObject({ agent: "pi", model: REAL_PI_MODEL_ID, available: true, pools: [] });
      expect(directory.sources?.[directory.members![key]!.source]).toMatchObject({ device, provider_id: REAL_PI_PROVIDER_ID, provider_device_id: "local" });
      expect(JSON.stringify(replies.slice(0, 2))).not.toContain(working_dir);
      if (mode === "project") {
        expect(replies[2], JSON.stringify(replies[2])).toMatchObject({ ok: true, data: { device, projects: [
          { working_dir, project_path: working_dir, hidden: false, trusted: true, exists: true }
        ], total: 1, next_offset: null } });
        expect(JSON.stringify(replies[2])).not.toContain(sourceRoot);
      }
      expect(replies[mode === "project" ? 3 : 2]).toMatchObject({ ok: false, errorCode: "PERMISSION_DENIED" });
      if (mode === "worktree") expect(replies[3], JSON.stringify(replies[3])).toMatchObject({ ok: false, errorCode: "WORKTREE_UNAVAILABLE" });
      const receipt = replies[mode === "dialogue" ? 3 : 4];
      expect(receipt, JSON.stringify(receipt)).toMatchObject({ ok: true, data: { target_device_id: device, agent_kind: "pi", wake_kind: "created",
        reply_access: "remote_control_off", model: REAL_PI_MODEL_ID, provider_id: REAL_PI_PROVIDER_ID } });
      const qualified = receipt!.data!.target_session_id!;
      expect(qualified.startsWith(device + "::session-")).toBe(true);
      const id = qualified.slice(device.length + 2);
      expect(local.application.store.findSession(id)).toBeUndefined();
      const session = store.getSession(id).descriptor;
      expect(session).toMatchObject({ title: "Remote review", permissionMode: "ask" });
      if (mode === "worktree") {
        expect(session.targetId).toBe("workspace-real-pi");
        expect(session.worktree).toMatchObject({ sourceRef: "refs/remotes/origin/release", sourceCommit: base, sourceRefreshed: false });
        expect(receipt!.data).toMatchObject({ worktree_path: session.worktree!.path, worktree_base_ref: session.worktree!.sourceRef,
          worktree_base_fetched: false, worktree_warning: expect.stringContaining("local copy") });
        expect(await git(session.worktree!.path, "rev-parse", "HEAD")).toBe(base);
        expect(await git(working_dir, "rev-parse", "HEAD")).not.toBe(base);
        expect(store.listSessions({ targetId: "workspace-real-pi" }).filter(row => row.descriptor.title === "Remote review")).toHaveLength(1);
      } else if (mode === "project") expect(session.targetId).toBe("workspace-real-pi");
      else {
        const dialogue = store.getTarget(session.targetId).descriptor;
        const root = join(await realpath(target.application.config.dataDirectory), "managed-workspaces", dialogue.id);
        expect(dialogue).toMatchObject({ backendId: "pi", managed: true, trusted: true, workspaceRoot: root });
        expect(await realpath(root)).toBe(root);
        expect([sourceRoot, working_dir]).not.toContain(root);
        expect(target.application.workspaces.listRegistrations()).toContainEqual(expect.objectContaining({ root, trusted: true }));
      }
      await waitFor(async () => store.listRuns({ sessionId: id }), rows => rows[0]?.descriptor.state === "completed", "the new paired Pi task", 35_000);
      expect(store.listQueueItems({ sessionId: id })).toHaveLength(1);
      const [item] = store.listQueueItems({ sessionId: id });
      expect(item!.id).toBe(receipt!.data!.queued_message_id);
      expect(item!.body.text).toBe(message);
      expect(target.application.sessionHost.isOwnerRunInput(item!)).toBe(false);
      expect(store.getOperation(item!.operationId).body).toMatchObject({
        taskMessageOrigin: { senderSessionId: caller, senderDeviceId: owner.deviceId, replyUnavailable: true }
      });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("Leave the result in this task");
    });
  } finally { await Promise.all([local.close(), remote?.close()]); }
});

it("uses the original Pi parent to pause a local task and hand off immutable workspace bytes", { timeout: 120_000 }, async () => {
  const replies: HistoryResult[] = [];
  let destination = "", path = "";
  const local = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content));
      if (!replies.length) return tool("control_session", { session_id: destination, action: "pause" });
      if (replies.length === 1 && replies[0]?.ok) return tool("send_to_session", {
        target_session_id: destination, message: "Review this report.", file_paths: [path]
      });
      return { kind: "text", text: "The handoff finished." };
    } });
  try {
    const owner = authorizeDesktop(local, "Workspace owner");
    const caller = await createTask(owner, "Report author");
    destination = await createTask(owner, "Reviewer");
    path = join(local.workspaceDirectory, "review notes.txt");
    await writeFile(path, "Original report");
    await runHistoryPrompt(owner, caller, "Pause the reviewer and send my report to that task.");
    expect(replies).toMatchObject([
      { ok: true, data: { session_id: destination, action: "pause", result: { queuePaused: true, executionPaused: true } } },
      { ok: true, data: { target_session_id: destination } }
    ]);
    const { store, artifacts } = local.application;
    const queue = store.listQueueItems({ sessionId: destination });
    expect(queue).toHaveLength(1);
    const item = queue[0]!;
    expect(item.id).toBe(replies[1]?.data?.queued_message_id);
    expect(item.state).toBe("accepted");
    expect(item.body.files).toHaveLength(1);
    expect(item.body.files[0]?.workspacePath).toBeUndefined();
    expect(JSON.stringify([item.body, replies])).not.toContain(JSON.stringify(path).slice(1, -1));
    const { blob } = item.body.files[0]!;
    expect(store.getArtifact(blob.id)).toMatchObject({ sessionId: destination, runId: item.runId });
    await writeFile(path, "Replacement");
    expect(Buffer.from((await artifacts.readBlob(blob)).data).toString()).toBe("Original report");
  } finally { await local.close(); }
});

async function authorizeProviderTools(local: RealPiSystemFixture, owner: PairedClient, writer: PairedClient, peer: PairedClient) {
  const model = { backendId: "pi", providerId: REAL_PI_PROVIDER_ID };
  const agent = writer.clients.hostedAgent;
  let revision = (await agent.getHostedAgentSettings({})).settings!.revision;
  revision = (await agent.updateHostedAgentSettings({ expectedRevision: revision,
    update: { case: "remoteControl", value: { enabled: true } } })).settings!.revision;
  revision = (await agent.updateHostedAgentSettings({ expectedRevision: revision,
    update: { case: "provider", value: { ...model, enabled: true } } })).settings!.revision;
  await agent.updateHostedAgentSettings({ expectedRevision: revision,
    update: { case: "modelAccess", value: { ...model, access: { modelIds: [REAL_PI_MODEL_ID] } } } });
  const controller = local.application.store.getConnection(owner.connectionId);
  await waitFor(async () => {
    await local.application.hostedAgentSources!.refresh(controller);
    return local.application.providerGroups!.scriptDevices.list("pi");
  }, ids => ids.includes(peer.deviceId), "the owner-authorized Provider source", 30_000);
  return model;
}

async function providerToolCaller(taskSharing: boolean) {
  const replies: { ok: boolean; errorCode?: string; data?: unknown }[] = [];
  const calls: RealPiProviderReply[] = [];
  const local = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true, taskSharing,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content));
      return calls[replies.length] ?? { kind: "text", text: "Verify any unconfirmed result on the original computer." };
    } });
  return { local, calls, replies };
}

it("keeps a local Worker on its project when its Pi Lead changes only the authorized model computer", { timeout: 150_000 }, async () => {
  const { local, replies, calls } = await providerToolCaller(false);
  let remote: RealPiSystemFixture | undefined;
  try {
    const target = remote = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
      providerResponder: () => ({ kind: "text", text: "On the chosen computer." }) });
    await withPairedHistory(local, target, async (owner, writer, peer) => {
      await authorizeProviderTools(local, owner, writer, peer);
      const { collaboration } = owner.clients, { store } = local.application;
      const lead = await createTask(owner, "Review Lead");
      const goal = (await collaboration.createCollaborationGoal({ operationId: randomUUID(), leadSessionId: lead,
        expectedSessionGeneration: 1n, title: "Runtime", objective: "Verify the original Worker." })).tree!.goal!;
      const worker = (await collaboration.createCollaborationWorker({ operationId: randomUUID(), goalId: goal.goalId,
        callerLeadSessionId: lead, expectedGoalRevision: goal.revision, label: "Reviewer", role: "review", assignment: "",
        targetId: "workspace-real-pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID,
        effort: "off", fastMode: false, permissionMode: PermissionMode.AUTO, planMode: false })).worker!;
      const id = worker.sessionId!, before = store.getSession(id).descriptor;
      const change = (provider_device_id: string): RealPiProviderReply => ({ kind: "tool", name: "mcp__joko_collaboration__call_tool",
        callId: randomUUID(), arguments: { name: "set_worker_runtime", args: { worker_id: worker.workerId, provider_device_id } } });
      calls.push(tool("list_available_models", { provider_device_id: peer.deviceId, query: REAL_PI_MODEL_ID }), change(peer.deviceId));
      await runHistoryPrompt(owner, lead, "Use the same model for my Reviewer on the task computer.");
      const route = local.application.hostedAgentSources!.groupCatalog().find(row => row.source.targetDeviceId === peer.deviceId
        && row.catalog.nativeAdapterKind === "pi" && row.available)!;
      const model = { provider_id: REAL_PI_PROVIDER_ID, model: REAL_PI_MODEL_ID };
      expect(replies[0], JSON.stringify(replies[0])).toMatchObject({ ok: true, data: { choices: expect.arrayContaining([
        expect.objectContaining({ select: { ...model, agent_kind: route.backendId, provider_device_id: peer.deviceId } })
      ]) } });
      expect(replies[1], JSON.stringify(replies[1])).toMatchObject({ worker_id: worker.workerId, session_id: id,
        status: "deferred", effective_boundary: "next_send", effective: { ...model, provider_device_id: "local" },
        pending: { profile: { ...model, backend_id: route.backendId, provider_device_id: peer.deviceId } } });
      expect(store.getSession(id).descriptor).toEqual(before);
      expect(target.providerRequests).toHaveLength(0);
      const message = "Inspect the same assignment on the selected model.";
      await collaboration.sendCollaborationWorkerMessage({ operationId: randomUUID(), goalId: goal.goalId,
        workerId: worker.workerId, callerLeadSessionId: lead, expectedWorkerRevision: worker.revision,
        expectedSessionGeneration: worker.sessionGeneration!, message });
      const item = await waitFor(async () => store.listQueueItems({ sessionId: id }).find(row => row.body.text === message),
        value => !!value && ["completed", "failed", "dispatch_unknown"].includes(value.state), "the original remote model delivery", 45_000);
      expect(item?.state, JSON.stringify(store.getRun(item!.runId).descriptor.error)).toBe("completed");
      expect(store.getSession(id).descriptor).toMatchObject({ backendId: route.backendId, targetId: before.targetId, modelId: before.modelId,
        permissionMode: before.permissionMode, binding: { generation: before.binding.generation + 1 } });
      expect(target.providerRequests.filter(request => JSON.stringify(request.body).includes(message))).toHaveLength(1);
      expect(target.application.store.findSession(id)).toBeUndefined();
      expect(store.getSession(lead).descriptor.backendId).toBe("pi");
      calls.push(change("local"));
      await runHistoryPrompt(owner, lead, "Restore my Reviewer's original model computer.");
      expect(replies[2], JSON.stringify(replies[2])).toMatchObject({ worker_id: worker.workerId, session_id: id, status: "deferred",
        effective_boundary: "next_send", effective: { provider_device_id: peer.deviceId },
        pending: { profile: { ...model, backend_id: "pi", provider_device_id: "local" } } });
    });
  } finally { await remote?.close(); await local.close(); }
});

it("uses the chosen model computer on the original project for a new Pi task without selecting a different model", { timeout: 150_000 }, async () => {
  const { local, replies, calls } = await providerToolCaller(false);
  let remote: RealPiSystemFixture | undefined;
  try {
    const target = remote = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true });
    await withPairedHistory(local, target, async (owner, writer, peer) => {
      await authorizeProviderTools(local, owner, writer, peer);
      const { store } = local.application;
      const parent = await createTask(owner, "Start a local review");
      const message = "Check the original project with this source.";
      const fields = { message, provider_device_id: peer.deviceId };
      calls.push(tool("send_to_session", { ...fields, model: "unavailable-model" }), tool("send_to_session", fields));
      await runHistoryPrompt(owner, parent, "Keep this task on my computer and use the authorized model.");
      expect(replies[0]).toMatchObject({ ok: false, errorCode: "PROVIDER_ROUTE_UNAVAILABLE" });
      expect(replies[1], JSON.stringify(replies[1])).toMatchObject({ ok: true, data: { provider_device_id: peer.deviceId,
        provider_id: REAL_PI_PROVIDER_ID, model: REAL_PI_MODEL_ID, provider_note: expect.stringContaining("selected") } });
      const receipt = replies[1]!.data as { target_session_id: string; queued_message_id: string };
      const created = receipt.target_session_id;
      expect(store.listSessions({ includeArchived: true }).map(row => row.descriptor.id).sort()).toEqual([parent, created].sort());
      const child = store.getSession(created).descriptor;
      expect(child).toMatchObject({ targetId: store.getSession(parent).descriptor.targetId,
        modelId: REAL_PI_MODEL_ID, providerId: REAL_PI_PROVIDER_ID, permissionMode: "ask" });
      expect(local.application.hostedAgentSources!.groupCatalog().find(row => row.backendId === child.backendId)?.source.targetDeviceId)
        .toBe(peer.deviceId);
      const item = await waitFor(async () => store.getQueueItem(receipt.queued_message_id),
        row => ["completed", "failed", "dispatch_unknown"].includes(row.state), "the original model on the chosen computer", 45_000);
      expect(item).toMatchObject({ sessionId: created, state: "completed" });
      expect(target.providerRequests.filter(request => JSON.stringify(request.body).includes(message))).toHaveLength(1);
      expect(target.application.store.findSession(created)).toBeUndefined();
    });
  } finally { await remote?.close(); await local.close(); }
});

it("moves only the model supply of an existing task at the next real Pi send", { timeout: 150_000 }, async () => {
  const { local, replies, calls } = await providerToolCaller(false);
  let remote: RealPiSystemFixture | undefined;
  try {
    const target = remote = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true });
    await withPairedHistory(local, target, async (owner, writer, peer) => {
      await authorizeProviderTools(local, owner, writer, peer);
      const { store, sessionHost: host } = local.application;
      const parent = await createTask(owner, "Select a model computer");
      const task = await createTask(owner, "Existing local task");
      const original = store.getSession(task).descriptor;
      const generation = host.getSessionRuntimeControl(task).generation;
      calls.push(tool("get_session_runtime", { session_id: task }),
        tool("set_session_runtime", { session_id: task, expected_generation: generation, provider_device_id: peer.deviceId }),
        tool("get_session_runtime", { session_id: task }));
      await runHistoryPrompt(owner, parent, "Move only the selected task's model source.");
      const model = { provider_id: REAL_PI_PROVIDER_ID, model: REAL_PI_MODEL_ID };
      expect(replies[0]).toMatchObject({ ok: true, data: { generation, effective: { ...model, provider_device_id: "local" } } });
      expect(replies[1], JSON.stringify(replies[1])).toMatchObject({ ok: true,
        data: { effective_boundary: "next_send", generation: generation + 1 } });
      expect(replies[2]).toMatchObject({ ok: true, data: { generation: generation + 1, effective: { provider_device_id: "local" },
        pending: { profile: { ...model, provider_device_id: peer.deviceId } } } });
      expect(store.getSession(task).descriptor).toEqual(original);
      expect(target.providerRequests).toHaveLength(0);
      const message = "Continue the original task on my project.";
      await runHistoryPrompt(owner, task, message);
      expect(store.getSession(task).descriptor).toMatchObject({ targetId: original.targetId, title: original.title,
        permissionMode: original.permissionMode, binding: { generation: original.binding.generation + 1 } });
      expect(target.providerRequests.filter(request => JSON.stringify(request.body).includes(message))).toHaveLength(1);
      expect(target.application.store.findSession(task)).toBeUndefined();
    });
  } finally { await remote?.close(); await local.close(); }
});

it.each(["local", "paired"])("binds task permission increases to the original Pi input even in bypass mode (%s)", { timeout: 150_000 }, async mode => {
  const { local, replies, calls } = await providerToolCaller(false);
  let remote: RealPiSystemFixture | undefined;
  const investigate = async (owner: PairedClient, writer: PairedClient, target: RealPiSystemFixture, prefix: string) => {
    const caller = await createTask(owner, "Task permission controller");
    const other = await local.pair("Other device", DeviceKind.MOBILE);
    const sessionId = sessionIdFrom(await submit(writer.clients.operation, writer.connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", displayName: "Original task", providerId: REAL_PI_PROVIDER_ID,
      modelId: REAL_PI_MODEL_ID, permissionMode: PermissionMode.ASK })));
    const address = { session_id: prefix + sessionId };
    const current = () => target.application.store.getSession(sessionId).descriptor;
    const generation = target.application.sessionHost.getSessionRuntimeControl(sessionId).generation;
    const request = { ...address, expected_generation: generation, permission_mode: "bypassPermissions" };
    calls.push(tool("set_session_runtime", request), tool("set_session_runtime", request), tool("get_session_runtime", address));
    const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
      sendInputMutation(caller, BigInt(local.application.store.getSession(caller).descriptor.binding.generation),
        "Review this permission increase twice. I will reject the first and accept the second.")));
    const answered = new Set<string>();
    for (const decision of [PermissionDecisionKind.DENY_ONCE, PermissionDecisionKind.ALLOW_ONCE]) {
      const state = await waitFor(async () => ({ open: local.application.store.listInteractions({ sessionId: caller, runId, status: "open" })[0],
        count: replies.length }), result => !!result.open && !answered.has(result.open.id) || result.count > answered.size,
      "the original permission review", 45_000);
      expect(state.open, JSON.stringify(replies)).toBeDefined();
      const open = state.open!;
      expect(open.payload).toMatchObject({ kind: "permission", toolName: "set_session_runtime", risk: "high",
        summary: expect.stringContaining(address.session_id), choices: ["allow_once", "deny_once"] });
      expect(open.payload).toMatchObject({ summary: expect.stringContaining("ask → bypassPermissions") });
      expect(target.application.store.listInteractions({ sessionId, status: "open" })).toHaveLength(0);
      answered.add(open.id);
      const answer = (device: PairedClient, value: PermissionDecisionKind) => submit(device.clients.operation, device.connectionId,
        resolvePermissionMutation({ connectionId: device.connectionId, generation: BigInt(open.generation), interactionId: open.id, decision: value }));
      await expect(answer(other, PermissionDecisionKind.ALLOW_ONCE)).rejects.toMatchObject({ code: Code.Unauthenticated });
      expect(current().permissionMode).toBe("ask");
      expect((await answer(owner, decision)).state).toBe(OperationState.SUCCEEDED);
    }
    await waitFor(() => owner.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED, "the permission receipt", 45_000);
    expect(replies, JSON.stringify(replies)).toMatchObject([{ ok: false, errorCode: "PERMISSION_DENIED" },
      { ok: true, data: { ...address, permission_mode: "bypassPermissions", generation, status: "applied" } },
      { ok: true, data: { ...address, permission_mode: "bypassPermissions", generation } }]);
    expect(current().permissionMode).toBe("bypassPermissions");
  };
  try {
    if (mode === "local") {
      const owner = authorizeDesktop(local, "Original permission owner");
      await investigate(owner, owner, local, "");
    } else {
      const target = remote = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true });
      await withPairedHistory(local, target, (owner, writer, peer) => investigate(owner, writer, target, peer.deviceId + "::"));
    }
  } finally { await remote?.close(); await local.close(); }
});

it("reads provider usage from the authorized Pi computer and discards a late result on revocation", { timeout: 120_000 }, async () => {
  const { local, replies, calls } = await providerToolCaller(false);
  let remote: RealPiSystemFixture | undefined;
  try {
    const target = remote = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
      providerUsage: { promptTokens: 17, completionTokens: 5 }, providerResponder: () => ({ kind: "text", text: "Private peer answer." }) });
    await withPairedHistory(local, target, async (owner, writer, peer) => {
      await authorizeProviderTools(local, owner, writer, peer);
      const id = await createTask(writer, "Private billing task");
      await runHistoryPrompt(writer, id, "Private peer input.");
      const caller = await createTask(owner, "Usage reader");
      const request = { providerId: REAL_PI_PROVIDER_ID, device: peer.deviceId };
      calls.push(
        tool("get_provider_usage_history", { providerId: REAL_PI_PROVIDER_ID }),
        tool("get_provider_usage_history", { ...request, providerId: "not-authorized" }),
        tool("get_provider_usage_history", request),
        tool("get_subscription_usage", request),
        tool("get_provider_group", request),
        tool("list_provider_share_members", request),
        tool("get_provider_usage_history", request),
        tool("get_provider_usage_history", request)
      );
      const peers = local.application.devicePeers!;
      const dispatch = peers.dispatch.bind(peers);
      const issued: string[] = [];
      vi.spyOn(peers, "dispatch").mockImplementation(async (authority, input) => {
        const reply = await dispatch(authority, input);
        if (input.capability === "provider_share_manage" || input.capability === "provider_settings_manage") issued.push(input.capability);
        if (input.capability === "provider_script_read") {
          issued.push(input.effectKind);
          if (issued.length === 5) await setPeerAccess(owner, create(OperationMutationSchema, {
            payload: { case: "setDeviceControlTargetEnabled", value: { enabled: false, targetDeviceId: peer.deviceId } }
          }));
        }
        return reply;
      });
      await runHistoryPrompt(owner, caller, "Compare my usage on these two computers. Do not change any settings.");
      const device = { scope: "device", deviceId: peer.deviceId };
      const denied = { ok: false, errorCode: "PROVIDER_UNAVAILABLE" };
      expect(replies).toMatchObject([
        { ok: true, data: { scope: "local", providerId: REAL_PI_PROVIDER_ID, self: { days: [] } } },
        denied,
        { ok: true, data: { ...device, providerId: REAL_PI_PROVIDER_ID, members: [], relays: [],
          self: { days: [{ modelId: REAL_PI_MODEL_ID, inputTokens: 17, outputTokens: 5, totalTokens: 22 }] } } },
        { ok: true, data: { ...device, accounts: [] } },
        { ok: true, data: { ...device, config: null, members: [] } },
        { ok: true, data: { ...device, members: [] } },
        denied, denied
      ]);
      expect(issued).toEqual(Array(5).fill("read_only"));
      expect(JSON.stringify(replies)).not.toContain(id);
      expect(JSON.stringify(replies)).not.toMatch(/Private (billing|peer)/u);
      expect(JSON.stringify(replies.slice(-2))).not.toContain("totalTokens");
    });
  } finally { await remote?.close(); await local.close(); }
});

it("changes a paired provider member only after each original Pi owner decision and does not retry a lost result", { timeout: 120_000 }, async () => {
  const { local, replies, calls } = await providerToolCaller(true);
  let remote: RealPiSystemFixture | undefined;
  try {
    const target = remote = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true, taskSharing: true });
    await withPairedHistory(local, target, async (owner, writer, peer) => {
      const provider = await authorizeProviderTools(local, owner, writer, peer);
      const sharing = writer.clients.providerSharing;
      const issued = await sharing.createProviderShareLink({ operationId: randomUUID(), ...provider,
        providerName: "Local Pi", owner: { name: "Original owner" } });
      const { intent } = await owner.clients.providerSharing.applyProviderShare({ operationId: randomUUID(),
        link: issued.link, person: { name: "Invited reader" } });
      const { share } = await sharing.decideProviderShareRequest({ operationId: randomUUID(),
        requestId: intent!.request!.requestId, approve: true });
      const { memberId, generation } = share!.members[0]!;
      const { shareId } = share!;
      await sharing.setProviderShareMemberTokenLimit({ operationId: randomUUID(), shareId, memberId,
        memberGeneration: generation, expectedRevision: share!.revision, change: { case: "maxTokens", value: 5000n } });
      const original = async () => (await sharing.listProviderShares({})).owned.find(item => item.shareId === shareId)!;
      const caller = await createTask(owner, "Review a shared model"), other = authorizeDesktop(local, "Other device");
      const query = { device: peer.deviceId, providerId: REAL_PI_PROVIDER_ID };
      const access = { ...query, memberId };
      const changeModels = "set_provider_share_model_access", changeStatus = "set_provider_share_member_status";
      calls.push(
        tool("list_provider_share_members", query),
        tool("get_provider_share_model_access", access),
        tool(changeModels, { ...access, models: [] }),
        tool(changeModels, { ...access, models: [REAL_PI_MODEL_ID] }),
        tool("get_provider_share_model_access", access),
        tool(changeStatus, { device: query.device, memberId, status: "pause" }),
        tool("list_provider_share_members", query),
        tool(changeStatus, { device: query.device, memberId, status: "resume" }),
        tool("list_provider_share_members", query)
      );
      const { store } = local.application;
      const peers = local.application.devicePeers!;
      const dispatch = peers.dispatch.bind(peers);
      const changes: string[] = [];
      vi.spyOn(peers, "dispatch").mockImplementation(async (authority, input) => {
        const reply = await dispatch(authority, input);
        if (input.capability === "provider_share_manage") {
          changes.push(input.effectKind);
          if (changes.length === 3) await setPeerAccess(owner, create(OperationMutationSchema, {
            payload: { case: "setDeviceControlTargetEnabled", value: { enabled: false, targetDeviceId: peer.deviceId } }
          }));
        }
        return reply;
      });
      const task = await owner.clients.session.getSession({ sessionId: caller });
      const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
        sendInputMutation(caller, task.session!.nativeBinding!.runtimeGeneration, "Review the permitted models and membership with me.")));
      const answered = new Set<string>();
      for (const [index, name] of [changeModels, changeModels, changeStatus, changeStatus].entries()) {
        const open = await waitFor(async () => store.listInteractions({ sessionId: caller, runId, status: "open" })[0],
          request => !!request && !answered.has(request.id) || replies.length === calls.length, "an approval for " + name, 30_000);
        expect(open, JSON.stringify(replies)).toBeDefined();
        expect(open!.payload).toMatchObject({ kind: "permission", toolName: name, risk: "high",
          summary: expect.stringContaining([query.device, query.providerId, shareId, memberId].join("\n")), choices: ["allow_once", "deny_once"] });
        answered.add(open!.id);
        const answer = (device: PairedClient, value: PermissionDecisionKind) => submit(device.clients.operation, device.connectionId,
          resolvePermissionMutation({ connectionId: device.connectionId, generation: BigInt(open!.generation), interactionId: open!.id, decision: value }));
        await expect(answer(other, PermissionDecisionKind.ALLOW_ONCE)).rejects.toMatchObject({ code: Code.Unauthenticated });
        expect(store.getInteraction(open!.id).status).toBe("open");
        expect(changes).toHaveLength(Math.max(0, index - 1));
        expect((await original()).members[0]?.status).toBe(index === 3 ? "paused" : "active");
        expect((await answer(owner, index === 0 ? PermissionDecisionKind.DENY_ONCE : PermissionDecisionKind.ALLOW_ONCE)).state).toBe(OperationState.SUCCEEDED);
      }
      await waitFor(() => owner.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED, "member readback", 30_000);
      const device = { scope: "device", deviceId: query.device };
      const member = { providerId: query.providerId, shareId, memberId, name: "Invited reader" };
      const accessView = { ...device, memberId, providerId: query.providerId, availableModels: [REAL_PI_MODEL_ID] };
      expect(replies).toMatchObject([
        { ok: true, data: { ...device, members: [{ ...member, status: "active" }] } },
        { ok: true, data: { ...accessView, models: null } },
        { ok: false, errorCode: "PERMISSION_DENIED" },
        { ok: true, data: { ...accessView, models: [REAL_PI_MODEL_ID] } },
        { ok: true, data: { ...accessView, models: [REAL_PI_MODEL_ID] } },
        { ok: true, data: { ...device, memberId, status: "paused", shutdown: "requested" } },
        { ok: true, data: { ...device, members: [{ ...member, status: "paused" }] } },
        { ok: false, errorCode: "DELIVERY_UNKNOWN" },
        { ok: false, errorCode: "PROVIDER_UNAVAILABLE" }
      ]);
      expect(await original()).toMatchObject({ members: [{ memberId, status: "active", modelAccess: { modelIds: [REAL_PI_MODEL_ID] } }],
        memberTokenLimits: [{ memberId, status: { limitTokens: 5000n } }] });
      expect(changes).toEqual(["side_effect", "side_effect", "side_effect"]);
      expect(JSON.stringify(replies)).not.toContain(issued.link);
      expect(JSON.stringify(replies)).not.toMatch(/shareRevision|memberGeneration|homeServerId|limitTokens/u);
      expect(JSON.stringify(replies.slice(-2))).not.toContain(memberId);
    });
  } finally { await remote?.close(); await local.close(); }
});

it("reads the original paused queue through the paired Pi service without disclosing a late page on revocation", { timeout: 120_000 }, async () => {
  const replies: HistoryResult[] = [];
  let destination = "";
  const local = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content));
      if (!replies.length) return tool("send_to_session", { target_session_id: destination, message: "Check my new draft." });
      if (replies.length === 2) return tool("update_session_queued_message", { session_id: destination,
        queued_message_id: replies[0]?.data?.queued_message_id, message: "Check the revised draft." });
      if (replies.length < 6) return tool("list_session_queue", { session_id: destination });
      return { kind: "text", text: "The original queue was checked." };
    } });
  let remote: RealPiSystemFixture | undefined;
  try {
    const target = remote = await RealPiSystemFixture.start({ workspaceTrusted: true });
    await withPairedHistory(local, target, async (owner, writer, peer) => {
      const caller = await createTask(owner, "Queue inspector"), untouched = await createTask(owner, sameTitle);
      const id = await createTask(writer, sameTitle);
      destination = peer.deviceId + "::" + id;
      const store = target.application.store;
      store.setQueuePaused({ sessionId: id, paused: true, traceId: "owner-pause" });
      const peers = local.application.devicePeers!;
      const dispatch = peers.dispatch.bind(peers);
      const issued: string[] = [];
      vi.spyOn(peers, "dispatch").mockImplementation(async (authority, input) => {
        const reply = await dispatch(authority, input);
        if (input.capability === "task_control") {
          issued.push(input.requestId!);
          if (issued.length === 7) await setPeerAccess(owner, create(OperationMutationSchema, {
            payload: { case: "setDeviceControlTargetEnabled", value: { enabled: false, targetDeviceId: peer.deviceId } }
          }));
        }
        return reply;
      });
      await runHistoryPrompt(owner, caller, "Send the draft to my other computer, revise it and check the pending queue.");
      const items = store.listQueueItems({ sessionId: id });
      expect(items).toHaveLength(1);
      expect(items[0]!.state).toBe("accepted");
      expect(items[0]!.body.text).toBe("Check the revised draft.");
      expect(replies).toMatchObject([
        { ok: true, data: { target_session_id: destination, queued_message_id: items[0]!.id } },
        { ok: true, data: { session_id: destination, queue_paused: true, active: false, queued_count: 1,
          queue: [{ queued_message_id: items[0]!.id, source: "session", content_summary: "Check my new draft.", consuming: false }] } },
        { ok: true, data: { session_id: destination, queued_message_id: items[0]!.id, updated: true } },
        { ok: true, data: { session_id: destination, queue_paused: true, active: false, queued_count: 1,
          queue: [{ queued_message_id: items[0]!.id, source: "session", content_summary: "Check the revised draft.", consuming: false }] } },
        { ok: false, errorCode: "REMOTE_RESULT_UNKNOWN" },
        { ok: false, errorCode: "REMOTE_DISABLED" }
      ]);
      expect(JSON.stringify(replies.slice(4))).not.toMatch(/Check (my new|the revised) draft/u);
      expect(issued).toHaveLength(7);
      expect(new Set(issued).size).toBe(7);
      expect(local.application.store.listQueueItems({ sessionId: untouched })).toEqual([]);
    });
  } finally { await remote?.close(); await local.close(); }
});

it("sends a bounded ordinary Pi handoff to another computer with its original source and no return grant", { timeout: 150_000 }, async () => {
  const replies: HistoryResult[] = [];
  const targets: string[] = [];
  const prompts: string[] = [];
  const message = "Inspect the draft on that computer.";
  const local = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content));
      const id = targets[replies.length];
      return id ? tool("send_to_session", { target_session_id: id, message }) : { kind: "text", text: "Read the result on its original computer." };
    } });
  let remote: RealPiSystemFixture | undefined;
  try {
    const target = remote = await RealPiSystemFixture.start({ workspaceTrusted: true, providerResponder: ({ request }) => {
      prompts.push(JSON.stringify(request.body["messages"]));
      return { kind: "text", text: "I left the result in this task." };
    } });
    await withPairedHistory(local, target, async (owner, writer, peer) => {
      const caller = await createTask(owner, "Sender"), untouched = await createTask(owner, sameTitle);
      const first = await createTask(writer, sameTitle), late = await createTask(writer, "Private late result");
      const q = (id: string) => peer.deviceId + "::" + id;
      targets.push(q("missing"), q(first), q(late), q(first));
      const controller = local.application.store, store = target.application.store;
      const peers = local.application.devicePeers!;
      const dispatch = peers.dispatch.bind(peers);
      const issued: string[] = [];
      vi.spyOn(peers, "dispatch").mockImplementation(async (authority, input) => {
        const reply = await dispatch(authority, input);
        if (input.capability === "task_control") {
          issued.push(input.requestId!);
          if (store.listQueueItems({ sessionId: late }).length) await setPeerAccess(owner, create(OperationMutationSchema, {
            payload: { case: "setDeviceControlTargetEnabled", value: { enabled: false, targetDeviceId: peer.deviceId } }
          }));
        }
        return reply;
      });
      await runHistoryPrompt(owner, caller, "Send the requests to my other computer and check the queue receipts.");
      expect(replies).toMatchObject([
        { ok: false, errorCode: "NOT_FOUND" },
        { ok: true, data: { target_session_id: q(first), target_device_id: peer.deviceId, target_title: sameTitle,
          reply_access: "remote_control_off", reply_access_note: expect.stringContaining("get_chat_history"),
          queued_message_id: store.listQueueItems({ sessionId: first })[0]?.id } },
        { ok: false, errorCode: "DELIVERY_UNKNOWN" },
        { ok: false, errorCode: "REMOTE_DISABLED" }
      ]);
      expect(issued).toHaveLength(5);
      expect(new Set(issued).size).toBe(5);
      expect(JSON.stringify(replies)).not.toContain("Private late result");
      expect(controller.listRuns({ sessionId: untouched })).toEqual([]);
      for (const id of [first, late]) {
        await waitFor(async () => store.listRuns({ sessionId: id }), rows => rows[0]?.descriptor.state === "completed", "the remote Pi turn", 35_000);
        expect(store.listRuns({ sessionId: id })).toHaveLength(1);
        const [item] = store.listQueueItems({ sessionId: id });
        expect(item!.body.text).toBe(message);
        expect(target.application.sessionHost.isOwnerRunInput(item!)).toBe(false);
        const op = store.getOperation(item!.operationId);
        expect(op.connectionId).toBeUndefined();
        expect(op.body).not.toHaveProperty("originSessionId");
        const taskMessageOrigin = { senderSessionId: caller, senderDeviceId: owner.deviceId, replyUnavailable: true };
        expect(op.body).toMatchObject({ taskMessageOrigin });
        const user = store.listEvents({ sessionId: id, messageCompleteOnly: true })
          .find(row => row.payload.type === "message_complete" && row.payload.role === "user");
        expect(user?.payload).toMatchObject({ taskMessageOrigin, acceptedInput: { text: message }, blocks: [{ kind: "text", text: message }] });
      }
      expect(prompts).toHaveLength(2);
      for (const prompt of prompts) expect(prompt).toContain("Leave the result in this task");
    });
  } finally { await Promise.all([local.close(), remote?.close()]); }
});

it("registers and allocates local projects from the approved Pi task without granting trust", { timeout: 120_000 }, async () => {
  const replies: { ok: boolean; data?: { projects?: { working_dir: string; trusted: boolean }[] } }[] = [];
  let directory = "";
  let origin: Awaited<ReturnType<typeof serveProjectGit>> | undefined;
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content));
      switch (replies.length) {
        case 0: return tool("create_project", { working_dir: directory, name: "Existing folder", icon: "text:EF:blue" });
        case 1: return tool("create_project", { name: "project" });
        case 2: return tool("create_project", { repository_url: origin!.url });
        case 3: return tool("list_projects", {});
        default: return { kind: "text", text: "The three projects are available for separate trust review." };
      }
    } });
  try {
    const root = await realpath(fixture.rootDirectory);
    directory = join(root, "project");
    const allocated = join(root, "project-2");
    const imported = join(root, "example");
    origin = await serveProjectGit(root);
    await mkdir(directory);
    const owner = authorizeDesktop(fixture, "Original owner");
    const caller = await createTask(owner, "Review project registration");
    const { store, workspaces } = fixture.application;
    const original = store.getSession(caller).descriptor;
    const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
      sendInputMutation(caller, BigInt(original.binding.generation), "Register this directory, allocate a new project with the same folder name and clone the selected repository.")));
    const answered = new Set<string>();
    for (const path of [directory, allocated, imported]) {
      const open = await waitFor(async () => store.listInteractions({ sessionId: caller, runId, status: "open" })[0],
        request => !!request && !answered.has(request.id), "the separate local registration approval", 35_000);
      expect(open!.payload).toMatchObject({ kind: "permission", toolName: "create_project", summary: expect.stringContaining(path) });
      if (path === directory) expect(open!.payload).toMatchObject({ summary: expect.stringContaining("text:EF:blue") });
      expect(store.listTargets().some(row => row.descriptor.workspaceRoot === path)).toBe(false);
      if (path !== directory) await expect(realpath(path)).rejects.toMatchObject({ code: "ENOENT" });
      if (path === imported) {
        expect(open!.payload).toMatchObject({ summary: expect.stringContaining(origin.url) });
        expect(origin.requests).toEqual([]);
      }
      answered.add(open!.id);
      expect((await submit(owner.clients.operation, owner.connectionId, resolvePermissionMutation({
        connectionId: owner.connectionId, generation: BigInt(open!.generation), interactionId: open!.id,
        decision: PermissionDecisionKind.ALLOW_ONCE }))).state).toBe(OperationState.SUCCEEDED);
    }
    await waitFor(() => owner.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED, "project registration results", 35_000);
    expect(replies).toMatchObject([
      { ok: true, data: { project_path: directory, device: "local" } },
      { ok: true, data: { project_path: allocated, device: "local" } },
      { ok: true, data: { project_path: imported, device: "local" } },
      { ok: true }
    ]);
    for (const path of [directory, allocated, imported]) {
      expect(await realpath(path)).toBe(path);
      expect(replies[3]!.data!.projects).toContainEqual(expect.objectContaining({ working_dir: path, trusted: false }));
      expect(workspaces.listRegistrations()).toContainEqual(expect.objectContaining({ root: path, trusted: false }));
      if (path === directory) {
        expect(store.listTargets().find(row => row.descriptor.workspaceRoot === path)?.metadata).toMatchObject({ projectIcon: "text:EF:blue" });
      }
    }
    expect(await readFile(join(imported, "version.txt"), "utf8")).toBe("second");
    expect(origin.requests).toContain("POST /example.git/git-upload-pack");
    expect(store.getSession(caller).descriptor).toMatchObject({ targetId: original.targetId, binding: original.binding });
  } finally { await origin?.close(); await fixture.close(); }
});

it("saves a project profile and its ordered roots through the current Pi owner and rereads the same project after a new turn",
  { timeout: 120_000 }, async () => {
    const replies: { ok: boolean; data?: { project?: { name: string | null } } }[] = [];
    let projectKey = "";
    let extra = "";
    const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
      providerResponder: ({ request }) => {
        const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
        if (last?.role === "tool") replies.push(JSON.parse(last.content));
        if (replies.length === 4 && last?.role === "tool") return { kind: "text", text: "The project is saved." };
        switch (replies.length) {
          case 0: case 3: case 4: return tool("get_project_info", { project_key: projectKey });
          case 1: return tool("update_project_info", { project_key: projectKey, field: "profile",
            value: { name: "Review project", icon: "text:RP:teal", directories: [{ path: extra, access: "write" }] } });
          case 2: return tool("update_project_info", { project_key: projectKey, field: "notificationsMuted", value: true });
          default: return { kind: "text", text: "The settings are still available." };
        }
      } });
    const refresh = vi.spyOn(PiBackendAdapter.prototype, "setExtraDirectories");
    try {
      const owner = authorizeDesktop(fixture, "Profile owner");
      const other = authorizeDesktop(fixture, "Different owner");
      const { store, sessionHost } = fixture.application;
      const caller = await createTask(owner, "Review project settings");
      const original = store.getSession(caller).descriptor;
      const target = store.getTarget(original.targetId).descriptor;
      projectKey = "local:" + target.workspaceRoot;
      extra = join(await realpath(fixture.rootDirectory), "project-extra");
      await mkdir(extra);
      const run = async (prompt: string) => queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
        sendInputMutation(caller, BigInt(original.binding.generation), prompt)));
      const first = await run("Review this project, set the requested name and icon, add the folder and mute completions.");
      const seen = new Set<string>();
      for (const index of [0, 1]) {
        const open = await waitFor(async () => store.listInteractions({ sessionId: caller, runId: first, status: "open" })[0],
          entry => !!entry && !seen.has(entry.id), "the separate profile approval " + index, 30_000);
        seen.add(open!.id);
        expect(open!.payload).toMatchObject({ kind: "permission", toolName: "update_project_info",
          summary: expect.stringContaining(index === 0 ? extra : target.workspaceRoot) });
        const decide = (client: PairedClient) => submit(client.clients.operation, client.connectionId, resolvePermissionMutation({
          connectionId: client.connectionId, generation: BigInt(open!.generation), interactionId: open!.id,
          decision: PermissionDecisionKind.ALLOW_ONCE }));
        await expect(decide(other)).rejects.toMatchObject({ code: Code.Unauthenticated });
        expect(store.getInteraction(open!.id).status).toBe("open");
        expect(sessionHost.extraDirectories.projectSnapshot(target.id).records).toHaveLength(index);
        expect(store.projectNotificationsMuted(target.id)).toBe(false);
        expect((await decide(owner)).state).toBe(OperationState.SUCCEEDED);
      }
      const complete = (runId: string) => waitFor(() => owner.clients.run.getRun({ runId }),
        result => result.run?.state === RunState.SUCCEEDED, "project profile completion", 30_000);
      await complete(first);
      expect(refresh.mock.calls.some(([roots, context]) => context.target.id === target.id &&
        roots.some(row => row.path === extra && row.access === "read_write"))).toBe(true);
      const saved = { ok: true, data: { project: { project_key: projectKey, main_directory: target.workspaceRoot, name: "Review project",
        icon: "text:RP:teal", notifications_muted: true, directories: [{ path: extra, access: "write" }] } } };
      expect(replies).toMatchObject([
        { ok: true, data: { project: { project_key: projectKey, settings_version: 9, directories: [], notifications_muted: false } } },
        { ok: true, data: { saved: true, replayed: false } }, { ok: true, data: { saved: true, replayed: false } }, saved
      ]);
      expect((await owner.clients.target.getTarget({ targetId: target.id })).target).toMatchObject({
        displayName: "Review project", projectIcon: "text:RP:teal", projectNotificationsMuted: true
      });
      await complete(await run("Check the saved project again."));
      expect(replies).toHaveLength(5);
      expect(replies[4]).toMatchObject(saved);
      expect(store.getSession(caller).descriptor).toMatchObject({ targetId: original.targetId, binding: original.binding });
    } finally { refresh.mockRestore(); await fixture.close(); }
  });

it.each(["configured", "registered"])("renames a project discovered by Pi only after each original owner decision without moving the active task (%s)",
  { timeout: 120_000 }, async mode => {
  const replies: { ok: boolean; data?: { projects?: { working_dir: string; alias: string | null }[] } }[] = [];
  const name = "Review workspace";
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content));
      switch (replies.length) {
        case 0: case 3: case 5: case 9: case 11: return tool("list_projects", {});
        case 1: case 2: case 10: return tool("rename_project", {
          working_dir: replies[0]?.data?.projects?.[0]?.working_dir, name: replies.length === 10 ? "" : name
        });
        case 4: case 7: return tool("remove_project", { working_dir: replies[0]?.data?.projects?.[0]?.working_dir });
        case 6: return tool("list_projects", { include_hidden: false });
        case 8: return tool("create_project", { working_dir: replies[0]?.data?.projects?.[0]?.working_dir });
        default: return { kind: "text", text: "The project is back to its folder name." };
      }
    } });
  try {
    const owner = authorizeDesktop(fixture, "Original owner"), other = authorizeDesktop(fixture, "Different owner");
    const { store, workspaces } = fixture.application;
    let targetId = "workspace-real-pi", workspaceId = targetId;
    if (mode === "registered") {
      const directory = join(await realpath(fixture.rootDirectory), "added-project");
      await mkdir(directory);
      const added = await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, {
        payload: { case: "createTarget", value: { backendId: "pi", displayName: "Added project",
          workspace: { kind: WorkspaceKind.USER_PROJECT, serverPath: directory } } } }));
      if (added.result?.payload.case !== "target") throw new Error("Missing registered workspace.");
      ({ workspaceId, targetId } = added.result.payload.value);
      expect(workspaceId).not.toBe(targetId);
      expect((await submit(owner.clients.operation, owner.connectionId, create(OperationMutationSchema, {
        payload: { case: "setWorkspaceTrust", value: { workspaceId, trusted: true } } }))).state).toBe(OperationState.SUCCEEDED);
    }
    const caller = await createTask(owner, "Review the project display name", targetId);
    const target = store.getTarget(targetId).descriptor;
    const original = store.getSession(caller).descriptor;
    const marker = join(target.workspaceRoot, "keep.txt");
    await writeFile(marker, "Original file");
    const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
      sendInputMutation(caller, BigInt(original.binding.generation), "Show this project. Ask before renaming, hiding, restoring or resetting it.")));
    const decisions = new Set<string>();
    for (const [index, toolName] of ["rename_project", "rename_project", "remove_project", "remove_project", "create_project", "rename_project"].entries()) {
      const { open } = await waitFor(async () => ({
        open: store.listInteractions({ sessionId: caller, runId, status: "open" })[0],
        state: store.getRun(runId).descriptor.state, replies
      }), row => !!row.open && !decisions.has(row.open.id) || row.replies.length === 12
        || ["failed", "completed", "cancelled"].includes(row.state), "a separate project approval " + index, 30_000);
      expect(open, "Missing project approval " + index).toBeDefined();
      expect(open!.payload).toMatchObject({ kind: "permission", toolName,
        summary: expect.stringContaining(target.workspaceRoot), choices: ["allow_once", "deny_once"] });
      decisions.add(open!.id);
      const answer = (device: PairedClient, decision: PermissionDecisionKind) => submit(device.clients.operation, device.connectionId,
        resolvePermissionMutation({ connectionId: device.connectionId, generation: BigInt(open!.generation), interactionId: open!.id, decision }));
      await expect(answer(other, PermissionDecisionKind.ALLOW_ONCE)).rejects.toMatchObject({ code: Code.Unauthenticated });
      expect(store.getInteraction(open!.id).status).toBe("open");
      expect((await owner.clients.target.getTarget({ targetId })).target?.displayName).toBe(index < 2 ? target.displayName : name);
      expect(store.getSession(caller).descriptor).toMatchObject({ targetId, archived: false, binding: original.binding });
      expect((await answer(owner, index ? PermissionDecisionKind.ALLOW_ONCE : PermissionDecisionKind.DENY_ONCE)).state).toBe(OperationState.SUCCEEDED);
    }
    await waitFor(() => owner.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED, "project rename results", 35_000);
    expect(replies).toMatchObject([
      { ok: true, data: { projects: { 0: { working_dir: target.workspaceRoot } } } },
      { ok: false, errorCode: "PERMISSION_DENIED" },
      { ok: true, data: { alias: name, working_dir: target.workspaceRoot, replayed: false } },
      { ok: true, data: { projects: { 0: { working_dir: target.workspaceRoot, alias: name } } } },
      { ok: true, data: { removed: true, working_dir: target.workspaceRoot } },
      { ok: true, data: { projects: { 0: { working_dir: target.workspaceRoot, alias: name, hidden: true } } } },
      { ok: true, data: { projects: expect.any(Array) } },
      { ok: true, data: { removed: true, working_dir: target.workspaceRoot } },
      { ok: true, data: { project_path: target.workspaceRoot, project_key: "local:" + target.workspaceRoot, device: "local" } },
      { ok: true, data: { projects: { 0: { working_dir: target.workspaceRoot, alias: name, hidden: false } } } },
      { ok: true, data: { alias: null, working_dir: target.workspaceRoot, replayed: false } },
      { ok: true, data: { projects: { 0: { working_dir: target.workspaceRoot, alias: null } } } }
    ]);
    expect(replies[6]!.data!.projects!.map(row => row.working_dir)).not.toContain(target.workspaceRoot);
    const displayName = basename(target.workspaceRoot);
    expect(store.getTarget(targetId).descriptor).toEqual({ ...target, displayName });
    expect(workspaces.listRegistrations().find(row => row.id === workspaceId)).toMatchObject({ displayName, root: target.workspaceRoot });
    expect(store.getSession(caller).descriptor).toMatchObject({ targetId, binding: original.binding });
    expect(await readFile(marker, "utf8")).toBe("Original file");
  } finally { await fixture.close(); }
});

it("confirms every local and paired Pi task deletion on the original device and never retries a lost reply", { timeout: 150_000 }, async () => {
  const replies: HistoryResult[] = [];
  const targets: string[] = [];
  const recoveries: Array<() => Promise<void>> = [];
  function recordDeletes(fixture: RealPiSystemFixture, client: PairedClient, expected: string[], retained: string[]) {
    const store = fixture.application.store;
    const cleanup = vi.spyOn(store, "prepareSessionLifecycleCleanup");
    return () => {
      const observed = cleanup.mock.calls.map(([{ sessionId, operationId }]) =>
        ({ sessionId, operationId, deletedAt: store.getSession(sessionId).descriptor.deletedAt }));
      expect(observed.map(item => item.sessionId)).toEqual(expected);
      expect(new Set(observed.map(item => item.operationId)).size).toBe(expected.length);
      for (const { deletedAt } of observed) expect(deletedAt).toBeDefined();
      recoveries.push(async () => {
        await fixture.close({ removeRoot: false });
        const cold = await RealPiSystemFixture.start({ rootDirectory: fixture.rootDirectory, persistedProviderPort: fixture.providerPort,
          workspaceTrusted: true, enableInternalServer: true });
        try {
          const restored = cold.application.store, { session } = cold.clients(client.authKey);
          const visible = await session.listSessions({ targetId: "workspace-real-pi" });
          expect(visible.sessions.map(row => row.sessionId)).toEqual(retained);
          for (const { sessionId, operationId, deletedAt } of observed) {
            expect(restored.getSession(sessionId).descriptor.deletedAt).toBe(deletedAt);
            expect((await session.getSession({ sessionId })).session?.state).toBe(SessionState.CLOSED);
            expect(restored.getOperation(operationId)).toMatchObject({ status: "completed", kind: "deleteSession" });
            expect(restored.findSessionLifecycleCleanup(operationId)).toMatchObject({ sessionId, disposition: "delete", state: "completed",
              deleteNativeSession: false, deleteArtifacts: false, closeCompleted: true });
            expect(restored.findPendingSessionLifecycleCleanup(sessionId)).toBeUndefined();
          }
          expect(restored.listInteractions({ status: "open" })).toEqual([]);
        } finally { await cold.close({ removeRoot: true }); }
      });
    };
  }
  const local = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content));
      const id = targets[replies.length];
      return id ? tool("delete_session", { session_id: id }) : { kind: "text", text: "Checked each result." };
    } });
  let remote: RealPiSystemFixture | undefined;
  try {
    const target = remote = await RealPiSystemFixture.start({ workspaceTrusted: true });
    await withPairedHistory(local, target, async (owner, writer, peer) => {
      const other = authorizeDesktop(local, "A different desktop");
      const caller = await createTask(owner, "Deletion controller"), here = await createTask(owner, sameTitle);
      const there = await createTask(writer, sameTitle), late = await createTask(writer, "Private late result");
      const q = (id: string) => peer.deviceId + "::" + id;
      targets.push(here, here, q(there), q(there), q(late));
      const localReceipt = recordDeletes(local, owner, [here], [caller]);
      const remoteReceipt = recordDeletes(target, writer, [there, late], []);
      const controller = local.application.store, store = target.application.store;
      const peers = local.application.devicePeers!;
      const dispatch = peers.dispatch.bind(peers);
      const issued: string[] = [];
      vi.spyOn(peers, "dispatch").mockImplementation(async (authority, input) => {
        const reply = await dispatch(authority, input);
        if (input.capability === "task_control") {
          issued.push(input.requestId!);
          if (store.getSession(late).descriptor.deletedAt !== undefined) await setPeerAccess(owner, create(OperationMutationSchema, {
            payload: { case: "setDeviceControlTargetEnabled", value: { enabled: false, targetDeviceId: peer.deviceId } }
          }));
        }
        return reply;
      });
      const task = await owner.clients.session.getSession({ sessionId: caller });
      const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
        sendInputMutation(caller, task.session!.nativeBinding!.runtimeGeneration, "Ask me separately before deleting each task.")));
      const answered = new Set<string>();
      for (const [index, id] of targets.entries()) {
        const open = await waitFor(async () => controller.listInteractions({ sessionId: caller, runId, status: "open" })[0],
          request => !!request && !answered.has(request.id), "an independent high-risk deletion permission for " + id, 35_000);
        expect(open!.payload).toMatchObject({ kind: "permission", toolName: "delete_session", risk: "high",
          summary: expect.stringContaining(id), choices: ["allow_once", "deny_once"] });
        answered.add(open!.id);
        const answer = (device: PairedClient, value: PermissionDecisionKind) => submit(device.clients.operation, device.connectionId,
          resolvePermissionMutation({ connectionId: device.connectionId, generation: BigInt(open!.generation), interactionId: open!.id, decision: value }));
        await expect(answer(other, PermissionDecisionKind.ALLOW_ONCE)).rejects.toMatchObject({ code: Code.Unauthenticated });
        expect(controller.getInteraction(open!.id).status).toBe("open");
        expect(controller.getSession(here).descriptor.deletedAt !== undefined).toBe(index >= 2);
        expect(store.getSession(there).descriptor.deletedAt !== undefined).toBe(index >= 4);
        expect(store.getSession(late).descriptor.deletedAt).toBeUndefined();
        expect(store.listInteractions({ status: "open" })).toHaveLength(0);
        const decision = index === 0 || index === 2 ? PermissionDecisionKind.DENY_ONCE : PermissionDecisionKind.ALLOW_ONCE;
        expect((await answer(owner, decision)).state).toBe(OperationState.SUCCEEDED);
      }
      await waitFor(() => owner.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED, "deletion results", 35_000);
      expect(replies).toMatchObject([
        { ok: false, errorCode: "PERMISSION_DENIED" }, { ok: true, data: { session_id: here, status: "deleted" } },
        { ok: false, errorCode: "PERMISSION_DENIED" }, { ok: true, data: { session_id: q(there), status: "deleted" } },
        { ok: false, errorCode: "REMOTE_RESULT_UNKNOWN" }
      ]);
      expect(JSON.stringify(replies)).not.toContain("Private late result");
      expect(issued).toHaveLength(5);
      expect(new Set(issued).size).toBe(5);
      expect(store.getSession(late).descriptor.deletedAt).toBeDefined();
      expect(controller.getSession(caller).descriptor.deletedAt).toBeUndefined();
      localReceipt();
      remoteReceipt();
    });
    expect(recoveries).toHaveLength(2);
    for (const verify of recoveries) await verify();
  } finally { await Promise.all([local.close(), remote?.close()]); }
});

it("binds real Pi settings changes and resets to separate original device approvals, even in bypass mode", { timeout: 120_000 }, async () => {
  type Reply = { ok: boolean; data?: { revision?: string; value?: { maximumTurns?: number | null } } };
  const replies: Reply[] = [];
  const section = "goal-defaults";
  const fixture = await RealPiSystemFixture.start({
    workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content) as Reply);
      switch (replies.length) {
        case 0: case 3: case 5: return tool("get_app_settings", { section });
        case 1: case 2: return tool("update_app_settings", { section, expectedRevision: replies[0]?.data?.revision, patch: { maximumTurns: 44 } });
        case 4: return tool("reset_app_settings", { section, expectedRevision: replies[3]?.data?.revision });
        default: return { kind: "text", text: "The settings checks are complete." };
      }
    }
  });
  try {
    const owner = authorizeDesktop(fixture, "Original device"), other = authorizeDesktop(fixture, "Another device");
    const caller = await createTask(owner, "Review task settings");
    const task = await owner.clients.session.getSession({ sessionId: caller });
    const { store, runtimeGovernance } = fixture.application;
    const initial = runtimeGovernance!.goalSnapshot();
    const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
      sendInputMutation(caller, task.session!.nativeBinding!.runtimeGeneration, "Review the goal limit with me, then reset it.")));
    const answered = new Set<string>();
    for (const [index, name] of ["update_app_settings", "update_app_settings", "reset_app_settings"].entries()) {
      const open = await waitFor(async () => store.listInteractions({ sessionId: caller, runId, status: "open" })[0],
        request => !!request && !answered.has(request.id) || replies.length === 6, "an independent approval for " + name, 30_000);
      expect(open, JSON.stringify(replies)).toBeDefined();
      expect(open!.payload).toMatchObject({ kind: "permission", toolName: name, risk: "high",
        summary: expect.stringContaining('"maximumTurns":44'), choices: ["allow_once", "deny_once"] });
      answered.add(open!.id);
      const answer = (device: PairedClient, value: PermissionDecisionKind) => submit(device.clients.operation, device.connectionId,
        resolvePermissionMutation({ connectionId: device.connectionId, generation: BigInt(open!.generation), interactionId: open!.id, decision: value }));
      await expect(answer(other, PermissionDecisionKind.ALLOW_ONCE)).rejects.toMatchObject({ code: Code.Unauthenticated });
      expect(store.getInteraction(open!.id).status).toBe("open");
      if (index < 2) expect(runtimeGovernance!.goalSnapshot()).toEqual(initial);
      else expect(runtimeGovernance!.goalSnapshot().value.maximumTurns).toBe(44);
      expect((await answer(owner, index === 0 ? PermissionDecisionKind.DENY_ONCE : PermissionDecisionKind.ALLOW_ONCE)).state).toBe(OperationState.SUCCEEDED);
    }
    await waitFor(() => owner.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED, "setting readback", 30_000);
    const current = runtimeGovernance!.goalSnapshot();
    expect(current.value).toEqual(initial.value);
    expect(current.revision).toBeGreaterThan(initial.revision);
    expect(replies).toMatchObject([
      { ok: true, data: { revision: String(initial.revision), value: initial.value } },
      { ok: false, errorCode: "PERMISSION_DENIED" },
      { ok: true, data: { approved: true, value: { maximumTurns: 44 }, revision: replies[3]?.data?.revision } },
      { ok: true, data: { overrides: { maximumTurns: 44 }, value: { maximumTurns: 44 } } },
      { ok: true, data: { approved: true, value: initial.value, revision: String(current.revision) } },
      { ok: true, data: { value: initial.value, revision: String(current.revision), overrides: {} } }
    ]);
  } finally { await fixture.close(); }
});

it("restores the original Pi threshold after restart and projects each approved helper edit once into the running task", { timeout: 120_000 }, async () => {
  const section = "piCompaction", piSettings = { compaction: { enabled: true, thresholdPercent: 87 } };
  const replies: { ok: boolean; data?: { revision?: string } }[] = [];
  let fixture = await RealPiSystemFixture.start({ piSettings, workspaceTrusted: true });
  try {
    const first = authorizeDesktop(fixture, "Initial settings owner");
    const configured = await submit(first.clients.operation, first.connectionId, create(OperationMutationSchema, {
      payload: { case: "updatePiSettings", value: { patch: { backendId: "pi", autoCompactionThresholdPercent: 68, autoRetry: false } } }
    }));
    expect(configured.state).toBe(OperationState.SUCCEEDED);
    await fixture.close({ removeRoot: false });
    fixture = await RealPiSystemFixture.start({
      rootDirectory: fixture.rootDirectory, persistedProviderPort: fixture.providerPort, workspaceTrusted: true, enableInternalServer: true, piSettings,
      providerResponder: ({ request }) => {
        const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
        if (last?.role === "tool") replies.push(JSON.parse(last.content));
        if (replies.length === 0 || replies.length === 2 || replies.length === 4) return tool("get_app_settings", { section });
        if (replies.length === 1) return tool("update_app_settings", { section, expectedRevision: replies[0]?.data?.revision, patch: { piAutoCompactPct: 71 } });
        if (replies.length === 3) return tool("reset_app_settings", { section, expectedRevision: replies[2]?.data?.revision });
        return { kind: "text", text: "The updated Pi settings have been read back." };
      }
    });
    const owner = authorizeDesktop(fixture, "Original Pi settings owner");
    const read = async () => (await owner.clients.settings.getSettings({})).settings?.pi.find(row => row.backendId === "pi");
    expect(await read()).toMatchObject({ autoCompactionThresholdPercent: 68, autoCompactionThresholdCustomized: true, autoRetry: false });
    const adapter = fixture.application.adapters.find((item): item is PiBackendAdapter => item instanceof PiBackendAdapter)!;
    const applied = vi.spyOn(adapter, "setAutoCompactionThreshold");
    const caller = await createTask(owner, "Review Pi settings"), { store } = fixture.application;
    const task = await owner.clients.session.getSession({ sessionId: caller });
    const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
      sendInputMutation(caller, task.session!.nativeBinding!.runtimeGeneration, "Set the Pi threshold to 71, verify, then reset it.")));
    const answered = new Set<string>();
    for (const [index, name] of ["update_app_settings", "reset_app_settings"].entries()) {
      const observed = await waitFor(async () => ({
        approvalId: store.listInteractions({ sessionId: caller, runId, status: "open" })[0]?.id,
        calls: fixture.providerRequests.length, replies: replies.map(item => item.ok), projected: applied.mock.calls.map(([pct]) => pct)
      }), row => !!row.approvalId && !answered.has(row.approvalId) || replies.length >= 5,
      "a fresh Pi settings approval for " + name, 30_000);
      expect(observed.approvalId, JSON.stringify(observed)).toBeDefined();
      const approval = store.getInteraction(observed.approvalId!);
      answered.add(approval.id);
      const before = store.findSetting<{ autoCompactionThresholdPercent: number; autoRetry: boolean }>(
        "service", "orchestrator", "settings.pi.pi")?.value;
      expect((await submit(owner.clients.operation, owner.connectionId, resolvePermissionMutation({
        connectionId: owner.connectionId, generation: BigInt(approval.generation), interactionId: approval.id, decision: PermissionDecisionKind.ALLOW_ONCE
      }))).state).toBe(OperationState.SUCCEEDED);
      expect(before).toMatchObject({ autoCompactionThresholdPercent: index ? 71 : 68, autoRetry: false });
      expect(approval.payload).toMatchObject({ kind: "permission", toolName: name, risk: "high",
        summary: expect.stringContaining('"piAutoCompactPct":' + (index ? "87" : "71")) });
    }
    await waitFor(() => owner.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED, "Pi settings readback", 30_000);
    expect(replies).toMatchObject([
      { ok: true, data: { value: { piAutoCompactPct: 68 }, defaults: { piAutoCompactPct: 87 } } },
      { ok: true, data: { approved: true, liveProjection: "applied", value: { piAutoCompactPct: 71 } } },
      { ok: true, data: { overrides: { piAutoCompactPct: 71 }, revision: replies[1]?.data?.revision } },
      { ok: true, data: { approved: true, liveProjection: "applied", value: { piAutoCompactPct: 87 } } },
      { ok: true, data: { value: { piAutoCompactPct: 87 }, revision: replies[3]?.data?.revision, overrides: {} } }
    ]);
    expect(applied.mock.calls.map(([pct, context]) => [pct, context.sessionId])).toEqual([[71, caller], [87, caller]]);
    expect(await read()).toMatchObject({ autoCompactionThresholdPercent: 87, autoCompactionThresholdCustomized: false, autoRetry: false });
  } finally { await fixture.close({ removeRoot: true }); }
});

it("follows a real Pi helper search to the exact operation schema without performing the suggested action", { timeout: 90_000 }, async () => {
  type Instruction = { server: string; tool: string; args: Record<string, unknown> };
  type Reply = { ok: boolean; data?: { items?: { key: string; next: Instruction }[];
    docs?: { capabilityId: string }[];
    capabilities?: { server?: string; capabilityId?: string }[]; categories?: { name: string }[]; tools?: { name: string }[];
    control?: { operations: { name: string; describe?: Instruction }[] } } };
  const replies: Reply[] = [];
  const fixture = await RealPiSystemFixture.start({
    workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content) as Reply);
      const lookup = (args: Record<string, unknown> = {}) => ({ server: "joko_session_helper", tool: "call_tool",
        args: { name: "get_capabilities", args: { scope: "runtime", ...args } } });
      const server = replies[3]?.data?.capabilities?.find(item => item.server === "joko_session_helper")?.server;
      const category = replies[4]?.data?.categories?.find(item => item.name === "control")?.name;
      const toolName = replies[5]?.data?.tools?.find(item => item.name === "pin_sessions")?.name;
      const guide = replies[7]?.data?.docs?.find(item => item.capabilityId === "general")?.capabilityId;
      const product = replies[9]?.data?.capabilities?.find(item => item.capabilityId === "about-joko")?.capabilityId;
      const next = replies.length === 0 ? { server: "joko_session_helper", tool: "list_tools", args: { query: "请帮我置顶任务" } }
        : replies.length === 1 ? replies[0]?.data?.items?.[0]?.next
        : replies.length === 2 ? replies[1]?.data?.control?.operations.find(op => op.name === "pin_sessions")?.describe
        : replies.length === 3 ? lookup()
        : replies.length === 4 && server ? lookup({ server })
        : replies.length === 5 && server && category ? lookup({ server, category, toolQuery: "pin_sessions" })
        : replies.length === 6 && server && toolName ? lookup({ server, toolName })
        : replies.length === 7 ? lookup({ scope: "help" })
        : replies.length === 8 && guide ? lookup({ scope: "help", capabilityId: guide })
        : replies.length === 9 ? lookup({ scope: "product" })
        : replies.length === 10 && product ? lookup({ scope: "product", capabilityId: product }) : undefined;
      if (next?.server === "joko_session_helper" && (next.tool === "list_tools" ||
        (next.tool === "call_tool" && next.args["name"] === "get_capabilities"))) {
        return { kind: "tool", name: `mcp__${next.server}__${next.tool}`, arguments: next.args, callId: `discover-${randomUUID()}` };
      }
      return { kind: "text", text: "The read-only lookup is complete." };
    }
  });
  try {
    const owner = authorizeDesktop(fixture, "Tool discovery owner");
    const id = await createTask(owner, "Inspect pinning without pinning");
    const task = await owner.clients.session.getSession({ sessionId: id });
    const generation = task.session?.nativeBinding?.runtimeGeneration;
    if (generation === undefined) throw new Error("Missing Pi runtime generation.");
    expect((await submit(owner.clients.operation, owner.connectionId,
      sendInputMutation(id, generation, "Which arguments pin a task? Only look them up."))).state).toBe(OperationState.SUCCEEDED);
    await waitFor(async () => replies.length, count => count >= 1, "the real helper search", 30_000);
    expect(replies[0]?.data?.items?.[0]).toMatchObject({ key: "[REDACTED]", capabilityId: "tasks.organization", availability: "available" });
    expect(replies[0]?.data?.items?.[0]?.next).toEqual({ server: "joko_session_helper", tool: "list_tools", args: { capabilityId: "tasks.organization" } });
    await waitFor(async () => replies.length, count => count >= 2, "the requested control", 30_000);
    expect(replies[1]).toMatchObject({ ok: true, data: { control: { key: "[REDACTED]", capabilityId: "tasks.organization" } } });
    expect(replies[1]?.data?.control?.operations.find(op => op.name === "pin_sessions")?.describe).toEqual({
      server: "joko_session_helper", tool: "call_tool",
      args: { name: "get_capabilities", args: { scope: "control", capabilityId: "tasks.organization", operation: "pin_sessions" } }
    });
    await waitFor(async () => replies.length, count => count >= 3, "the exact operation schema", 30_000);
    expect(replies[2]).toMatchObject({ ok: true, data: { control: { operations: [{
      name: "pin_sessions", schemaComplete: true, read_only: false,
      inputSchema: { required: ["session_ids"], properties: { session_ids: { type: "array", minItems: 1, maxItems: 50 } } }
    }] } } });
    await waitFor(async () => replies.length, count => count >= 7, "the current grant's exact tool schema", 30_000);
    expect(replies[3]).toMatchObject({ ok: true, data: { agent: "pi", capabilities: expect.arrayContaining([
      expect.objectContaining({ server: "joko_session_helper", source: "builtin", status: "registered" })]) } });
    expect(replies[4]).toMatchObject({ ok: true, data: { categories: expect.arrayContaining([expect.objectContaining({ name: "control" })]) } });
    expect(replies[5]).toMatchObject({ ok: true, data: { tools: [{ name: "pin_sessions" }, { name: "unpin_sessions" }], nextOffset: null } });
    expect(replies[6]).toMatchObject({ ok: true, data: { tool: {
      name: "pin_sessions", entryTool: "call_tool", schemaComplete: true, read_only: false,
      inputSchema: { required: ["session_ids"], properties: { session_ids: { type: "array", minItems: 1, maxItems: 50 } } }
    } } });
    await waitFor(async () => replies.length, count => count >= 9, "the selected interface guide", 30_000);
    expect(replies[7]).toMatchObject({ ok: true, data: { docs: expect.arrayContaining([
      expect.objectContaining({ key: "[REDACTED]", capabilityId: "general", summary: expect.any(String) })]) } });
    expect(replies[8]).toMatchObject({ ok: true, data: { doc: { key: "[REDACTED]", capabilityId: "general",
      content: expect.stringContaining("Settings > General") } } });
    await waitFor(async () => replies.length, count => count === 11, "the selected product topic", 30_000);
    expect(replies[9]).toMatchObject({ ok: true, data: { capabilities: expect.arrayContaining([
      expect.objectContaining({ key: "[REDACTED]", capabilityId: "about-joko", oneLiner: expect.any(String) }),
      expect.objectContaining({ capabilityId: "backend-capabilities" }),
      expect.objectContaining({ capabilityId: "remote-and-mobile" })
    ]) } });
    expect(replies[10]).toMatchObject({ ok: true, data: { capability: { key: "[REDACTED]", capabilityId: "about-joko",
      detail: expect.stringMatching(/Joko.*Settings > About/u) } } });
    expect((await owner.clients.session.getSession({ sessionId: id })).session?.pinned).toBe(false);
  } finally { await fixture.close(); }
});

it.each(["direct", "group", "catalog"] as const)("creates one real Pi task from a discovered %s option and binds its first input", { timeout: 120_000 }, async mode => {
  const replies: { ok: boolean; data?: {
    tool?: { create_options?: { choices: { select: Record<string, string> }[] } };
    choices?: { select: Record<string, string> }[];
    target_session_id?: string; queued_message_id?: string;
  } }[] = [];
  const groupId = "review-routes";
  let selected: Record<string, string> | undefined;
  const fixture = await RealPiSystemFixture.start({
    workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content));
      else if (replies.length) return { kind: "text", text: "The selected source answered the delegated task." };
      if (!replies.length && mode === "catalog") return tool("list_available_models", { query: REAL_PI_MODEL_ID, agent: "pi", days: 7 });
      if (!replies.length) return { kind: "tool", name: "mcp__joko_session_helper__list_tools",
        arguments: { name: "send_to_session" }, callId: `options-${randomUUID()}` };
      if (replies.length === 1) {
        const choices = mode === "catalog" ? replies[0]?.data?.choices : replies[0]?.data?.tool?.create_options?.choices;
        selected = choices?.find(({ select }) => mode === "group"
          ? select["model_group"] === groupId : select["provider_id"] === REAL_PI_PROVIDER_ID && select["model"] === REAL_PI_MODEL_ID)?.select;
        if (selected) return tool("send_to_session", { ...selected, message: "Verify my delegated work.", title: "Delegated work" });
      }
      return { kind: "text", text: "Discovery is complete." };
    }
  });
  try {
    const owner = authorizeDesktop(fixture, "Model selection owner");
    const id = await createTask(owner, "Select a task model");
    const { providerGroups, store } = fixture.application;
    const groups = providerGroups!.taskModels;
    const options = groups.list();
    const source = options.sources.find(item => item.available && item.source?.backendId === "pi"
      && item.source.providerId === REAL_PI_PROVIDER_ID && item.source.modelId === REAL_PI_MODEL_ID)?.source;
    if (!source) throw new Error("Missing Pi group source.");
    groups.save(options.config?.revision ?? 0n, [create(TaskModelGroupSchema, {
      groupId, name: "Review", strategy: TaskModelGroupStrategy.ORDERED, candidates: [{ source }]
    })]);
    const generation = (await owner.clients.session.getSession({ sessionId: id })).session?.nativeBinding?.runtimeGeneration;
    if (generation === undefined) throw new Error("Missing Pi runtime generation.");
    expect((await submit(owner.clients.operation, owner.connectionId,
      sendInputMutation(id, generation, "Start a delegated task using a listed creation option."))).state).toBe(OperationState.SUCCEEDED);
    await waitFor(async () => replies.length, count => count > 0, "the current real model options", 30_000);
    const location = { device: "local", provider_device_id: "local" };
    expect(replies[0]).toMatchObject({ ok: true, data: mode === "catalog"
      ? { ...location, query: REAL_PI_MODEL_ID, activity: { days: 7 }, members: expect.any(Object), sources: expect.any(Object) }
      : { tool: { create_options: location } } });
    expect(selected).toEqual(mode === "group" ? { model_group: groupId }
      : { agent_kind: "pi", provider_device_id: "local", provider_id: REAL_PI_PROVIDER_ID, model: REAL_PI_MODEL_ID });
    await waitFor(async () => replies.length, count => count === 2, "the admitted task receipt", 30_000);
    expect(replies[1]).toMatchObject({ ok: true, data: { agent_kind: "pi", model: REAL_PI_MODEL_ID, provider_id: REAL_PI_PROVIDER_ID,
      wake_kind: "created", ...(mode === "group" ? { model_group: groupId } : {}) } });
    const child = replies[1]!.data!.target_session_id!;
    expect(child).not.toBe(id);
    const queued = store.getQueueItem(replies[1]!.data!.queued_message_id!);
    expect(queued.sessionId).toBe(child);
    await waitFor(() => owner.clients.run.getRun({ runId: queued.runId }), result => result.run?.state === RunState.SUCCEEDED,
      "the selected source's first task reply", 30_000);
    expect(store.getSession(child).descriptor).toMatchObject({ targetId: "workspace-real-pi", backendId: "pi",
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, title: "Delegated work" });
    expect(store.listRuns({ sessionId: child })).toHaveLength(1);
    expect(groups.binding(child)?.groupId).toBe(mode === "group" ? groupId : undefined);
  } finally { await fixture.close(); }
});

it("pages the saved teammate and its original task from a separate Pi owner task", { timeout: 90_000 }, async () => {
  const replies: HistoryResult[] = [];
  let partnerId = "";
  const fixture = await RealPiSystemFixture.start({
    workspaceTrusted: true, enableInternalServer: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content) as HistoryResult);
      if (last?.role !== "tool" && replies.length) return { kind: "text", text: "The delegated review is complete." };
      if (!replies.length) return tool("list_teammates", {});
      if (replies.length === 1) return tool("list_teammates", { teammate_id: partnerId });
      if (replies.length === 2) return tool("list_sessions", { teammate_id: partnerId, time_field: "activity", source: "bot" });
      if (replies.length === 3) return tool("send_to_session", { title: "Delegated review", message: "Review this source." });
      if (replies.length === 4) return tool("list_dispatched_tasks", {});
      return { kind: "text", text: "The original teammate task was found." };
    }
  });
  try {
    const owner = authorizeDesktop(fixture, "Directory owner");
    const directory = await owner.clients.partner.getPartnerDirectory({});
    const profile = (await owner.clients.partner.createPartner({ requestId: randomUUID(), expectedDirectoryRevision: directory.directory!.revision,
      draft: create(PartnerDraftSchema, { displayName: "History reviewer", avatar: { value: { case: "presetId", value: "mint-crane" } },
        identitySource: "Review changes in your own home.", templateId: "general", usesDirectoryDefaults: false,
        capabilities: { modelChain: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, fastMode: false }],
          permissionMode: PermissionMode.AUTO, planMode: false } }) })).partner!;
    partnerId = profile.partnerId;
    const canonical = profile.canonicalSessionId;
    expect(canonical).toBeTruthy();
    const id = await createTask(owner, "Review task ownership");
    const task = await owner.clients.session.getSession({ sessionId: id });
    const generation = task.session?.nativeBinding?.runtimeGeneration;
    if (generation === undefined) throw new Error("Missing Pi runtime generation.");
    expect((await submit(owner.clients.operation, owner.connectionId,
      sendInputMutation(id, generation, "Find the reviewer's original task."))).state).toBe(OperationState.SUCCEEDED);
    await waitFor(async () => replies.length, count => count === 5, "the owner directory, original relationships and admitted dispatch", 30_000);
    expect(replies[0]).toMatchObject({ ok: true, data: { teammates: expect.arrayContaining([
      expect.objectContaining({ id: partnerId, name: "History reviewer" })
    ]) } });
    expect(replies[1]).toMatchObject({ ok: true, data: { teammateId: partnerId, relationships: expect.arrayContaining([
      expect.objectContaining({ sessionId: canonical, role: "canonical" })
    ]) } });
    expect(replies[2]).toMatchObject({ ok: true, data: { sessions: expect.arrayContaining([
      expect.objectContaining({ id: canonical, source: "bot", companion: { id: partnerId, role: "canonical", name: "History reviewer" } })
    ]) } });
    expect(JSON.stringify(replies)).not.toContain("Review changes in your own home.");
    expect(replies[3]).toMatchObject({ ok: true, data: { wake_kind: "created", target_session_id: expect.any(String) } });
    const child = (replies[3]!.data as { target_session_id: string }).target_session_id;
    expect(replies[4]).toMatchObject({ ok: true, data: { total: 1, tasks: [{ session_id: child }] } });
  } finally { await fixture.close(); }
});

it("reads one local managed message and opens only the requesting Pi owner's task through its existing sharing host", { timeout: 90_000 }, async () => {
  const replies: HistoryResult[] = [];
  let source = "";
  const eventId = randomUUID();
  const fixture = await RealPiSystemFixture.start({
    workspaceTrusted: true, enableInternalServer: true, taskSharing: true,
    providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content) as HistoryResult);
      if (!replies.length) return tool("read_session_attachment", { session_id: source, message_id: eventId, attachment_index: 0, offset: 1, length: 3 });
      if (replies.length === 1 || replies.length === 3) return tool("get_shared_task_state", {});
      if (replies.length === 2) return tool("create_shared_task_invitation", {});
      return { kind: "text", text: "The owner's invitation was created." };
    }
  });
  try {
    const owner = authorizeDesktop(fixture, "Sharing owner");
    source = await createTask(owner, "Original file");
    const { store, artifacts } = fixture.application;
    const task = store.getSession(source).descriptor;
    const row = await artifacts.ingestBytes(Buffer.from("report"), { mimeType: "text/plain", fileName: "report.txt" });
    const blob = store.putArtifact({ ...store.getArtifact(row.id).blob, id: randomUUID(), sessionId: source, storageKey: row.storagePath }).blob;
    store.appendEvent({ id: eventId, backendId: task.backendId, targetId: task.targetId, sessionId: source, generation: task.binding.generation,
      emittedAt: task.createdAt + 1, traceId: "managed-file", payload: { type: "message_complete", role: "assistant",
        blocks: [{ kind: "artifact", blob, label: "report.txt" }] } });
    const id = await createTask(owner, "Sharing target");
    const generation = (await owner.clients.session.getSession({ sessionId: id })).session?.nativeBinding?.runtimeGeneration;
    if (generation === undefined) throw new Error("Missing Pi runtime generation.");
    expect((await submit(owner.clients.operation, owner.connectionId,
      sendInputMutation(id, generation, "Read the report and create an invitation to this task."))).state).toBe(OperationState.SUCCEEDED);
    await waitFor(async () => replies.length, count => count === 4, "the current owner's sharing and media replies", 30_000);
    expect(replies[0]).toMatchObject({ ok: true, data: { offset: 1, nextOffset: 4, base64: Buffer.from("epo").toString("base64"), sha256: blob.sha256 } });
    expect(replies[1]).toMatchObject({ ok: true, data: { sessionId: id, available: true, sharedTaskId: null } });
    const receipt = replies[2]?.data as { invitationLink?: string; sharedTaskId?: string } | undefined;
    expect(Boolean(replies[2]?.ok && receipt?.invitationLink)).toBe(true);
    const parsed = parseTaskShareInvitation(receipt!.invitationLink!);
    expect(parsed.shareId).toBe(receipt?.sharedTaskId);
    expect(replies[3]).toMatchObject({ ok: true, data: { sessionId: id, available: true, sharedTaskId: parsed.shareId } });
    const events = store.listEvents({ sessionId: id, limit: 500 });
    expect(events.some(event => event.payload.type === "tool_result")).toBe(true);
    expect(events.some(event => JSON.stringify(event.payload).includes(parsed.inviteSecret))).toBe(false);
  } finally { await fixture.close(); }
});

function tool(name: string, args: Record<string, unknown>): RealPiProviderReply {
  return { kind: "tool", name: "mcp__joko_session_helper__call_tool", arguments: { name, args }, callId: `history-${randomUUID()}` };
}

function authorizeDesktop(fixture: RealPiSystemFixture, name: string): PairedClient & { hostKey: string; name: string } {
  const hostKey = randomBytes(32).toString("base64url");
  const { connection, authKey } = fixture.application.connections.issueTrustedDesktopConnection({
    desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(), desktopHostAuthKey: hostKey,
    defaultDeviceName: name, platform: process.platform, appVersion: "0.1.0"
  });
  fixture.application.connections.confirmTrustedDesktopConnection(connection.id, authKey);
  return { name, authKey, hostKey, connectionId: connection.id, deviceId: connection.deviceId, clients: fixture.clients(authKey) };
}

async function setPeerAccess(owner: PairedClient, mutation: Parameters<typeof submit>[2]): Promise<void> {
  expect((await submit(owner.clients.operation, owner.connectionId, mutation)).state).toBe(OperationState.SUCCEEDED);
}

async function authorizePeer(controller: PairedClient, peer: PairedClient): Promise<void> {
  await setPeerAccess(controller, create(OperationMutationSchema, { payload: { case: "setDeviceControlTargetEnabled", value: { enabled: true, targetDeviceId: peer.deviceId } } }));
  await setPeerAccess(peer, create(OperationMutationSchema, { payload: { case: "setDeviceRemoteControlEnabled", value: { enabled: true } } }));
  await setPeerAccess(peer, create(OperationMutationSchema, { payload: { case: "setDeviceControllerAllowed", value: { controllerDeviceId: controller.deviceId, allowed: true } } }));
}

async function createTask(owner: PairedClient, displayName: string, targetId = "workspace-real-pi"): Promise<string> {
  const receipt = await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
    backendId: "pi", targetId, displayName, providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID,
    permissionMode: PermissionMode.BYPASS_PERMISSIONS
  }));
  expect(receipt.state).toBe(OperationState.SUCCEEDED);
  return sessionIdFrom(receipt);
}

function seedHistory(fixture: RealPiSystemFixture, sessionId: string, rows: readonly string[]): void {
  const store = fixture.application.store;
  const task = store.getSession(sessionId).descriptor;
  for (const [index, text] of rows.entries()) {
    const id = randomUUID();
    store.appendEvent({ id, backendId: task.backendId, targetId: task.targetId, sessionId, generation: task.binding.generation,
      emittedAt: task.createdAt + index, traceId: `history-fixture:${id}`,
      payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text }] } });
  }
}

function startRoute(fixture: RealPiSystemFixture, peer: PairedClient & { hostKey?: string }, kind: DeviceKind.DESKTOP | DeviceKind.SERVICE,
  signal: AbortSignal, delegate?: DevicePeerNativeAgentPort): Promise<void> {
  return runNodeDevicePeerAgentRoute({
    connection: { credentialId: peer.connectionId, deviceId: peer.deviceId, serverId: fixture.application.serverId, origin: fixture.baseUrl, expectedDeviceKind: kind },
    executor: new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(fixture.rootDirectory, `${peer.deviceId}-recent.json`), nativeAgents: delegate }),
    signal, readDefaultDeviceName: () => fixture.application.store.getDevice(peer.deviceId).name,
    readAuthKey: async id => id === peer.connectionId ? peer.authKey : undefined,
    readRouteAuthorization: async id => id === peer.connectionId ? peer.hostKey : undefined,
    isAuthorityCurrent: candidate => !signal.aborted && candidate.credentialId === peer.connectionId && candidate.deviceId === peer.deviceId
  });
}

async function openHistoryDelegate(fixture: RealPiSystemFixture, desktop: PairedClient & { hostKey: string }, afterRead: (bytes: Uint8Array) => Promise<void>): Promise<DevicePeerNativeAgentPort> {
  const client = createClient(DesktopHostedAgentService, createConnectTransport({ baseUrl: fixture.baseUrl, httpVersion: "1.1", useBinaryFormat: true }));
  const headers = { authorization: `Bearer ${desktop.authKey}`, [DESKTOP_HOST_AUTHORIZATION_HEADER]: `Bearer ${desktop.hostKey}` };
  const { delegateId, supportsHistoryRead } = await client.openDesktopHostedAgentDelegate({ format: 1, routeInstanceId: randomUUID() }, { headers });
  expect(supportsHistoryRead).toBe(true);
  return {
    supportsHistoryRead,
    async invoke(method, requestBytes, signal, principal) {
      const { responseBytes } = await client.invokeDesktopHostedAgentDelegate({
        format: 1, delegateId, method, requestBytes, controllerDeviceId: principal.controllerDeviceId
      }, { headers, signal });
      if (method === HostedAgentPeerMethod.HISTORY_QUERY) await afterRead(responseBytes);
      return responseBytes;
    },
    async retire() { await client.closeDesktopHostedAgentDelegate({ format: 1, delegateId }, { headers }); }
  };
}
