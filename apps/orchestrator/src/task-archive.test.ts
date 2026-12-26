import { join } from "node:path";
import { tmpdir } from "node:os";
import { create } from "@bufbuild/protobuf";
import { createClient, createRouterTransport, Code } from "@connectrpc/connect";
import { TaskActivityService, ControlTaskArchiveRequestSchema } from "@joko/contracts";
import { OperationalStore, TaskShareStore } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { expect, it, onTestFinished, vi } from "vitest";
import type { OrchestratorApplication } from "./application.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { ConnectionManager } from "./connection-manager.js";
import { createConnectServices } from "./connect-services.js";
import { SessionHost } from "./session-host.js";
import { TaskArchiveManager } from "./task-archive.js";
import { makeTestDirectory } from "./test-paths.js";

const DAY = 86_400_000;
const ready = { ready: true, draftSessionIds: [] };

async function fixture() {
  const directory = await makeTestDirectory(join(tmpdir(), "joko-archive-"));
  const adapter = new FakeBackendAdapter(PI_LIKE_PROFILE);
  const time = { now: Date.now() };
  const now = () => time.now;
  const store = new OperationalStore(join(directory, "store.db"), { now });
  const artifacts = new ArtifactStore({ rootDirectory: join(directory, "artifacts"),
    repository: new OperationalArtifactRepository(store), ingestRoots: [directory] });
  await artifacts.initialize();
  const host = new SessionHost(store, artifacts, [adapter]);
  await host.initialize();
  await host.registerTarget({ id: "target", backendId: adapter.id, displayName: "Workspace", workspaceRoot: directory, managed: false, trusted: true });
  const connections = new ConnectionManager(store, { now });
  const challenge = connections.issuePairing("owner", { id: "owner", defaultName: "Owner", kind: "web" });
  const who = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "owner" });
  const activity = connections.taskActivity;
  const warnings: unknown[] = [];
  const archive = new TaskArchiveManager({ store, host, activity, now, hasTerminal: id => id === "terminal",
    activePartner: id => id === "partner", warn: error => warnings.push(error) });
  const application = { config: { publicOrigin: "http://127.0.0.1:4318" }, store, connections, taskArchive: archive,
    artifacts, blobTransfers: {}, artifactRepository: {}, workspaces: {}, sessionHost: host, scheduler: {}, adapters: [], browserActivity: [],
    close: async () => {} } as unknown as OrchestratorApplication;
  const api = createClient(TaskActivityService, createRouterTransport(router =>
    router.service(TaskActivityService, createConnectServices(application).taskActivity)));
  const controller = new AbortController();
  const options = { headers: { authorization: `Bearer ${who.authKey}` }, signal: controller.signal };
  onTestFinished(async () => {
    controller.abort(); vi.useRealTimers();
    await archive.close(); activity.close(); await host.dispose(); store.close();
    expect(warnings).toEqual([]);
  });
  const add = (id: string, age = 8, pinned = false) => store.createSession({
    id, targetId: "target", backendId: adapter.id, title: id, binding: { opaqueRef: `native/${id}`, generation: 1 },
    pinned, archived: false, fastMode: false, planMode: false, permissionMode: "ask", createdAt: now() - DAY * age, updatedAt: now() - DAY * age
  });
  const tick = async (ms: number) => {
    time.now += ms;
    await vi.advanceTimersByTimeAsync(ms);
    await archive.settled();
  };
  const start = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const run = (requestId: string, action: Parameters<typeof create<typeof ControlTaskArchiveRequestSchema>>[1], revision = 0n) =>
    archive.control(who.connection, create(ControlTaskArchiveRequestSchema, { requestId, ...action, expectedRevision: revision }));
  const undo = (batchId: string, requestId: string) => run(requestId, { action: { case: "undoBatchId", value: batchId } });
  const change = (days: number, revision = 0n, enabled = true) => run(`update-${revision}`,
    { action: { case: "update", value: { enabled, days } } }, revision);
  const archived = (id: string) => store.getSession(id).descriptor.archived;
  return { store, host, time, archive, activity, api, controller, options, add, start, tick, now, who, undo, change, archived };
}

