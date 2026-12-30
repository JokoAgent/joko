import { create } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { expect, it, vi } from "vitest";
import { OperationSchema, OperationState, SessionAttentionAcknowledgementIntent } from "./gen/joko/v1/operation_pb.js";
import { EntityKind } from "./gen/joko/v1/common_pb.js";
import { ScheduleSchema, ScheduleState, SessionSchema } from "./gen/joko/v1/runtime_pb.js";
import { classifyTaskInbox, inboxCompletionView, retainedInboxCompletion } from "./task-inbox.js";
import { OfflineInboxJournal, offlineInboxDecision, offlineInboxMutation, offlineInboxOwner, offlineInboxProfileKeyPrefix, type OfflineInboxEntry } from "./offline-task-inbox.js";

const owner = offlineInboxOwner("profile", "connection", "server", "device")!;
const entry: OfflineInboxEntry = { sessionId: "task", backendId: "backend", targetId: "target", generation: "3",
  activityAt: 100, userInputAt: 90, operationId: "first", createdAt: 12_345, sent: false, choice: "indefinitely" };
const anchor = { ...entry, archived: false, allowed: true };

it("keeps live actions ahead of project mute and honors only the latest inbox policy", () => {
  const task = { archived: false, subscribed: false, teammate: false, awaiting: false, running: false, unread: true,
    projectMuted: true, activityAt: 120, lastUserInputAt: 100, inboxCompletion: { showCompleted: false } };
  const classify = (change: Partial<Parameters<typeof classifyTaskInbox>[0]>) => classifyTaskInbox({ ...task, ...change }, 125);
  expect(classify({})).toBeUndefined();
  expect(classify({ awaiting: true })).toBe("inbox");
  expect(classify({ running: true })).toBe("working");
  expect(classify({ inboxPolicy: "notify", inboxAutoRunHoldUntil: 130 })).toBe("inbox");
  expect(classify({ inboxPolicy: "silent", inboxAutoRunHoldUntil: 130 })).toBe("working");
  expect(classify({ inboxPolicy: "silent", unread: false })).toBe("inbox");
  for (const activityAt of [100, 99, NaN, undefined]) expect(classify({ inboxPolicy: "silent", activityAt })).toBeUndefined();
  const handled = { inboxPolicy: "silent" as const, inboxCompletion: { showCompleted: true, handledAt: 125 } };
  expect(classify(handled)).toBe("archived");
  expect(classify({ ...handled, subscribed: true })).toBeUndefined();
  expect(classify({ ...handled, running: true })).toBe("working");
  expect(classify({ ...handled, teammate: true })).toBeUndefined();
  expect(classify({ ...handled, snooze: {} })).toBe("snoozed");
});

function storage() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) };
}
function receipt(row: OfflineInboxEntry, connectionId = "connection") {
  return create(OperationSchema, { operationId: row.operationId, connectionId, state: OperationState.SUCCEEDED,
    mutation: { payload: { case: "applyOfflineInboxIntent", value: offlineInboxMutation(row) } },
    result: { payload: { case: "acknowledgement", value: {} } } });
}
const signal = () => new AbortController().signal;

