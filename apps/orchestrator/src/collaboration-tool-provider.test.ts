import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_COLLABORATION_SETTINGS, type CollaborationSettings } from "@joko/runtime-governance";
import { create } from "@bufbuild/protobuf";
import type { HandlerContext } from "@connectrpc/connect";
import { ListCollaborationGoalsRequestSchema, ListCollaborationGoalsResponseSchema, loadWorkerDispatches } from "@joko/contracts";
import { createCollaborationConnectService } from "./collaboration-connect-service.js";
import { AuthorizationError, OperationalStore, type AppendEventInput } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { CollaborationGoalManager } from "./collaboration-goal-manager.js";
import { CollaborationToolBridgeProvider } from "./collaboration-tool-provider.js";
import type { BridgeToolCallContext, McpCallResult } from "./mcp-router.js";
import { SessionHost } from "./session-host.js";
import { mkdtempSync } from "./test-paths.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("CollaborationToolBridgeProvider", () => {
  it("binds dispatch shortcuts to the original live Lead input and acknowledged Workers only", async () => {
    const { store, host, adapter, manager, leadSessionId } = await createFixture();
    const provider = new CollaborationToolBridgeProvider({ store, manager, ownerInput: host });
    const connection = store.getConnection("collaboration-tool-test-connection");
    const service = createCollaborationConnectService(manager, () => connection);
    const goal = (await nestedCall(provider, context(store, leadSessionId, "a"), "start_goal", {
      title: "Assignments", objective: "Only confirmed effects may offer navigation."
    }) as PublicTree).goal;
    const { worker } = await nestedCall(provider, context(store, leadSessionId, "b"), "create_worker",
      { label: "Reviewer", role: "review" }) as { worker: PublicWorker };
    const send = vi.spyOn(adapter, "send").mockImplementation(async () => {});
    store.setQueuePaused({ sessionId: worker.session_id!, paused: true, traceId: "hold-worker" });
    const prompt = { images: [], files: [], mentions: [], disposition: "prompt" as const, text: "Assign the checks" };
    const source = host.enqueueInput({ connection, sessionId: leadSessionId, operationId: "lead-assignment", prompt }).value;
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const lead = (seed: string) => ({ ...rootContext(store, leadSessionId, seed), localProductScope: true as const });
    const original = lead("c"), generation = BigInt(original.generation);
    const signal = new AbortController().signal;
    const read = (runId: string, version = generation, sessionId = leadSessionId) =>
      loadWorkerDispatches(sessionId, version, [runId], signal, async query =>
        create(ListCollaborationGoalsResponseSchema, await service.listCollaborationGoals(
          create(ListCollaborationGoalsRequestSchema, query), { signal } as HandlerContext)));
    await nestedCall(provider, rootContext(store, leadSessionId, "c"), "send_to_worker", { worker_id: worker.id, message: "No local proof" });
    expect(await read(source.runId)).toEqual([]);
    await nestedCall(provider, lead("d"), "send_to_worker", { worker_id: worker.id, message: "Review this" });
    await nestedCall(provider, lead("e"), "send_to_worker", { worker_id: worker.id, message: "Follow up" });
    await nestedCall(provider, lead("f"), "create_workers", { workers: [
      { label: "Writer", role: "write" }, { label: "Tester", role: "test" }
    ] });
    const rows = await read(source.runId);
    expect(rows.map(row => row.label)).toEqual(["Reviewer", "Writer", "Tester"]);
    expect(rows[0]).toMatchObject({ goalId: goal.id, leadSessionId, leadGeneration: generation, workerId: worker.id,
      workerSessionId: worker.session_id, runId: source.runId, attemptId: original.inputQueueItem!.attemptId });
    expect(rows[0]).not.toHaveProperty("operationId");
    expect(await read("unrelated")).toEqual([]);
    expect(await read(source.runId, generation + 1n)).toEqual([]);
    expect(await read(source.runId, generation, worker.session_id!)).toEqual([]);
    await send.mock.calls[0]![1].emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Assigned" }] });
    await send.mock.calls[0]![1].emit({ type: "done", outcome: "completed" });
    await vi.waitFor(() => expect(store.getRun(source.runId).descriptor.state).toBe("completed"));
    expect(await read(source.runId)).toEqual(rows);
  });
  it("binds Goal and worker controls to the authenticated lead/worker Session identities", async () => {
    const fixture = await createFixture();
    const leadContext = context(fixture.store, fixture.leadSessionId, "a");
    const listed = resultData(await fixture.provider.callTool("list_tools", {}, undefined, leadContext)) as {
      active_role: string;
      tools: readonly { name: string }[];
    };
    expect(listed.active_role).toBe("none");
    expect(listed.tools.map((tool) => tool.name)).toContain("start_goal");

    const started = await nestedCall(fixture.provider, leadContext, "start_goal", {
      title: "Authenticated collaboration",
      objective: "Exercise the exact lead and worker tool authority."
    }) as PublicTree;
    expect(started.goal).toMatchObject({ status: "active", lead_session_id: fixture.leadSessionId });

    const created = await nestedCall(
      fixture.provider,
      context(fixture.store, fixture.leadSessionId, "b"),
      "create_worker",
      {
        label: "Verifier",
        role: "verification",
        assignment: "Verify the collaboration authority."
      }
    ) as { worker: PublicWorker; tree: PublicTree };
    expect(created.worker).toMatchObject({
      goal_id: started.goal.id,
      label: "Verifier",
      role: "verification",
      runtime_released: false
    });
    expect(created.worker.session_id).toEqual(expect.any(String));
    expect(created.tree.queue).toHaveLength(1);

    const workerSessionId = created.worker.session_id!;
    const workerContext = context(fixture.store, workerSessionId, "c");
    const workerGoal = await nestedCall(fixture.provider, workerContext, "get_goal", {}) as {
      goal: Record<string, unknown>;
      worker: PublicWorker;
      workers?: unknown;
      queue?: unknown;
    };
    expect(workerGoal.worker.id).toBe(created.worker.id);
    expect(workerGoal.workers).toBeUndefined();
    expect(workerGoal.queue).toBeUndefined();
    expect(errorData(await rawNestedCall(fixture.provider, workerContext, "create_worker", {
      label: "Nested",
      role: "forbidden",
      assignment: "Must not be created."
    }))).toMatchObject({ errorCode: "NOT_AUTHORIZED" });

    resultData(await fixture.provider.callTool("send_to_lead", {
      worker_id: created.worker.id, message: "The worker authority is verified."
    }, undefined, rootContext(fixture.store, workerSessionId, "d")));
    expect(fixture.store.listQueueItems({ sessionId: fixture.leadSessionId })
      .some((item) => item.body.text === "[From Verifier]\nThe worker authority is verified.")).toBe(true);

    expect(errorData(await fixture.provider.callTool("list_tools", {}, undefined, {
      ...leadContext,
      generation: leadContext.generation + 1
    }))).toMatchObject({ errorCode: "STALE_SCOPE" });
  });

  it("identifies the addressed Worker and its original queue item on send, interrupt and replay", async () => {
    const { store, provider, leadSessionId } = await createFixture();
    const lead = (seed: string) => context(store, leadSessionId, seed);
    await nestedCall(provider, lead("a"), "start_goal", { title: "Assignments", objective: "Send each review to its owner." });
    await nestedCall(provider, lead("b"), "create_worker", { label: "Writer", role: "draft" });
    const { worker } = await nestedCall(provider, lead("c"), "create_worker", { label: "Reader", role: "review" }) as { worker: PublicWorker };
    const sessionId = worker.session_id!;
    store.setQueuePaused({ sessionId, paused: true, traceId: "hold-assignments" });
    for (const [tool, message, seed] of [["send_to_worker", "First review", "d"], ["interrupt_worker", "Replace review", "e"]] as const) {
      const call = () => nestedCall(provider, lead(seed), tool, { worker_id: worker.id, message });
      const receipt = await call();
      const queued = store.listQueueItems({ sessionId }).find(item => item.body.text === message)!;
      const expected = { worker_id: worker.id, worker_session_id: sessionId, worker_label: "Reader", worker_role: "review",
        queued_message_id: queued.id, dispatch: { worker_id: worker.id, queue_item_id: queued.id } };
      expect(receipt).toMatchObject(expected);
      expect(await call()).toMatchObject(expected);
    }
  });

  it("moves only the original collaboration input within the selected queue and replays its original position", async () => {
    const { store, host, provider, leadSessionId } = await createFixture();
    const lead = (seed: string) => context(store, leadSessionId, seed);
    await nestedCall(provider, lead("a"), "start_goal", { title: "Queue ownership", objective: "Check the original waiting inputs." });
    const { worker } = await nestedCall(provider, lead("b"), "create_worker", { label: "Reviewer", role: "review" }) as { worker: PublicWorker };
    const sessionId = worker.session_id!, scope = { worker_id: worker.id };
    const connection = store.getConnection("collaboration-tool-test-connection");
    const prompt = { images: [], files: [], mentions: [], disposition: "prompt" as const, text: "Read this owner note" };
    store.setQueuePaused({ sessionId, paused: true, traceId: "pause-worker" });
    const owner = host.enqueueInput({ connection, sessionId, operationId: "owner-note", prompt }).value.queueItemId;
    const hidden = host.enqueueServiceInput({ sessionId, operationId: "private-service", source: "system", prompt: { ...prompt, text: "Private input" } }).value.queueItemId;
    await nestedCall(provider, lead("c"), "send_to_worker", { ...scope, message: "Assigned review" });
    const assignment = store.listQueueItems({ sessionId }).find(item => item.body.text === "Assigned review")!;
    const status = (workerRef = worker.id, from = 0) => nestedCall(provider, lead("d"), "get_worker_queue_status", { worker_id: workerRef, from_position: from });
    expect(await status(sessionId)).toMatchObject({ worker_session_id: sessionId, worker_id: worker.id, queue_paused: true, queued_count: 3,
      queue: [{ queued_message_id: owner, position: 0, source: "user", content: prompt.text }, { queued_message_id: assignment.id, position: 2, source: "lead" }] });
    const move = (id: string, position: number, seed: string) => rawNestedCall(provider, lead(seed), "move_queued_message", { ...scope, queued_message_id: id, position });
    expect((await move(owner, 0, "7")).isError).toBe(true);
    expect((await move(hidden, 0, "8")).isError).toBe(true);
    const lock = { queueItemId: assignment.id, connectionId: connection.id, lockToken: "assignment-lock-token" };
    store.setQueueItemEditLock({ ...lock, locked: true });
    expect((await move(assignment.id, 0, "e")).isError).toBe(true);
    store.setQueueItemEditLock({ ...lock, locked: false });
    expect(resultData(await move(assignment.id, 0, "f"))).toEqual({ worker_id: worker.id, queued_message_id: assignment.id, position: 0 });
    expect(await status(worker.id, 1)).toMatchObject({ queue: [{ position: 1, queued_message_id: owner }], next_position: null });
    expect(resultData(await move(assignment.id, 99, "1"))).toMatchObject({ position: 2 });
    expect(resultData(await move(assignment.id, 0, "f"))).toMatchObject({ position: 0 });
    expect((await move(assignment.id, 1, "f")).isError).toBe(true);
    expect(store.getQueueItem(assignment.id).position).toBe(2);
    const replace = store.editQueueItem({ queueItemId: assignment.id, body: { ...assignment.body, text: "Owner replacement" }, traceId: "owner-edit" });
    store.editQueueItem({ queueItemId: replace.id, body: assignment.body, traceId: "owner-restored-text" });
    expect((await move(assignment.id, 0, "2")).isError).toBe(true);
    expect(await status()).toMatchObject({ queue: [{ queued_message_id: owner }] });
    store.setQueuePaused({ sessionId: leadSessionId, paused: true, traceId: "pause-lead" });
    const report = resultData(await provider.callTool("send_to_lead", { ...scope, message: "Reviewed." }, undefined,
      rootContext(store, sessionId, "3"))) as { queued_message_id: string };
    const reportRef = { queued_message_id: report.queued_message_id };
    expect(await nestedCall(provider, lead("4"), "get_worker_queue_status", {})).toMatchObject({ worker_id: null, queue: [{ ...reportRef, source: "worker", content: "Reviewed." }] });
    expect(await nestedCall(provider, lead("5"), "move_queued_message", { ...reportRef, position: 10 })).toEqual({ worker_id: null, ...reportRef, position: 0 });
    expect((await rawNestedCall(provider, context(store, sessionId, "6"), "move_queued_message", { ...reportRef, position: 0 })).isError).toBe(true);
  });

  it("holds only original assignments or reports and allows the Lead to release only its own queue", async () => {
    const { store, host, provider, leadSessionId } = await createFixture();
    const lead = (seed: string) => context(store, leadSessionId, seed);
    await nestedCall(provider, lead("a"), "start_goal", { title: "Individual holds", objective: "Verify exact queue receipts." });
    const { worker } = await nestedCall(provider, lead("b"), "create_worker", { label: "Reviewer", role: "review" }) as { worker: PublicWorker };
    const sessionId = worker.session_id!, scope = { worker_id: worker.id };
    for (const id of [sessionId, leadSessionId]) store.setQueuePaused({ sessionId: id, paused: true, traceId: "pause" });
    const connection = store.getConnection("collaboration-tool-test-connection");
    const owner = host.enqueueInput({ connection, sessionId, operationId: "user-message", prompt: {
      images: [], files: [], mentions: [], disposition: "prompt", text: "Owner message" } }).value.queueItemId;
    await nestedCall(provider, lead("c"), "send_to_worker", { ...scope, message: "Assigned review" });
    const item = store.listQueueItems({ sessionId }).find(row => row.body.text === "Assigned review")!;
    const hold = (id: string, seed: string) => rawNestedCall(provider, lead(seed), "hold_queued_message", { ...scope, queued_message_id: id });
    expect((await hold(owner, "d")).isError).toBe(true);
    const lock = { queueItemId: item.id, connectionId: connection.id, lockToken: "assignment-lock-token" };
    store.setQueueItemEditLock({ ...lock, locked: true });
    expect((await hold(item.id, "e")).isError).toBe(true);
    store.setQueueItemEditLock({ ...lock, locked: false });
    expect(resultData(await hold(item.id, "f"))).toMatchObject({ worker_id: worker.id, queued_message_id: item.id });
    expect(await nestedCall(provider, lead("1"), "get_worker_queue_status", scope)).toMatchObject({ queue_held: true,
      queue: [{ queued_message_id: owner, held: false }, { queued_message_id: item.id, held: true }] });
    expect((await rawNestedCall(provider, lead("2"), "steer_queued_message", { ...scope, queued_message_id: item.id })).isError).toBe(true);
    expect((await rawNestedCall(provider, lead("3"), "release_queue_hold", { queued_message_id: item.id })).isError).toBe(true);
    const report = resultData(await provider.callTool("send_to_lead", { ...scope, message: "Reviewed." }, undefined,
      rootContext(store, sessionId, "4"))) as { queued_message_id: string };
    const selected = { queued_message_id: report.queued_message_id };
    const pauseReport = () => nestedCall(provider, lead("5"), "hold_queued_message", selected);
    expect(await pauseReport()).toMatchObject({ ...selected, worker_id: null });
    expect(store.getQueueItem(report.queued_message_id).held).toBe(true);
    expect(await nestedCall(provider, lead("6"), "release_queue_hold", selected)).toMatchObject({ released: true });
    expect(await pauseReport()).toMatchObject({ ...selected, worker_id: null });
    expect(store.getQueueItem(report.queued_message_id).held).toBeFalsy();
    await nestedCall(provider, lead("7"), "hold_queued_message", selected);
    expect(await nestedCall(provider, lead("8"), "release_queue_hold", {})).toMatchObject({ released: true });
    expect(store.getQueueItem(report.queued_message_id).held).toBeFalsy();
    expect(store.getQueueItem(item.id).held).toBe(true);
  });

  it.each(["dispatching", "dispatch_unknown"] as const)("keeps the original %s slot and protects displaced messages", async state => {
    const { store, host, provider, leadSessionId } = await createFixture();
    const lead = (seed: string) => context(store, leadSessionId, seed);
    await nestedCall(provider, lead("a"), "start_goal", { title: "Queue order", objective: "Keep the original dispatch in place." });
    const { worker } = await nestedCall(provider, lead("b"), "create_worker", { label: "Reviewer", role: "review" }) as { worker: PublicWorker };
    const sessionId = worker.session_id!, scope = { worker_id: worker.id };
    const connection = store.getConnection("collaboration-tool-test-connection");
    store.setQueuePaused({ sessionId, paused: true, traceId: "pause-worker" });
    const earlier = host.enqueueInput({ connection, sessionId, operationId: "history", prompt: {
      images: [], files: [], mentions: [], disposition: "prompt", text: "Earlier input" } }).value.queueItemId;
    store.cancelQueueItem({ queueItemId: earlier, traceId: "cancel-history" });
    const send = async (seed: string, message: string) => {
      await nestedCall(provider, lead(seed), "send_to_worker", { ...scope, message });
      return store.listQueueItems({ sessionId }).find(item => item.body.text === message)!;
    };
    const consuming = await send("c", "Current dispatch");
    const first = await send("d", "First waiting"), second = await send("e", "Second waiting");
    store.transaction(tx => {
      tx.setQueuePaused({ sessionId, paused: false, traceId: "admit-current" });
      const generation = tx.getBackend(PI_LIKE_PROFILE.id).descriptor.instanceGeneration;
      expect(tx.claimNextQueueItem({ sessionId, backendInstanceGeneration: generation })?.id).toBe(consuming.id);
      if (state === "dispatch_unknown") tx.updateQueueState({ queueItemId: consuming.id, state, traceId: "unknown-dispatch" });
      tx.setQueuePaused({ sessionId, paused: true, traceId: "pause-worker-again" });
    });
    const original = store.getQueueItem(consuming.id);
    expect(original.position).toBeGreaterThan(0);
    const move = (position: number, seed: string) => rawNestedCall(provider, lead(seed), "move_queued_message",
      { ...scope, queued_message_id: second.id, position });
    const lock = { queueItemId: first.id, connectionId: connection.id, lockToken: "waiting-edit-lock" };
    const locked = store.setQueueItemEditLock({ ...lock, locked: true });
    expect((await move(1, "f")).isError).toBe(true);
    expect(store.getQueueItem(first.id).revision).toBe(locked.revision);
    store.setQueueItemEditLock({ ...lock, locked: false });
    expect(resultData(await move(1, "0"))).toMatchObject({ queued_message_id: second.id, position: 1 });
    expect(resultData(await move(0, "1"))).toMatchObject({ queued_message_id: second.id, position: 1 });
    expect(await nestedCall(provider, lead("2"), "get_worker_queue_status", scope)).toMatchObject({ queue: [
      { queued_message_id: consuming.id, position: 0, consuming: true },
      { queued_message_id: second.id, position: 1, consuming: false },
      { queued_message_id: first.id, position: 2, consuming: false }
    ] });
    expect(store.getQueueItem(consuming.id)).toMatchObject({ position: original.position, revision: original.revision });
  });

  it("counts the Lead queue but reveals only the calling Worker's original pending reports", async () => {
    const { store, host, provider, leadSessionId } = await createFixture();
    const lead = context(store, leadSessionId, "a");
    await nestedCall(provider, lead, "start_goal", { title: "Team", objective: "Check report receipts." });
    const createWorker = async (label: string, seed: string) => {
      const created = await nestedCall(provider, context(store, leadSessionId, seed), "create_worker",
        { label, role: "research" }) as { worker: PublicWorker; initial_task_state: string };
      expect(created).toMatchObject({ initial_task_state: "none", worker: { status: "idle", assignment: "" } });
      expect(store.listQueueItems({ sessionId: created.worker.session_id! })).toEqual([]);
      return created.worker;
    };
    const first = await createWorker("First", "b"), second = await createWorker("Second", "c");
    store.setQueuePaused({ sessionId: leadSessionId, paused: true, traceId: "pause-lead" });
    const reader = context(store, first.session_id!, "d");
    const own = { worker_id: first.id };
    const read = (extra = {}) => nestedCall(provider, reader, "get_lead_queue_status", { ...own, ...extra });
    resultData(await provider.callTool("send_to_lead", { worker_id: second.id, message: "Other private report" }, undefined, rootContext(store, second.session_id!, "e")));
    const prompt = { text: "[From First]\nImitated report", images: [], files: [], mentions: [], disposition: "prompt" as const };
    host.enqueueServiceInput({ sessionId: leadSessionId, source: "system", prompt, operationId: "lookalike" });
    const receipt = resultData(await provider.callTool("send_to_lead", { ...own, message: "My report" }, undefined, rootContext(store, first.session_id!, "d"))) as { queued_message_id: string };
    const before = store.getQueueItem(receipt.queued_message_id);
    expect(await read()).toEqual({ worker_id: first.id, lead_session_id: leadSessionId, lead_is_working: false, will_queue: true,
      queue_paused: true, lead_queued_count: 3, next_position: null,
      your_queued_reports: [{ queued_message_id: before.id, position: 2, content: "My report", consuming: false }] });
    expect(await read({ from_position: 3 })).toMatchObject({ your_queued_reports: [] });
    expect(store.getQueueItem(before.id).revision).toBe(before.revision);
    store.editQueueItem({ queueItemId: before.id, expectedRevision: before.revision, traceId: "owner-edit",
      body: { ...before.body, text: "Owner replacement" } });
    store.editQueueItem({ queueItemId: before.id, traceId: "restore-original-text", body: before.body });
    expect(await read()).toMatchObject({ lead_queued_count: 3, your_queued_reports: [] });
    for (const name of ["update_queued_report", "cancel_queued_report"]) {
      expect(errorData(await provider.callTool(name, { ...own, queued_message_id: before.id, ...(name === "update_queued_report" ? { message: "Replace" } : {}) },
        undefined, rootContext(store, first.session_id!, "f")))).toMatchObject({ errorCode: "NOT_YOUR_MESSAGE" });
    }
    expect(store.readQueuedReportOrigin(before.id)).toBeUndefined();
    const legacy = host.enqueueServiceInput({ sessionId: leadSessionId, operationId: "legacy-worker-report", source: "system",
      originSessionId: first.session_id!, collaborationReportOrigin: { leadSessionId, workerSessionId: first.session_id!,
        workerId: first.id, goalId: first.goal_id, workerLabel: "First", body: "Pre-upgrade report" },
      prompt: { ...prompt, text: "[From First]\nPre-upgrade report" } }).value.queueItemId;
    expect(await read()).toMatchObject({ your_queued_reports: [{ queued_message_id: legacy, content: "Pre-upgrade report" }] });
    resultData(await provider.callTool("update_queued_report", { ...own, queued_message_id: legacy, message: "Updated legacy report" },
      undefined, rootContext(store, first.session_id!, "4")));
    expect(store.readQueuedReportOrigin(legacy)?.body).toBe("Updated legacy report");
    expect(errorData(await rawNestedCall(provider, reader, "get_lead_queue_status", { worker_id: second.id }))).toMatchObject({ errorCode: "NOT_AUTHORIZED" });
    expect(errorData(await rawNestedCall(provider, lead, "get_lead_queue_status", own))).toMatchObject({ errorCode: "NOT_AUTHORIZED" });
  });

  it("edits and withdraws only root-owned waiting reports and merges consecutive positions atomically across restart", async () => {
    const { store, host, manager, provider, leadSessionId } = await createFixture();
    const lead = context(store, leadSessionId, "a");
    const tree = await nestedCall(provider, lead, "start_goal", { title: "Team", objective: "Consolidate reports." }) as PublicTree;
    const { worker } = await nestedCall(provider, context(store, leadSessionId, "b"), "create_worker",
      { label: "Writer", role: "writer" }) as { worker: PublicWorker };
    const sessionId = worker.session_id!;
    const own = { worker_id: worker.id };
    const names = ["send_to_lead", "update_queued_report", "cancel_queued_report", "merge_queued_reports"];
    expect(provider.toolsForSession(sessionId).filter(tool => tool.requiresNativeRoot).map(tool => tool.name)).toEqual(names);
    expect(provider.toolsForSession(leadSessionId).some(tool => names.includes(tool.name))).toBe(false);
    for (const name of names) {
      expect(errorData(await rawNestedCall(provider, rootContext(store, sessionId, "1"), name, own))).toMatchObject({ errorCode: "NOT_AUTHORIZED" });
      expect(errorData(await provider.callTool(name, own, undefined, context(store, sessionId, "1")))).toMatchObject({ errorCode: "NOT_AUTHORIZED" });
    }
    store.setQueuePaused({ sessionId: leadSessionId, paused: true, traceId: "pause" });
    let request = 0;
    const invoke = (name: string, args: object, repeat?: string) => provider.callTool(name, { ...own, ...args }, undefined,
      rootContext(store, sessionId, repeat ?? (++request).toString(16).padStart(64, "0")));
    const send = async (message: string) => (resultData(await invoke("send_to_lead", { message })) as { queued_message_id: string }).queued_message_id;
    const first = await send("First");
    expect(errorData(await invoke("cancel_queued_report", { queued_message_id: first }))).toMatchObject({ errorCode: "LAST_REPORT" });
    const gap = host.enqueueServiceInput({ sessionId: leadSessionId, source: "system", operationId: "foreign-gap",
      prompt: { text: "Private owner content", files: [], images: [], mentions: [], disposition: "prompt" } }).value.queueItemId;
    const second = await send("Second");
    const merge = { queued_message_ids: [first, second], message: "Single checked result" };
    const gapFailure = errorData(await invoke("merge_queued_reports", merge));
    expect(gapFailure).toMatchObject({ errorCode: "QUEUE_CHANGED", lead_queued_count: 3, your_queued_reports: [{ position: 0 }, { position: 2 }] });
    expect(JSON.stringify(gapFailure)).not.toContain("Private owner content");
    store.cancelQueueItem({ queueItemId: gap, traceId: "remove-gap" });
    expect(errorData(await invoke("merge_queued_reports", { ...merge, queued_message_ids: [second, first] }))).toMatchObject({ errorCode: "QUEUE_CHANGED" });
    expect(errorData(await invoke("merge_queued_reports", { ...merge, queued_message_ids: [first, first] }))).toMatchObject({ errorCode: "INVALID_ARGS" });
    const lock = { queueItemId: second, connectionId: "collaboration-tool-test-connection", lockToken: "report-edit-lock-token" };
    store.setQueueItemEditLock({ ...lock, locked: true });
    expect((await invoke("merge_queued_reports", merge)).isError).toBe(true);
    expect((await invoke("cancel_queued_report", { queued_message_id: second })).isError).toBe(true);
    expect(store.readQueuedReportOrigin(first)?.body).toBe("First");
    store.setQueueItemEditLock({ ...lock, locked: false });
    const queueLock = { sessionId: leadSessionId, connectionId: lock.connectionId, lockToken: "report-queue-lock-token" };
    store.setQueueInteractionLock({ ...queueLock, locked: true });
    expect((await invoke("update_queued_report", { queued_message_id: first, message: "Blocked" })).isError).toBe(true);
    store.setQueueInteractionLock({ ...queueLock, locked: false });
    const edited = { queued_message_id: first, message: "Edited" };
    expect(resultData(await invoke("update_queued_report", edited, "e"))).toMatchObject({ queued_message_id: first });
    expect(store.readQueuedReportOrigin(first)?.body).toBe("Edited");
    expect(resultData(await invoke("merge_queued_reports", merge, "f"))).toMatchObject({ queued_message_id: first, merged_count: 2,
      lead_queued_count: 1, your_queued_reports: [{ position: 0, content: merge.message }] });
    const revision = store.getQueueItem(first).revision;
    expect(resultData(await invoke("merge_queued_reports", merge, "f"))).toMatchObject({ queued_message_id: first });
    expect(store.getQueueItem(first).revision).toBe(revision);
    expect(store.getQueueItem(second).state).toBe("cancelled");
    await manager.close(); await host.dispose(); store.close();
    const reopened = new OperationalStore(store.filePath);
    try {
      const reports = reopened.readWorkerReportQueue({ leadSessionId, workerSessionId: sessionId, goalId: tree.goal.id, workerId: worker.id, fromPosition: 0 });
      expect(reports).toEqual({ count: 1, reports: [{ id: first, position: 0, content: merge.message, consuming: false }] });
      expect(reopened.getQueueItem(first).body.text).toBe("[From Writer]\n" + merge.message);
      expect(reopened.readQueuedReportOrigin(first)).toMatchObject({ body: merge.message, workerId: worker.id, workerSessionId: sessionId });
    } finally { reopened.close(); }
  });

  it("keeps the active assignment's last report when an older survivor absorbs it and recognizes delivered coverage", async () => {
    const { store, adapter, provider, leadSessionId } = await createFixture();
    await nestedCall(provider, context(store, leadSessionId, "a"), "start_goal", { title: "Team", objective: "Report on each assignment." });
    const { worker } = await nestedCall(provider, context(store, leadSessionId, "b"), "create_worker",
      { label: "Verifier", role: "review" }) as { worker: PublicWorker };
    const sessionId = worker.session_id!;
    const setPause = (paused: boolean) => store.setQueuePaused({ sessionId: leadSessionId, paused, traceId: "stage-reports" });
    setPause(true);
    const invoke = (name: string, args: object, seed: string) => provider.callTool(name, { worker_id: worker.id, ...args }, undefined, rootContext(store, sessionId, seed));
    const send = async (message: string, seed: string) => (resultData(await invoke("send_to_lead", { message }, seed)) as { queued_message_id: string }).queued_message_id;
    const earlier = await send("Before the assignment", "c");
    adapter.injectFault(sessionId, "hang");
    await nestedCall(provider, context(store, leadSessionId, "d"), "send_to_worker", { worker_id: worker.id, message: "Current assignment" });
    await vi.waitFor(() => expect(store.listQueueItems({ sessionId, states: ["dispatching", "backend_accepted"] })).toHaveLength(1));
    const current = await send("Assignment completed", "e");
    expect(errorData(await invoke("cancel_queued_report", { queued_message_id: current }, "f"))).toMatchObject({ errorCode: "LAST_REPORT" });
    expect(resultData(await invoke("merge_queued_reports", { queued_message_ids: [earlier, current], message: "Combined" }, "1"))).toMatchObject({ queued_message_id: earlier });
    expect(errorData(await invoke("cancel_queued_report", { queued_message_id: earlier }, "2"))).toMatchObject({ errorCode: "LAST_REPORT" });
    const followup = await send("Additional evidence", "3");
    setPause(false);
    const claimed = store.claimNextQueueItem({ sessionId: leadSessionId, backendInstanceGeneration: store.getBackend(PI_LIKE_PROFILE.id).descriptor.instanceGeneration })!;
    expect(claimed.id).toBe(earlier);
    expect(errorData(await invoke("update_queued_report", { queued_message_id: earlier, message: "Late edit" }, "4")))
      .toMatchObject({ errorCode: "MESSAGE_CONSUMING" });
    store.updateQueueState({ queueItemId: earlier, state: "backend_accepted", traceId: "accepted" });
    expect(resultData(await invoke("cancel_queued_report", { queued_message_id: followup }, "5"))).toMatchObject({ queued_message_id: followup });
    expect(store.getQueueItem(followup).state).toBe("cancelled");
  });

  it("pages only the owning Lead's visible conversation and reads its current attempt without waking it", async () => {
    let permitted = true;
    const fixture = await createFixture(undefined, () => {
      if (!permitted) throw new AuthorizationError("The team is no longer authorized.");
    });
    const { store, host, provider, leadSessionId } = fixture;
    const lead = context(store, leadSessionId, "a");
    await nestedCall(provider, lead, "start_goal", { title: "Context", objective: "Read the owner's public messages." });
    const { worker } = await nestedCall(provider, context(store, leadSessionId, "b"), "create_worker",
      { label: "Reader", role: "research", assignment: "Read the Lead's context." }) as { worker: PublicWorker };
    const reader = context(store, worker.session_id!, "c");
    const own = { worker_id: worker.id };
    const leadWasRunning = host.isSessionActive(leadSessionId);
    store.createRun({ id: "lead-run", sessionId: leadSessionId, source: "user", state: "running", createdAt: 1 });
    store.createAttempt({ id: "lead-attempt", runId: "lead-run", ordinal: 1, generation: lead.generation, startedAt: 1 });
    const add = (id: string, emittedAt: number, payload: AppendEventInput["payload"], sessionId = leadSessionId) => {
      const session = store.getSession(sessionId).descriptor;
      store.appendEvent({ id, emittedAt, payload, traceId: "read-lead", sessionId, backendId: session.backendId,
        targetId: session.targetId, generation: session.binding.generation,
        ...(sessionId === leadSessionId ? { runId: "lead-run", attemptId: store.getRun("lead-run").descriptor.activeAttemptId! } : {}) });
    };
    add("a/1", 10, { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Model input" }],
      acceptedInput: { text: "First public question", mentions: [], images: [], files: [], disposition: "prompt" } });
    add("a/2", 10, { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Second question" }] });
    add("b", 20, { type: "message_complete", role: "assistant", blocks: [
      { kind: "thinking", text: "Internal reasoning", redacted: true }, { kind: "text", text: "Answer token: abcdefghijklmnop" }] });
    add("private", 30, { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Private conversation" }],
      partnerPrivateOrigin: { messageId: "private-message", threadId: "private-thread", senderPartnerId: "sender",
        recipientPartnerId: "recipient", senderDisplayName: "Sender" } });
    add("internal", 31, { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Automatic recovery" }],
      automaticContinuation: { recoveryId: "recovery" } });
    add("other", 32, { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Worker output" }] }, worker.session_id!);
    add("thought", 35, { type: "message_complete", role: "assistant", blocks: [{ kind: "thinking", text: "Hidden", redacted: true }] });
    type Page = { messages: { id: string; content: string }[]; has_more: boolean; next_cursor: { created_at_ms: number; id: string } | null };
    const page = (args: Record<string, unknown>) => nestedCall(provider, reader, "read_lead_history", { ...own, ...args }) as Promise<Page>;
    const first = await page({ limit: 1 });
    expect(first).toMatchObject({ messages: [{ id: "a/1", content: "First public question" }], has_more: true });
    const rest = await page({ cursor: first.next_cursor });
    expect(rest.messages.map(item => item.id)).toEqual(["a/2", "b"]);
    expect(rest.messages[1]!.content).toContain("[REDACTED]");
    expect(JSON.stringify(rest)).not.toMatch(/abcdefghijklmnop|reasoning|Worker output|Private conversation|Automatic recovery|Hidden/);
    const latest = await page({ order: "desc", from_ms: 10, limit: 2 });
    expect(latest.messages.map(item => item.id)).toEqual(["b", "a/2"]);
    const tail = await page({ order: "desc", from_ms: 10, cursor: latest.next_cursor });
    expect(tail).toMatchObject({ messages: [{ id: "a/1" }], has_more: false, next_cursor: null });
    expect((await page({ from_ms: 11 })).messages.map(item => item.id)).toEqual(["b"]);
    expect(await nestedCall(provider, reader, "lead_status", own)).toMatchObject({ lead_session_id: leadSessionId, status: "running" });
    expect(await nestedCall(provider, reader, "read_lead", own)).toMatchObject({ result: rest.messages[1]!.content });
    store.createAttempt({ id: "retry", runId: "lead-run", generation: lead.generation, ordinal: 2, startedAt: 40 });
    expect(await nestedCall(provider, reader, "read_lead", own)).toMatchObject({ result: "" });
    for (let i = 0; i < 103; i++) add("stream-" + i, 41, { type: "text_delta", blockId: "public", delta: "x" });
    add("stream-token", 42, { type: "text_delta", blockId: "public", delta: " token: " });
    add("stream-value", 43, { type: "text_delta", blockId: "public", delta: "abcdefghijklmnop" });
    add("stream-hidden", 44, { type: "thinking_delta", blockId: "reasoning", delta: "private reasoning" });
    expect(await nestedCall(provider, reader, "read_lead", own)).toMatchObject({ result: "x".repeat(103) + " token: [REDACTED]" });
    add("retry-answer", 45, { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Final public answer" }] });
    expect(await nestedCall(provider, reader, "read_lead", own)).toMatchObject({ result: "Final public answer" });
    expect(host.isSessionActive(leadSessionId)).toBe(leadWasRunning);
    expect(errorData(await rawNestedCall(provider, lead, "lead_status", own))).toMatchObject({ errorCode: "NOT_AUTHORIZED" });
    expect(errorData(await rawNestedCall(provider, reader, "read_lead_history", { worker_id: "another-worker" }))).toMatchObject({ errorCode: "NOT_AUTHORIZED" });
    expect(errorData(await rawNestedCall(provider, reader, "read_lead", { ...own, lead_session_id: worker.session_id }))).toMatchObject({ errorCode: "INVALID_ARGS" });
    store.runOperation({ id: "remove-first", kind: "delete_message", body: { eventId: "a/1" } }, owner => {
      owner.commitMessageDeletion({ sessionId: leadSessionId, requestedEventId: "a/1", deletedEventIds: ["a/1"],
        operationId: "remove-first", traceId: "read-lead:delete" });
      return {};
    });
    expect((await page({})).messages.map(item => item.id)).toEqual(["a/2", "b", "retry-answer"]);
    for (let i = 0; i < 10; i++) add("large-" + i, 50 + i, {
      type: "message_complete", role: "user", blocks: [{ kind: "text", text: "行".repeat(4096) }] });
    const bounded = await page({ from_ms: 50 });
    expect(bounded.has_more).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(bounded.messages))).toBeLessThan(48_100);
    const following = await page({ from_ms: 50, cursor: bounded.next_cursor });
    expect(following.messages[0]?.id).toBe("large-" + bounded.messages.length);
    permitted = false;
    expect((await rawNestedCall(provider, reader, "read_lead_history", { ...own, cursor: first.next_cursor })).isError).toBe(true);
    permitted = true;
    const session = store.getSession(leadSessionId);
    store.updateSession(leadSessionId, { archived: true }, session.revision);
    for (const name of ["read_lead_history", "lead_status", "read_lead", "get_lead_queue_status"]) {
      expect((await rawNestedCall(provider, reader, name, own)).isError).toBe(true);
    }
  });

  it("validates a worker batch before dispatch and stops invoking the host after the hard limit", async () => {
    const fixture = await createFixture({
      ...DEFAULT_COLLABORATION_SETTINGS,
      workerSoftLimit: 1,
      workerHardLimit: 2
    });
    await nestedCall(
      fixture.provider,
      context(fixture.store, fixture.leadSessionId, "e"),
      "start_goal",
      { title: "Bounded batch", objective: "Respect the machine hard limit." }
    );
    const duplicate = await rawNestedCall(
      fixture.provider,
      context(fixture.store, fixture.leadSessionId, "f"),
      "create_workers",
      {
        workers: [
          { label: "Same", role: "one", assignment: "one" },
          { label: "same", role: "two", assignment: "two" }
        ]
      }
    );
    expect(errorData(duplicate)).toMatchObject({ errorCode: "INVALID_ARGS" });
    expect(fixture.store.listCollaborationWorkers()).toHaveLength(0);

    const batch = await nestedCall(
      fixture.provider,
      context(fixture.store, fixture.leadSessionId, "1"),
      "create_workers",
      {
        workers: [
          { label: "One", role: "builder", assignment: "Build one." },
          { label: "Two", role: "builder", assignment: "Build two." },
          { label: "Three", role: "builder", assignment: "Build three." },
          { label: "Four", role: "builder", assignment: "Build four." }
        ]
      }
    ) as {
      request_count: number;
      attempted_count: number;
      dispatched_count: number;
      skipped_count: number;
      results: readonly Record<string, unknown>[];
    };
    expect(batch).toMatchObject({
      request_count: 4,
      attempted_count: 3,
      dispatched_count: 2,
      skipped_count: 1
    });
    expect(batch.results).toEqual([
      expect.objectContaining({ index: 0, ok: true }),
      expect.objectContaining({ index: 1, ok: true }),
      expect.objectContaining({ index: 2, ok: false, error_code: "WORKER_HARD_LIMIT_REACHED" }),
      expect.objectContaining({ index: 3, ok: false, skipped: true, error_code: "WORKER_HARD_LIMIT_REACHED" })
    ]);
    expect(fixture.store.listCollaborationWorkers()).toHaveLength(2);
    expect(fixture.store.listSessions({ includeArchived: true, includeDeleted: true })).toHaveLength(3);
  });

  it("reports queue_position, queued_count and empty vs populated other_queued_messages on send_to_worker", async () => {
    const { store, provider, leadSessionId } = await createFixture();
    const lead = (seed: string) => context(store, leadSessionId, seed);
    await nestedCall(provider, lead("a"), "start_goal", { title: "Backlog receipts", objective: "Distinguish zero backlog from missing snapshot." });
    const { worker } = await nestedCall(provider, lead("b"), "create_worker", { label: "Coder", role: "implement" }) as { worker: PublicWorker };
    const sessionId = worker.session_id!;
    store.setQueuePaused({ sessionId, paused: true, traceId: "pause-for-backlog-test" });

    const first = await nestedCall(provider, lead("c"), "send_to_worker", {
      worker_id: worker.id,
      message: "First order\nwith extra details"
    }) as Record<string, unknown>;
    expect(first).toMatchObject({
      worker_id: worker.id,
      worker_session_id: sessionId,
      queue_position: 0,
      queued_count: 1,
      other_queued_messages: []
    });

    const second = await nestedCall(provider, lead("d"), "send_to_worker", {
      worker_id: worker.id,
      message: "Follow-up order"
    }) as Record<string, unknown>;
    expect(second).toMatchObject({
      worker_id: worker.id,
      worker_session_id: sessionId,
      queue_position: 1,
      queued_count: 2,
      other_queued_messages: [
        {
          queued_message_id: first["queued_message_id"],
          position: 0,
          starts: "First order with extra details",
          consuming: false
        }
      ]
    });
  });

  it("applies the saved owner defaultWorkerPermissionMode when create_worker omits permission_mode", async () => {
    const { store, provider, leadSessionId } = await createFixture({
      ...DEFAULT_COLLABORATION_SETTINGS,
      defaultWorkerPermissionMode: "auto"
    });
    const lead = (seed: string) => context(store, leadSessionId, seed);
    await nestedCall(provider, lead("1"), "start_goal", {
      title: "Default permission goal",
      objective: "Verify saved Worker permission preference"
    });

    const { worker: autoWorker } = await nestedCall(provider, lead("2"), "create_worker", {
      label: "Default Auto",
      role: "builder"
    }) as { worker: PublicWorker };
    expect(store.getCollaborationWorker(autoWorker.id).permissionMode).toBe("auto");
    expect(store.getSession(autoWorker.session_id!).descriptor.permissionMode).toBe("auto");

    const { worker: explicitWorker } = await nestedCall(provider, lead("3"), "create_worker", {
      label: "Explicit Ask",
      role: "reviewer",
      permission_mode: "ask"
    }) as { worker: PublicWorker };
    expect(store.getCollaborationWorker(explicitWorker.id).permissionMode).toBe("ask");
    const escalated = await rawNestedCall(provider, lead("4"), "create_worker", {
      label: "Unapproved Full", role: "builder", permission_mode: "bypassPermissions"
    });
    expect(errorData(escalated)).toMatchObject({ errorCode: "AuthorizationError", message: expect.stringContaining("approved by the owner") });
    expect(store.listCollaborationWorkers()).toHaveLength(2);
  });

  it.each([undefined, "acceptEdits"] as const)("asks instead of inheriting full Lead access when the owner preference is missing or unsupported (%s)", async saved => {
    const { store, provider, leadSessionId } = await createFixture({
      ...DEFAULT_COLLABORATION_SETTINGS,
      ...(saved ? { defaultWorkerPermissionMode: saved } : {})
    }, undefined, ["ask", "auto", "bypassPermissions"], "bypassPermissions");
    const lead = (seed: string) => context(store, leadSessionId, seed);
    await nestedCall(provider, lead("1"), "start_goal", {
      title: "Unsupported default permission goal",
      objective: "Fallback when target backend lacks acceptEdits"
    });

    const { worker: fallbackWorker } = await nestedCall(provider, lead("2"), "create_worker", {
      label: "Fallback Ask",
      role: "builder"
    }) as { worker: PublicWorker };
    expect(store.getCollaborationWorker(fallbackWorker.id).permissionMode).toBe("ask");
    expect(store.getSession(fallbackWorker.session_id!).descriptor.permissionMode).toBe("ask");
    const elevated = await rawNestedCall(provider, lead("3"), "create_worker", {
      label: "Unapproved Auto", role: "builder", permission_mode: "auto"
    });
    expect(errorData(elevated)).toMatchObject({ errorCode: "AuthorizationError", message: expect.stringContaining("approved by the owner") });
    expect(store.listCollaborationWorkers()).toHaveLength(1);
  });
});

async function createFixture(
  settings: CollaborationSettings = DEFAULT_COLLABORATION_SETTINGS,
  assertWorkerAdmission?: (leadId: string) => void,
  permissionModes?: readonly ("ask" | "acceptEdits" | "auto" | "bypassPermissions")[],
  leadPermissionMode: "ask" | "bypassPermissions" = "ask"
) {
  const directory = mkdtempSync(join(tmpdir(), "joko-collaboration-tools-"));
  const store = new OperationalStore(join(directory, "operational.db"));
  const artifacts = new ArtifactStore({
    rootDirectory: join(directory, "artifacts"),
    repository: new OperationalArtifactRepository(store),
    ingestRoots: [directory]
  });
  await artifacts.initialize();
  const profile = permissionModes === undefined ? PI_LIKE_PROFILE : {
    ...PI_LIKE_PROFILE,
    capabilities: PI_LIKE_PROFILE.capabilities.map((capability) =>
      capability.key === "permission.modes"
        ? { key: "permission.modes", supported: true, options: [...permissionModes] }
        : capability
    )
  };
  const adapter = new FakeBackendAdapter(profile);
  const host = new SessionHost(store, artifacts, [adapter]);
  await host.initialize();
  await host.registerTarget({
    id: "target-one",
    backendId: PI_LIKE_PROFILE.id,
    displayName: "Collaboration target",
    workspaceRoot: directory,
    managed: true,
    trusted: true
  });
  const connection = store.createConnection({
    id: "collaboration-tool-test-connection",
    name: "Collaboration tool test",
    authKeyDigest: "digest"
  });
  const leadSessionId = (await host.createSession({
    operationId: "create-collaboration-tool-lead",
    connection,
    targetId: "target-one",
    title: "Lead",
    fastMode: false,
    permissionMode: leadPermissionMode,
    planMode: false
  })).value.sessionId;
  const manager = new CollaborationGoalManager({ store, sessionHost: host, readSettings: () => settings, ...(assertWorkerAdmission ? { assertWorkerAdmission } : {}) });
  await manager.initialize();
  const provider = new CollaborationToolBridgeProvider({ store, manager });
  cleanups.push(async () => {
    await manager.close();
    await host.dispose();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, host, manager, provider, leadSessionId, adapter };
}

function rootContext(store: OperationalStore, sessionId: string, seed: string): BridgeToolCallContext {
  const item = store.listQueueItems({ sessionId, states: ["dispatching", "backend_accepted"], limit: 1 })[0];
  return { ...context(store, sessionId, seed), assertNativeRoot: () => {},
    ...(item?.attemptId ? { inputQueueItem: { id: item.id, runId: item.runId, attemptId: item.attemptId } } : {}) };
}

function context(store: OperationalStore, sessionId: string, seed: string): BridgeToolCallContext {
  const session = store.getSession(sessionId).descriptor;
  return {
    sessionId,
    targetId: session.targetId,
    generation: session.binding.generation,
    providerGeneration: 1,
    requestIdentity: seed.padEnd(64, seed),
    effectIdentity: seed.padEnd(64, seed),
    requestBodyHash: `sha256:${seed.padEnd(64, seed)}`
  };
}

async function nestedCall(
  provider: CollaborationToolBridgeProvider,
  callContext: BridgeToolCallContext,
  name: string,
  args: Readonly<Record<string, unknown>>
): Promise<unknown> {
  return resultData(await rawNestedCall(provider, callContext, name, args));
}

function rawNestedCall(
  provider: CollaborationToolBridgeProvider,
  callContext: BridgeToolCallContext,
  name: string,
  args: Readonly<Record<string, unknown>>
): Promise<McpCallResult> {
  return provider.callTool("call_tool", { name, args }, undefined, callContext);
}

function resultData(result: McpCallResult): unknown {
  expect(result.isError, JSON.stringify(result.structuredContent)).toBe(false);
  return result.structuredContent?.["data"];
}

function errorData(result: McpCallResult): Readonly<Record<string, unknown>> {
  expect(result.isError).toBe(true);
  return result.structuredContent ?? {};
}

interface PublicTree {
  readonly goal: { readonly id: string; readonly status: string; readonly lead_session_id: string };
  readonly queue: readonly unknown[];
}

interface PublicWorker {
  readonly id: string;
  readonly goal_id: string;
  readonly session_id: string | null;
  readonly label: string;
  readonly role: string;
  readonly runtime_released: boolean;
}