it("waits for all viewing owners and their private drafts, then archives only eligible ordinary tasks", async () => {
  const f = await fixture();
  for (const id of ["idle", "open", "local", "paired", "terminal", "busy", "shared", "goal"]) f.add(id);
  f.add("pinned", 9, true); f.add("recent", 6);
  f.store.createRun({ id: "busy-run", sessionId: "busy", state: "running", source: "user", createdAt: f.now() - DAY * 8 });
  f.store.createCollaborationGoal({ leadSessionId: "goal", expectedSessionGeneration: 1, title: "Check", objective: "Check project" });
  new TaskShareStore(f.store).create({ shareId: "share", sessionId: "shared", invitationSha256Hex: "3".repeat(64) });
  f.store.writeComposerDraft("paired", 0n, f.who.connection.deviceId, new Uint8Array([1]));
  const before = f.store.health().globalCursor;
  f.start();
  expect(await f.archive.preview(7, () => {})).toMatchObject({ protectionReady: false, candidateCount: 0 });
  const legacy = f.activity.open(f.who.connection, []);
  f.activity.open(f.who.connection, ["open"], { ready: true, draftSessionIds: ["local"] });
  await f.tick(90_000);
  expect(f.archive.state().lastCheckAtMs).toBeUndefined();
  expect(f.archived("idle")).toBe(false);
  legacy();
  expect(await f.archive.preview(7, () => {})).toMatchObject({ protectionReady: true, candidateCount: 1, keptCount: 9 });
  expect(await f.archive.preview(14, () => {})).toMatchObject({ protectionReady: true, candidateCount: 0, keptCount: 10 });
  await f.tick(29_999);
  expect(f.store.health().globalCursor).toBe(before);
  await f.tick(1);
  expect(f.archived("idle")).toBe(true);
  for (const id of ["open", "local", "paired", "terminal", "busy", "shared", "goal", "pinned", "recent"]) expect(f.archived(id), id).toBe(false);
  expect(f.archive.state()).toMatchObject({ settings: { enabled: true, days: 7 }, notice: { count: 1, remainingMs: 60_000 } });
  expect(f.store.findPendingSessionLifecycleCleanup("idle")).toBeUndefined();
});

it("checks again after native close and leaves no archive intent after a draft, new view or replacement", async () => {
  const f = await fixture();
  f.add("late-draft"); f.add("late-open"); f.add("late-title");
  const original = f.host.closeIfActive.bind(f.host);
  const close = vi.spyOn(f.host, "closeIfActive").mockImplementation(async id => {
    await original(id);
    if (id === "late-draft") f.store.writeComposerDraft(id, 0n, f.who.connection.deviceId, new Uint8Array([1]));
    if (id === "late-open") f.activity.open(f.who.connection, [id], ready);
    if (id === "late-title") f.store.updateSession(id, { title: "New title" });
  });
  f.start(); f.activity.open(f.who.connection, [], ready);
  await f.tick(30_000);
  expect(close).toHaveBeenCalledTimes(3);
  expect(f.archive.state().notice).toBeUndefined();
  for (const id of ["late-draft", "late-open", "late-title"]) {
    expect(f.archived(id)).toBe(false);
    expect(f.store.findPendingSessionLifecycleCleanup(id)).toBeUndefined();
  }
  expect(f.store.getSession("late-title").descriptor.title).toBe("New title");
});

it("undoes only unchanged archive stamps, replays a receipt once and forgets expired batches", async () => {
  const f = await fixture();
  f.add("first"); f.add("second"); f.add("later", 3);
  f.start(); f.activity.open(f.who.connection, [], ready);
  await f.tick(30_000);
  const notice = f.archive.state().notice!;
  expect(notice.count).toBe(2);
  const archivedAt = f.store.getSession("first").descriptor.updatedAt;
  f.store.updateSession("second", { archived: false, preserveActivityOnRestore: true });
  f.store.updateSession("second", { archived: true });
  await f.tick(59_999);
  expect(f.undo(notice.batchId, "undo-one").restored).toBe(1);
  expect(f.store.taskArchiveGuard("first").restoredAt).toBe(f.now());
  expect(f.store.getSession("first").descriptor.updatedAt).toBe(archivedAt);
  expect(f.archived("second")).toBe(true);
  const after = f.store.health().globalCursor;
  expect(f.undo(notice.batchId, "undo-one").restored).toBe(1);
  expect(f.store.health().globalCursor).toBe(after);
  expect(f.undo(notice.batchId, "undo-twice").restored).toBe(0);
  const unready = f.activity.open(f.who.connection, [], { ...ready, ready: false });
  f.change(2); await f.tick(60_000);
  expect(f.archived("later")).toBe(false);
  unready(); await f.tick(30_000);
  const expired = f.archive.state().notice!;
  expect(expired.count).toBe(1); expect(f.archived("later")).toBe(true);
  await f.tick(60_000);
  expect(f.archive.state().notice).toBeUndefined();
  expect(f.undo(expired.batchId, "late").restored).toBe(0);
  expect(f.archived("later")).toBe(true);
  await f.tick(DAY); expect(f.archived("first")).toBe(false);
  await f.tick(DAY); expect(f.archived("first")).toBe(true);
});