it("keeps an offline inbox read separate from snooze and replays only the observed cursor and schedule results", async () => {
  const driver = storage(), journal = new OfflineInboxJournal(driver, owner);
  const cursor = { generation: "0", sequence: "9007199254740993", opaqueToken: "observed", error: true };
  const runs = [{ scheduleId: "schedule", triggerId: "9007199254740995" }];
  const read = { ...entry, operationId: "explicit-read", retentionKey: "binding", choice: { cursor, runs } };
  await journal.queue(entry, false);
  await journal.queue(read, false);
  const fresh = new OfflineInboxJournal(driver, owner);
  expect(await fresh.list()).toEqual([entry, read]);
  const intent = offlineInboxMutation(read);
  expect(intent.choice).toMatchObject({ case: "read", value: { throughCursor: { generation: 0n, sequence: 9007199254740993n, opaqueToken: "observed" },
    intent: SessionAttentionAcknowledgementIntent.EXPLICIT, runs: [{ ...runs[0], dismissFailure: true }] } });
  expect(offlineInboxDecision(intent, { ...anchor, retentionKey: "binding" }, 500)).toBe("apply");
  expect(offlineInboxDecision(intent, { ...anchor, retentionKey: "changed" }, 500)).toBe("superseded");
  expect(offlineInboxDecision(intent, { ...anchor, retentionKey: "binding", activityAt: 101 }, 500)).toBe("superseded");
  for (const choice of [{ runs: [] }, { cursor: { ...cursor, sequence: "0" }, runs }, { runs: [...runs, ...runs] }]) {
    await expect(journal.queue({ ...read, choice }, false)).rejects.toThrow("identity");
  }
  await fresh.cancel(entry.operationId);
  const submit = vi.fn(async () => receipt({ ...read, choice: { runs } }));
  await fresh.replay("connection", signal(), { read: vi.fn(), submit, definitive: () => false });
  expect(submit).toHaveBeenCalledExactlyOnceWith(read.operationId, intent);
  expect(await fresh.list()).toEqual([{ ...read, sent: true }]);
  const unconfirmed = receipt(read);
  unconfirmed.result = undefined;
  await fresh.replay("connection", signal(), { read: async () => unconfirmed, submit, definitive: () => false });
  expect(await fresh.list()).toEqual([{ ...read, sent: true }]);
  await fresh.replay("connection", signal(), { read: async () => receipt(read), submit, definitive: () => false });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(await fresh.list()).toEqual([]);
});

it("keeps a retained inbox completion bound to the task generation and the pin or followed schedule revision", () => {
  const task = create(SessionSchema, { sessionId: "task", backendId: "backend", targetId: "target", nativeBinding: { runtimeGeneration: 3n },
    lastActivityAt: timestampFromMs(100), lastUserInputAt: timestampFromMs(90), inboxSnoozeAllowed: true, version: { revision: { value: 4n } },
    automationOrigin: { scheduleId: "enabled" } });
  const schedule = create(ScheduleSchema, { scheduleId: "enabled", sessionId: "other", state: ScheduleState.ENABLED, version: { revision: { value: 15n } } });
  const mutation = retainedInboxCompletion(task, [schedule], 3n, 125);
  expect(mutation?.preconditions).toMatchObject([{ entity: { kind: EntityKind.SESSION, id: "task" }, expectedRevision: { value: 4n }, expectedGeneration: 3n },
    { entity: { kind: EntityKind.SCHEDULE, id: "enabled" }, expectedRevision: { value: 15n } }]);
  expect(mutation?.payload).toMatchObject({ case: "applyOfflineInboxIntent", value: { sessionId: "task", targetId: "target", backendId: "backend",
    runtimeGeneration: 3n, basedOnActivityAt: timestampFromMs(125), basedOnUserInputAt: timestampFromMs(90), choice: { case: "complete", value: true } } });
  expect(retainedInboxCompletion(task, [{ ...schedule, state: ScheduleState.DISABLED }], 3n, 125)).toBeUndefined();
  expect(retainedInboxCompletion(task, [{ ...schedule, version: undefined }], 3n, 125)).toBeUndefined();
  expect(retainedInboxCompletion(task, [], 3n, 125)).toBeUndefined();
  expect(retainedInboxCompletion({ ...task, pinned: true }, [], 4n, 125)).toBeUndefined();
  expect(retainedInboxCompletion({ ...task, pinned: true }, [], 3n, 125)?.preconditions).toMatchObject([
    { entity: { kind: EntityKind.SESSION, id: "task" }, expectedRevision: { value: 4n }, expectedGeneration: 3n }]);
});

