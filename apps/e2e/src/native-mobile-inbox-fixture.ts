import { create } from "@bufbuild/protobuf";
import { ScheduleSessionMode, SnapshotScopeSchema } from "@joko/contracts";
import { expect } from "vitest";
import { waitFor, type OrchestratorE2eFixture, type PairedClient } from "./fixture.js";
import { createManualScheduleMutation, createSessionMutation, scheduleIdFrom, sessionIdFrom, submit } from "./operations.js";

export async function provisionOfflineTaskRead(fixture: OrchestratorE2eFixture, manager: PairedClient, backendId: string,
  connectionId: string) {
  const title = "Review the offline report";
  const targetId = fixture.targetId(backendId);
  const apply = (mutation: Parameters<typeof submit>[2]) => submit(manager.clients.operation, manager.connectionId, mutation);
  const sessionId = sessionIdFrom(await apply(createSessionMutation({ backendId, targetId, displayName: title })));
  const scheduleId = scheduleIdFrom(await apply(createManualScheduleMutation({ backendId, targetId, sessionId,
    sessionMode: ScheduleSessionMode.BOUND, text: "Report on this task." })));
  const { store } = fixture.application;
  const at = Date.now();
  const result = (runId: string) => store.recordScheduleOccurrence({ scheduleId, sessionId, runId,
    firedAt: at - 1, finishedAt: at, status: "failed" }).id;
  const original = result("offline-swipe-original");
  const scope = create(SnapshotScopeSchema, { kind: { case: "owner", value: {} } });
  const read = async (viewer: PairedClient) => {
    const owner = (await viewer.clients.event.getSnapshot({ scope })).snapshot!;
    const task = owner.sessions.find(item => item.sessionId === sessionId)!;
    const runs = owner.schedules.find(item => item.scheduleId === scheduleId)!.recentRuns;
    expect(task).toMatchObject({ displayName: title, targetId, backendId, pinned: false, archived: false,
      inboxCompletion: { keepOpen: true, retentionKey: expect.any(String) } });
    expect(task.inboxCompletion?.handledAt).toBeUndefined();
    expect(task.attention?.unread).not.toBe(true);
    return { task, owner, runs };
  };
  const initial = await read(manager);
  expect(initial.runs).toMatchObject([{ sessionId, triggerId: String(original) }]);
  expect(initial.runs[0]!.readAt).toBeUndefined();
  const receipts = () => store.listOperations({ sessionId, kind: "applyOfflineInboxIntent" });
  const unread = (id: bigint) => {
    const current = store.getScheduleRun(id);
    expect(current.readAt).toBeUndefined();
    expect(current.failureDismissedAt).toBeUndefined();
  };
  let later: bigint | undefined;
  const verifyQueued = () => {
    expect(receipts()).toHaveLength(0);
    unread(original);
    if (later !== undefined) unread(later);
  };
  return {
    title, sessionId, scheduleId, triggerId: String(original), read, verifyQueued,
    arriveWhileOffline() {
      verifyQueued();
      expect(later).toBeUndefined();
      // Same schedule and millisecond. A time range cannot identify which one was seen.
      later = result("offline-swipe-later");
      verifyQueued();
    },
    async verifyReconnected() {
      if (later === undefined) throw new Error("Missing the later unread result.");
      const operations = await waitFor(async () => receipts(), rows => rows.some(row => row.status === "completed"),
        "the original paired phone's inbox receipt", 40_000);
      expect(operations).toMatchObject([{ connectionId, status: "completed" }]);
      expect(store.getScheduleRun(original)).toMatchObject({ readAt: expect.any(Number), failureDismissedAt: expect.any(Number) });
      unread(later);
      const { task, runs } = await read(manager);
      expect(task.nativeBinding).toEqual(initial.task.nativeBinding);
      expect(runs.map(item => [item.triggerId, !!item.readAt, !!item.failureDismissedAt])).toEqual([
        [String(later), false, false], [String(original), true, true]
      ]);
      expect(store.listRuns({ sessionId })).toEqual([]);
      expect(store.listQueueItems({ sessionId })).toEqual([]);
      return operations[0]!.id;
    }
  };
}