it("uses the partner limit only for a proven first handoff and restarts the full period on restoration", async () => {
  const f = await fixture();
  f.add("sender", 0);
  const createHandoff = async (operationId: string) => {
    const { value: { sessionId } } = await f.host.createServiceSession({ operationId, serviceKind: "session_handoff", targetId: "target",
      title: operationId, permissionMode: "ask", planMode: false, fastMode: false });
    const admission = f.host.enqueueServiceInput({ sessionId, source: "system", operationId: operationId + "-send", originSessionId: "sender",
      taskMessageOrigin: { senderSessionId: "sender", senderPartnerId: "partner", senderPartnerName: "Partner" },
      prompt: { text: "Check the plan", disposition: "prompt", images: [], files: [], mentions: [] } });
    await vi.waitFor(() => expect(f.store.getQueueItem(admission.value.queueItemId).state).toBe("completed"), { timeout: 5000 });
    return sessionId;
  };
  const bot = await createHandoff("partner-task");
  const adopted = await createHandoff("user-task");
  const direct = f.host.enqueueInput({ sessionId: adopted, connection: f.who.connection, operationId: "takeover",
    prompt: { text: "Continue", disposition: "prompt", images: [], files: [], mentions: [] } });
  await vi.waitFor(() => expect(f.store.getQueueItem(direct.value.queueItemId).state).toBe("completed"), { timeout: 5000 });
  expect(f.store.taskArchiveGuard(bot).partnerId).toBe("partner");
  expect(f.store.taskArchiveGuard(adopted).partnerId).toBeUndefined();
  f.time.now += 3 * DAY;
  f.start(); f.activity.open(f.who.connection, [], ready);
  await f.tick(30_000);
  expect(f.archived(bot)).toBe(true); expect(f.archived(adopted)).toBe(false);
  expect(f.undo(f.archive.state().notice!.batchId, "bring-back").restored).toBe(1);
  await f.tick(3 * DAY);
  expect(f.archived(bot)).toBe(false);
  expect(await f.archive.preview(7, () => {})).toMatchObject({ candidateCount: 0 });
  await f.tick(4 * DAY);
  expect(f.archived(bot)).toBe(true);
}, 20_000);

it("enforces owner credentials, generation, bounds and compare-and-set on the v1 stream and control service", async () => {
  const f = await fixture();
  f.add("old");
  const stream = f.api.watchTaskActivity({ viewedSessionIds: [], archiveProtection: ready }, f.options)[Symbol.asyncIterator]();
  const initial = (await stream.next()).value!.state!;
  const generation = initial.generation;
  expect(initial.taskArchive).toMatchObject({ revision: 0n, settings: { enabled: true, days: 7 } });
  const update = { generation, requestId: "archive-policy", expectedRevision: 0n, action: { case: "update" as const, value: { enabled: false, days: 34 } } };
  await expect(f.api.controlTaskArchive(update)).rejects.toMatchObject({ code: Code.Unauthenticated });
  await expect(f.api.controlTaskArchive({ ...update, generation: generation + 1n }, f.options)).rejects.toMatchObject({ code: Code.Aborted });
  for (const days of [0, 366]) {
    await expect(f.api.getTaskArchivePreview({ generation, days }, f.options)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(f.api.controlTaskArchive({ ...update, action: { case: "update", value: { enabled: true, days } } }, f.options))
      .rejects.toMatchObject({ code: Code.InvalidArgument });
  }
  expect(await f.api.getTaskArchivePreview({ generation, days: 7 }, f.options)).toMatchObject({ candidateCount: 1, keptCount: 0 });
  const saved = await f.api.controlTaskArchive(update, f.options);
  const revision = saved.state!.revision;
  expect(revision).toBeGreaterThan(0n);
  expect(saved.state?.settings).toMatchObject({ enabled: false, days: 34 });
  expect((await stream.next()).value!.state!.taskArchive).toMatchObject({ revision, settings: { enabled: false, days: 34 } });
  expect(f.store.findSetting("service", "task-management", "idle-archive")?.value).toEqual({ enabled: false, days: 34 });
  expect((await f.api.controlTaskArchive(update, f.options)).state?.revision).toBe(revision);
  await expect(f.api.controlTaskArchive({ ...update, requestId: "stale" }, f.options)).rejects.toMatchObject({ code: Code.Aborted });
  const reset = await f.api.controlTaskArchive({ generation, expectedRevision: revision, requestId: "reset",
    action: { case: "reset", value: true } }, f.options);
  expect(reset.state!.revision).toBeGreaterThan(revision);
  expect(reset.state?.settings).toMatchObject({ enabled: true, days: 7 });
  expect((await stream.next()).value!.state!.taskArchive?.revision).toBe(reset.state!.revision);
  f.controller.abort();
  await stream.return?.();
});