it("evaluates the original host clocks, task generation and current eligibility for snooze, wake and complete", () => {
  const decide = (choice: OfflineInboxEntry["choice"], overrides: Partial<typeof anchor> & { snooze?: { until?: number } } = {}) =>
    offlineInboxDecision(offlineInboxMutation({ ...entry, choice }), { ...anchor, ...overrides }, 500);
  expect(decide("complete")).toBe("apply");
  expect(decide("complete", { activityAt: 101 })).toBe("superseded");
  expect(decide("complete", { userInputAt: 91 })).toBe("superseded");
  expect(decide("indefinitely", { activityAt: 101 })).toBe("apply");
  expect(decide("indefinitely", { userInputAt: 91 })).toBe("superseded");
  expect(decide("indefinitely", { snooze: {} })).toBe("unchanged");
  expect(decide("wake", { userInputAt: 91, snooze: {} })).toBe("apply");
  expect(decide("wake")).toBe("unchanged");
  expect(decide(500)).toBe("superseded");
  expect(decide(501)).toBe("apply");
  expect(decide("complete", { archived: true, allowed: false })).toBe("unchanged");
  expect(decide("complete", { generation: "4", archived: true })).toBe("unavailable");
  expect(decide("complete", { targetId: "other" })).toBe("unavailable");
  expect(decide("indefinitely", { allowed: false })).toBe("unavailable");
});

it("coalesces unsent changes for one original owner, cancels a local snooze, and keeps independent writes", async () => {
  const driver = storage(), a = new OfflineInboxJournal(driver, owner), b = new OfflineInboxJournal(driver, owner);
  await Promise.all([a.queue(entry, false), b.queue({ ...entry, sessionId: "other", operationId: "second" }, false)]);
  expect(await a.list()).toHaveLength(2);
  await a.queue({ ...entry, operationId: "third", choice: "wake" }, false);
  expect((await b.list()).map(row => row.operationId)).toEqual(["second"]);
  expect(await new OfflineInboxJournal(driver, offlineInboxOwner("profile", "connection", "server", "new-device")!).list()).toEqual([]);
  await b.cancel("second");
  expect(await a.list()).toEqual([]);
  expect(a.key.startsWith(offlineInboxProfileKeyPrefix("profile"))).toBe(true);
  expect(a.key.startsWith(offlineInboxProfileKeyPrefix("prof"))).toBe(false);
  await b.queue(entry, false); await a.forget();
  expect(await b.list()).toEqual([]);
});

it("recovers a lost reply using only the original operation and verified terminal receipt", async () => {
  const driver = storage(), a = new OfflineInboxJournal(driver, owner);
  await a.queue(entry, false);
  const read = vi.fn(async () => receipt(entry)), submit = vi.fn(async () => { throw new Error("reply lost"); });
  await expect(a.replay("connection", signal(), { read, submit, definitive: () => false })).rejects.toThrow("reply lost");
  expect(read).not.toHaveBeenCalled();
  expect(await a.list()).toEqual([{ ...entry, sent: true }]);
  await a.cancel(entry.operationId);
  await expect(a.queue({ ...entry, operationId: "replacement", choice: "complete" }, false)).rejects.toThrow("awaiting");
  const remounted = new OfflineInboxJournal(driver, owner);
  for (const wrong of [receipt(entry, "other"), receipt({ ...entry, choice: "complete" }), { ...receipt(entry), state: OperationState.RUNNING }]) {
    expect(await remounted.replay("connection", signal(), { read: async () => wrong, submit, definitive: () => false })).toEqual({ applied: 0, rejected: 0 });
  }
  expect(await remounted.replay("connection", signal(), { read, submit, definitive: () => false })).toEqual({ applied: 1, rejected: 0 });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith("first");
  expect(await a.list()).toEqual([]);
});

