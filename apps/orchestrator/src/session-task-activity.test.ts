import { timestampMs } from "@bufbuild/protobuf/wkt";
import { TaskInboxPolicy } from "@joko/contracts";
import { inboxAutoRunHoldUntil } from "./task-inbox-auto-run.js";
import { sessionProjectionContext } from "./snapshot-projector.js";
import { toProtoSession } from "./proto-mapper.js";
import { OperationalStore } from "@joko/store";
import { afterEach, expect, it } from "vitest";
import { persistSessionTaskActivity, sessionTaskActivity, taskInboxActivity } from "./session-task-activity.js";
const stores: OperationalStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });
function fixture() {
  const store = new OperationalStore(":memory:"); stores.push(store);
  store.upsertBackend({ id: "backend", displayName: "Backend", version: "test", health: "healthy", adapterKind: "fixture", instanceGeneration: 0,
    installationState: "installed", authenticationState: "authenticated", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
  store.upsertTarget({ id: "target", backendId: "backend", displayName: "Target", workspaceRoot: process.cwd(), managed: false, trusted: true });
  store.createSession({ id: "session", backendId: "backend", targetId: "target", title: "Task", binding: { opaqueRef: "opaque", generation: 1 }, pinned: false,
    archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
  let sequence = 0;
  const run = (id: string, createdAt: number) => store.createRun({ id, sessionId: "session", source: "user", state: "completed", createdAt, startedAt: createdAt, endedAt: createdAt + 1 });
  const message = (runId: string, role: "user" | "assistant", text: string) => store.appendEvent({ id: `message-${++sequence}`, emittedAt: sequence,
    backendId: "backend", targetId: "target", sessionId: "session", generation: 1, runId, traceId: "test",
    payload: { type: "message_complete", role, blocks: [{ kind: "text", text }] } });
  return { store, run, message, read: () => sessionTaskActivity(store, store.getSession("session")) };
}
it("summarizes only the last assistant text of the exact current turn and clears it for a new reply-less Run", () => {
  const f = fixture(); f.run("old", 1); f.message("old", "user", "Old question"); f.message("old", "assistant", "Old reply");
  f.run("current", 3); f.message("current", "user", "Current question"); f.message("current", "assistant", "First paragraph"); f.message("current", "assistant", "Last\n answer");
  expect(f.read()?.completedReplySummary).toBe("Last answer");
  f.run("next", 5); f.message("next", "user", "Next question"); f.message("old", "assistant", "Late old reply");
  expect(f.read()).toMatchObject({ runId: "next", completedReplySummary: "" });
});
it("persists notification ownership before publication, rotates its Run fence and does not republish identical state", () => {
  const f = fixture(); f.run("run", 1); const events: string[] = [];
  const stop = f.store.subscribe(event => { if (event.payload.type === "session_changed") { events.push(event.id); expect(f.read()?.completionNotification).toBe("pending"); } });
  persistSessionTaskActivity(f.store, "session", { runId: "run", completionNotification: "pending", inboxPolicy: "silent" });
  persistSessionTaskActivity(f.store, "session", { runId: "run", completionNotification: "pending", inboxPolicy: "silent" });
  expect(events).toHaveLength(1); stop();
  persistSessionTaskActivity(f.store, "session", { runId: "run", completionNotification: "teammate" });
  expect(f.read()).toMatchObject({ completionNotification: "teammate", inboxPolicy: "silent" });
  f.run("next", 3); expect(f.read()).toMatchObject({ runId: "next", completionNotification: "none", inboxPolicy: "default" });
});

it("projects silent tasks and explicit notices only for the current run in both inbox readers", () => {
  const { store, run, message } = fixture();
  run("first", 10);
  message("first", "user", "Check");
  message("first", "assistant", "Checked");
  const wire = () => {
    const task = store.getSession("session");
    return toProtoSession(task, sessionProjectionContext(store, task, { inboxSnoozeAllowed: true })).taskActivity;
  };
  const local = () => taskInboxActivity(store, store.getSession("session"));
  persistSessionTaskActivity(store, "session", { runId: "first", inboxPolicy: "silent" });
  expect(wire()?.inboxPolicy).toBe(TaskInboxPolicy.SILENT);
  expect(local()).toMatchObject({ inboxPolicy: "silent", lastUserInputAt: 1 });
  persistSessionTaskActivity(store, "session", { runId: "first", inboxPolicy: "notify" });
  expect(wire()?.inboxPolicy).toBe(TaskInboxPolicy.NOTIFY);
  expect(local().inboxPolicy).toBe("notify");
  run("second", 20);
  expect(wire()?.inboxPolicy).toBe(TaskInboxPolicy.UNSPECIFIED);
  expect(local().inboxPolicy).toBeUndefined();
});

it("keeps the current reply after a page of unrelated activity and clears it on a later user message", () => {
  const f = fixture();
  f.run("old", 1); f.run("current", 2);
  f.message("current", "assistant", "Current answer");
  f.store.transaction(() => {
    for (let index = 0; index < 500; index++) f.store.appendEvent({
      id: `activity-${index}`, emittedAt: index + 10, backendId: "backend", targetId: "target", sessionId: "session",
      generation: 1, runId: "current", traceId: "test", payload: { type: "session_changed" }
    });
  });
  f.message("old", "assistant", "Late answer from another run");
  expect(f.read()?.completedReplySummary).toBe("Current answer");
  f.message("current", "user", "Follow-up");
  expect(f.read()?.completedReplySummary).toBe("");
});

function timedInboxFixture() {
  const f = fixture();
  const now = Date.now(), { store } = f;
  store.updateSession("session", { title: "Next check" }, store.getSession("session").revision, now);
  const bind = (id: string, nextRunAt?: number, kind: "interval" | "manual" = "interval", enabled = true) => {
    store.upsertSchedule({ id, name: "Check", targetId: "target", backendId: "backend",
      sessionMode: "bound", sessionId: "session", kind, enabled, timezone: "UTC", now,
      ...(kind === "interval" && { expression: "60000", anchorAt: now }),
      ...(nextRunAt !== undefined && { nextRunAt }),
      prompt: { text: "Check", images: [], files: [], mentions: [], disposition: "prompt" },
      overlapPolicy: "skip", misfirePolicy: "skip", executionSnapshot: {} });
  };
  return { ...f, bind, now, hold: (at = now) => inboxAutoRunHoldUntil(store, store.getSession("session").descriptor, at) };
}

it("holds an imminent timed follow-up through its grace period on the owning snapshot only", () => {
  const { store, now, bind, hold } = timedInboxFixture();
  bind("manual", undefined, "manual");
  bind("paused", now + 5_000, "interval", false);
  bind("later", now + 600_001);
  expect(hold()).toBeUndefined();
  bind("sync", now);
  expect(hold(now + 29_999)).toBe(now + 30_000);
  expect(hold(now + 30_000)).toBeUndefined();
  bind("first", now + 90_000);
  bind("boundary", now + 600_000);
  expect(hold(now + 659_999)).toBe(now + 660_000);
  expect(hold(now + 660_000)).toBeUndefined();
  const task = store.getSession("session");
  const owner = toProtoSession(task, sessionProjectionContext(store, task, { inboxSnoozeAllowed: true }));
  expect(timestampMs(owner.inboxAutoRunHoldUntil!)).toBe(now + 660_000);
  expect(toProtoSession(task, sessionProjectionContext(store, task)).inboxAutoRunHoldUntil).toBeUndefined();
  expect(store.listScheduleRuns("boundary")).toEqual([]);
  expect(store.getSession("session").revision).toBe(task.revision);
});

it("releases the timed follow-up for failures, requires a matching healthy check and respects only the latest explicit notice", () => {
  const { store, run, now, bind, hold } = timedInboxFixture();
  bind("bound", now + 60_000);
  const occurrence = (id: number, status: string, detail?: unknown) => store.recordScheduleOccurrence({
    scheduleId: "bound", sessionId: "session", runId: "check-" + id, status, firedAt: now + id, finishedAt: now + id, detail
  });
  const healthy = { status: "skipped", decision: "skip", checkSucceeded: true, timedOut: false, aborted: false,
    stdoutTruncated: false, exitCode: 2 };
  occurrence(1, "failed", { preRunHook: { decision: "block", status: "failed" } });
  expect(hold()).toBeUndefined();
  occurrence(2, "skipped", { preRunHook: { ...healthy, checkSource: "pr-status", exitCode: null } });
  expect(hold()).toBeUndefined();
  occurrence(3, "skipped", { preRunHook: healthy });
  expect(hold()).toBe(now + 120_000);
  occurrence(4, "interrupted");
  expect(hold()).toBeUndefined();
  occurrence(5, "completed");
  expect(hold()).toBe(now + 120_000);
  run("owner", now + 6);
  persistSessionTaskActivity(store, "session", { runId: "owner", inboxPolicy: "notify" });
  expect(hold()).toBeUndefined();
  run("replacement", now + 7);
  expect(hold()).toBe(now + 120_000);
});