it("reuses the claimed ID and original body after a confirmed missing operation and preserves unrelated rows on rejection", async () => {
  const journal = new OfflineInboxJournal(storage(), owner);
  await journal.queue(entry, false);
  await journal.replay("connection", signal(), { read: async () => undefined, submit: async () => undefined, definitive: () => false });
  const submit = vi.fn(async () => receipt(entry));
  expect(await journal.replay("connection", signal(), { read: async () => undefined, submit, definitive: () => false })).toEqual({ applied: 1, rejected: 0 });
  expect(submit).toHaveBeenCalledWith(entry.operationId, offlineInboxMutation(entry));
  await journal.queue(entry, false);
  await journal.queue({ ...entry, sessionId: "another", operationId: "second" }, false);
  expect(await journal.replay("connection", signal(), { read: async () => undefined, submit: async id => {
    if (id === "first") throw new Error("host precondition");
    return undefined;
  }, definitive: () => true })).toEqual({ applied: 0, rejected: 1 });
  expect((await journal.list()).map(row => row.operationId)).toEqual(["second"]);
});

it("keeps handled tasks live while a stale offline reopen cannot affect a later completion or another binding", async () => {
  const receipt = { keepOpen: true, showCompleted: true, handledAt: timestampFromMs(110), retentionKey: "original" };
  const task = create(SessionSchema, { sessionId: "task", backendId: "backend", targetId: "target", nativeBinding: { runtimeGeneration: 3n },
    lastActivityAt: timestampFromMs(100), lastUserInputAt: timestampFromMs(90), version: { revision: { value: 4n } }, inboxCompletion: receipt });
  const expected = inboxCompletionView(task);
  const reopen = retainedInboxCompletion(task, [], 3n, 100, expected);
  expect(reopen?.payload).toMatchObject({ case: "applyOfflineInboxIntent", value: { retentionKey: "original",
    choice: { case: "reopen", value: timestampFromMs(110) } } });
  expect(retainedInboxCompletion(task, [], 3n, 100, { ...expected!, handledAt: 109 })).toBeUndefined();
  expect(retainedInboxCompletion(task, [], 3n, 100, { ...expected!, retentionKey: "rebound" })).toBeUndefined();
  const signals = { awaiting: false, running: false, unread: false, subscribed: false, teammate: false, archived: false };
  const classify = (other: Partial<Parameters<typeof classifyTaskInbox>[0]>) => classifyTaskInbox({ ...signals, inboxCompletion: expected, ...other }, 100);
  expect(classify({})).toBe("archived");
  expect(task.archived).toBe(false);
  expect(classify({ running: true })).toBe("working");
  expect(classify({ unread: true })).toBe("inbox");
  expect(classify({ awaiting: true })).toBe("inbox");
  expect(classify({ snooze: {} })).toBe("snoozed");
  expect(classify({ teammate: true })).toBeUndefined();
  for (const kind of ["subscribed", "pinned"]) {
    expect(classify({ [kind]: true, inboxCompletion: { showCompleted: false } })).toBe("inbox");
    expect(classify({ [kind]: true, inboxCompletion: { showCompleted: false, handledAt: 110 } })).toBe(kind === "pinned" ? undefined : "working");
    expect(classify({ [kind]: true, inboxCompletion: undefined })).toBe(kind === "pinned" ? undefined : "working");
  }
  const driver = storage(), journal = new OfflineInboxJournal(driver, owner);
  await expect(journal.queue({ ...entry, choice: "reopen" }, false)).rejects.toThrow();
  const original = { ...entry, choice: "reopen" as const, handledAt: 110, retentionKey: "original" };
  await journal.queue(original, false);
  const [restored] = await new OfflineInboxJournal(driver, owner).list();
  const intent = offlineInboxMutation(restored!);
  expect(intent).toEqual(reopen?.payload.value);
  const current = { ...anchor, handledAt: 110, retentionKey: "original" };
  expect(offlineInboxDecision(intent, current, 500)).toBe("apply");
  for (const patch of [{ retentionKey: "other" }, { handledAt: 111 }, { archived: true }, { userInputAt: 99 }, { activityAt: 201 }]) {
    expect(offlineInboxDecision(intent, { ...current, ...patch }, 500)).toBe("superseded");
  }
});
