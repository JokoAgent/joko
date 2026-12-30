import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { create } from "@bufbuild/protobuf";
import { timestampFromDate, timestampFromMs, timestampMs } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { inboxCompletionView, inboxCompletionTime, OperationMutationSchema, OperationState, retainedInboxCompletion, ScheduleSessionMode, SessionAttentionAcknowledgementIntent, SnapshotScopeSchema } from "@joko/contracts";
import { TaskShareStore } from "@joko/store";
import { PI_LIKE_PROFILE } from "@joko/testkit";
import { chromium } from "playwright-core";
import { expect, it, vi } from "vitest";
import { offlineInboxMutation, type InboxTaskAnchor, type InboxReadChoice } from "@joko/contracts";
import { provisionOfflineTaskRead } from "./native-mobile-inbox-fixture.js";
import { closeCompactNavigationDrawer, OrchestratorE2eFixture, pairMountedNode, PromptRecordingFakeAdapter,
  reconnectSavedMountedNode, routeFixtureDiscovery, waitFor, waitForMountedConnection } from "./fixture.js";
import { archiveMutation, createManualScheduleMutation, createSessionMutation, pinMutation, scheduleIdFrom, sendInputMutation, sessionIdFrom, submit, triggerScheduleMutation } from "./operations.js";

it("shares the exact snoozed task between paired owners and wakes it when a new prompt is accepted", async () => {
  const fixture = await OrchestratorE2eFixture.start({ profiles: [PI_LIKE_PROFILE] });
  try {
    const desktop = await fixture.pair("Inbox desktop");
    const mobile = await fixture.pair("Inbox phone");
    const sessionId = sessionIdFrom(await submit(desktop.clients.operation, desktop.connectionId,
      createSessionMutation({ backendId: PI_LIKE_PROFILE.id, targetId: fixture.targetId(), displayName: "Owned Inbox task" })));
    const scope = create(SnapshotScopeSchema, { kind: { case: "owner", value: {} } });
    const read = async () => (await mobile.clients.event.getSnapshot({ scope })).snapshot?.sessions.find(task => task.sessionId === sessionId);
    expect(await read()).toMatchObject({ inboxSnoozeAllowed: true });
    expect((await read())?.snooze).toBeUndefined();
    const snooze = (choice: "indefinitely" | "wake" | { seconds: bigint; nanos: number }) => create(OperationMutationSchema, {
      payload: { case: "setSessionSnooze", value: { sessionId, choice: typeof choice === "string"
        ? { case: choice, value: true } : { case: "until", value: choice } } }
    });
    await expect(fixture.anonymous.operation.submitOperation({
      operationId: "anonymous-snooze", connectionId: desktop.connectionId, mutation: snooze("indefinitely")
    })).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect((await submit(desktop.clients.operation, desktop.connectionId, snooze("indefinitely"))).state).toBe(OperationState.SUCCEEDED);
    const sleeping = await read();
    expect(sleeping?.snooze?.setAt).toBeDefined();
    expect(sleeping?.snooze?.until).toBeUndefined();
    expect((await submit(mobile.clients.operation, mobile.connectionId, snooze("wake"))).state).toBe(OperationState.SUCCEEDED);
    const until = timestampFromDate(new Date(Date.now() + 60 * 60_000));
    expect((await submit(desktop.clients.operation, desktop.connectionId, snooze(until))).state).toBe(OperationState.SUCCEEDED);
    expect((await read())?.snooze?.until).toMatchObject({ seconds: until.seconds, nanos: until.nanos });
    const originalClock = (await read())?.snooze?.setAt;
    if (originalClock === undefined) throw new Error("Task snooze did not supply its owner timestamp.");
    const setAt = Number(originalClock.seconds) * 1_000 + originalClock.nanos / 1_000_000;
    await waitFor(async () => Date.now(), now => now > setAt, "the next accepted timestamp");
    expect((await submit(mobile.clients.operation, mobile.connectionId,
      sendInputMutation(sessionId, (await read())!.nativeBinding!.runtimeGeneration, "Continue this task."))).state).toBe(OperationState.SUCCEEDED);
    expect((await read())?.snooze).toBeUndefined();

    const idleTask = sessionIdFrom(await submit(desktop.clients.operation, desktop.connectionId,
      createSessionMutation({ backendId: PI_LIKE_PROFILE.id, targetId: fixture.targetId() })));
    expect((await submit(desktop.clients.operation, desktop.connectionId, archiveMutation(idleTask, true))).state).toBe(OperationState.SUCCEEDED);
    const archived = (await mobile.clients.event.getSnapshot({ scope })).snapshot?.sessions.find(task => task.sessionId === idleTask);
    expect(archived).toMatchObject({ archived: true, inboxSnoozeAllowed: false });
  } finally { await fixture.close(); }
});

it("applies an offline inbox intent only to its original task and recovers the same durable receipt", async () => {
  const fixture = await OrchestratorE2eFixture.start({ profiles: [PI_LIKE_PROFILE] });
  try {
    const phone = await fixture.pair("Inbox phone"), other = await fixture.pair("Second owner");
    const id = sessionIdFrom(await submit(phone.clients.operation, phone.connectionId,
      createSessionMutation({ backendId: PI_LIKE_PROFILE.id, targetId: fixture.targetId() })));
    const scope = create(SnapshotScopeSchema, { kind: { case: "owner", value: {} } });
    const read = async () => (await phone.clients.event.getSnapshot({ scope })).snapshot!.sessions.find(task => task.sessionId === id)!;
    const intent = async (choice: "indefinitely" | "complete", wrongTarget = false) => {
      const row = await read();
      return create(OperationMutationSchema, { payload: { case: "applyOfflineInboxIntent", value: {
        sessionId: id, backendId: row.backendId, targetId: wrongTarget ? "different-target" : row.targetId,
        runtimeGeneration: row.nativeBinding!.runtimeGeneration, basedOnActivityAt: row.lastActivityAt,
        basedOnUserInputAt: row.lastUserInputAt, choice: { case: choice, value: true }
      } } });
    };
    const rejected = async (value: ReturnType<typeof submit>) => {
      try { expect((await value).state).toBe(OperationState.FAILED); }
      catch (error) {
        if (!(error instanceof ConnectError)) throw error;
        expect(error.code).toBe(Code.FailedPrecondition);
      }
    };
    const staleComplete = await intent("complete"), snooze = await intent("indefinitely");
    const first = await submit(phone.clients.operation, phone.connectionId, snooze, "offline-snooze");
    expect(first.state).toBe(OperationState.SUCCEEDED);
    expect((await read()).snooze?.setAt).toBeDefined();
    const recovered = (await phone.clients.operation.getOperation({ operationId: "offline-snooze" })).operation!;
    expect(recovered.mutation).toEqual(snooze);
    expect(recovered.connectionId).toBe(phone.connectionId);
    expect((await submit(phone.clients.operation, phone.connectionId, snooze, "offline-snooze")).state).toBe(OperationState.SUCCEEDED);
    await expect(other.clients.operation.submitOperation({ operationId: "wrong-device", connectionId: phone.connectionId, mutation: snooze }))
      .rejects.toMatchObject({ code: Code.PermissionDenied });
    await rejected(submit(phone.clients.operation, phone.connectionId, await intent("complete", true)));
    expect((await read()).archived).toBe(false);
    const stored = fixture.application.store.getSession(id);
    fixture.application.store.updateSession(id, { title: "More recent host activity" }, stored.revision, stored.descriptor.updatedAt + 1);
    expect((await read()).displayName).toBe("More recent host activity");
    await rejected(submit(phone.clients.operation, phone.connectionId, staleComplete));
    expect((await read()).archived).toBe(false);
    const complete = await intent("complete");
    const shares = new TaskShareStore(fixture.application.store);
    const share = shares.create({ shareId: "inbox-owned-share", sessionId: id, invitationSha256Hex: "a".repeat(64) });
    await rejected(submit(phone.clients.operation, phone.connectionId, complete));
    expect((await read()).archived).toBe(false);
    shares.end(share.shareId);
    expect((await submit(phone.clients.operation, phone.connectionId, complete, "offline-complete")).state).toBe(OperationState.SUCCEEDED);
    expect((await read()).archived).toBe(true);
    expect((await phone.clients.operation.getOperation({ operationId: "offline-complete" })).operation?.mutation).toEqual(complete);
    await rejected(submit(phone.clients.operation, phone.connectionId, await intent("complete", true)));
  } finally { await fixture.close(); }
});

it("reads only the scheduled result in the paired phone's offline inbox even without task attention", async () => {
  const fixture = await OrchestratorE2eFixture.start({ profiles: [PI_LIKE_PROFILE] });
  try {
    const manager = await fixture.pair("Schedule manager"), phone = await fixture.pair("Inbox phone");
    const result = await provisionOfflineTaskRead(fixture, manager, fixture.adapter().id, phone.connectionId);
    const { owner, task } = await result.read(phone);
    const { mobileInboxRead } = await vi.importActual<{
      mobileInboxRead(snapshot: typeof owner, session: typeof task): InboxTaskAnchor & { choice: InboxReadChoice } | undefined;
    }>("../../mobile/src/mobile-session-attention.js");
    const original = mobileInboxRead(owner, task)!;
    expect(original.choice).toEqual({ cursor: undefined, runs: [{ scheduleId: result.scheduleId, triggerId: result.triggerId }] });
    const operationId = "paired-offline-read";
    const mutation = create(OperationMutationSchema, { payload: { case: "applyOfflineInboxIntent",
      value: offlineInboxMutation({ ...original, operationId, createdAt: Date.now(), sent: false }) } });
    result.arriveWhileOffline();
    const apply = () => submit(phone.clients.operation, phone.connectionId, mutation, operationId);
    expect((await apply()).state).toBe(OperationState.SUCCEEDED);
    expect((await apply()).result?.payload.case).toBe("acknowledgement");
    expect(await result.verifyReconnected()).toBe(operationId);
    expect((await phone.clients.operation.getOperation({ operationId })).operation?.mutation).toEqual(mutation);
    const current = await result.read(phone);
    const next = mobileInboxRead(current.owner, current.task)!;
    expect(next.choice.runs).toHaveLength(1);
    expect(next.choice.runs[0]!.triggerId).not.toBe(result.triggerId);
  } finally { await fixture.close(); }
});

it("marks only the observed offline inbox cursor and named schedule runs read without completing the task", async () => {
  const profile = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "session.attention", supported: true as const }] };
  const fixture = await OrchestratorE2eFixture.start({ profiles: [profile] });
  try {
    const phone = await fixture.pair("Inbox phone"), { store } = fixture.application;
    const apply = (mutation: Parameters<typeof submit>[2], id?: string) => submit(phone.clients.operation, phone.connectionId, mutation, id);
    const backendId = fixture.adapter().id, targetId = fixture.targetId();
    const createTask = async () => sessionIdFrom(await apply(createSessionMutation({ backendId, targetId })));
    const sessionId = await createTask(), other = await createTask();
    const scheduleId = scheduleIdFrom(await apply(createManualScheduleMutation({ backendId, targetId, sessionId,
      sessionMode: ScheduleSessionMode.BOUND, text: "Report on this task." })));
    const scope = create(SnapshotScopeSchema, { kind: { case: "owner", value: {} } });
    const read = async () => (await phone.clients.event.getSnapshot({ scope })).snapshot!.sessions.find(task => task.sessionId === sessionId)!;
    const runtimeGeneration = (await read()).nativeBinding!.runtimeGeneration;
    const reminder = (traceId: string) => store.appendEvent({ sessionId, backendId, targetId, generation: Number(runtimeGeneration),
      traceId, payload: { type: "done", outcome: "completed" } });
    reminder("first-reminder");
    const original = await read(), at = inboxCompletionTime(original);
    const run = (id: string, runId: string) => store.recordScheduleOccurrence({ scheduleId, sessionId: id,
      runId, firedAt: at - 1, finishedAt: at, status: "failed" }).id;
    const seen = run(sessionId, "observed"), foreign = run(other, "another-task"), later = run(sessionId, "unseen-same-time");
    const mark = (ids: bigint[], retentionKey = original.inboxCompletion!.retentionKey, expected = original,
      intent = SessionAttentionAcknowledgementIntent.VIEWED) => create(OperationMutationSchema, {
      payload: { case: "applyOfflineInboxIntent", value: { sessionId, backendId, targetId, runtimeGeneration, retentionKey,
        basedOnActivityAt: timestampFromMs(inboxCompletionTime(expected)), basedOnUserInputAt: expected.lastUserInputAt,
        choice: { case: "read", value: { throughCursor: expected.attention!.attentionCursor, intent,
          runs: ids.map(id => ({ scheduleId, triggerId: String(id), dismissFailure: true })) } } } }
    });
    await expect(apply(mark([seen, foreign]))).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(apply(mark([seen], "another-binding"))).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(store.getScheduleRun(seen).readAt).toBeUndefined();
    expect(store.getSessionAttention(sessionId).unread).toBe(true);
    const intent = mark([seen]), operationId = "read-task-reminder";
    expect((await apply(intent, operationId)).state).toBe(OperationState.SUCCEEDED);
    expect((await phone.clients.operation.getOperation({ operationId })).operation?.mutation).toEqual(intent);
    expect(store.getScheduleRun(seen)).toMatchObject({ readAt: expect.any(Number), failureDismissedAt: expect.any(Number) });
    expect((await read()).attention?.unread).toBe(false);
    expect((await read()).archived).toBe(false);
    expect((await read()).inboxCompletion?.handledAt).toBeUndefined();
    await waitFor(async () => Date.now(), now => now > at, "the next reminder");
    reminder("second-reminder");
    expect((await apply(intent, operationId)).state).toBe(OperationState.SUCCEEDED);
    await expect(apply(mark([later]))).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await read()).attention?.unread).toBe(true);
    for (const id of [foreign, later]) expect(store.getScheduleRun(id).readAt).toBeUndefined();
    store.appendEvent({ sessionId, backendId, targetId, generation: Number(runtimeGeneration),
      traceId: "explicit-error", payload: { type: "done", outcome: "failed" } });
    const error = await read();
    expect(store.getSessionAttention(sessionId)).toMatchObject({ kind: "error", unread: true });
    await expect(apply(mark([later], undefined, error))).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(store.getScheduleRun(later).readAt).toBeUndefined();
    expect((await read()).attention?.unread).toBe(true);
    const explicit = await apply(mark([later], undefined, error, SessionAttentionAcknowledgementIntent.EXPLICIT));
    expect(explicit.result?.payload.case).toBe("acknowledgement");
    expect(store.getScheduleRun(later).readAt).toEqual(expect.any(Number));
    expect(store.getScheduleRun(foreign).readAt).toBeUndefined();
    expect((await read()).attention?.unread).toBe(false);
  } finally { await fixture.close(); }
});

it.each(["pinned", "scheduled"] as const)("settles an offline inbox reminder for a %s task without archiving it", async kind => {
  const profile = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "session.attention", supported: true as const }] };
  const fixture = await OrchestratorE2eFixture.start({ profiles: [profile] });
  try {
    const phone = await fixture.pair("Inbox phone"), { store } = fixture.application;
    const apply = (mutation: Parameters<typeof submit>[2], id?: string) => submit(phone.clients.operation, phone.connectionId, mutation, id);
    const backendId = fixture.adapter().id, targetId = fixture.targetId();
    const sessionId = sessionIdFrom(await apply(createSessionMutation({ backendId, targetId })));
    let scheduleId: string | undefined;
    if (kind === "pinned") {
      expect((await apply(pinMutation(sessionId, true))).state).toBe(OperationState.SUCCEEDED);
    } else {
      scheduleId = scheduleIdFrom(await apply(createManualScheduleMutation({ backendId, targetId,
        sessionId, sessionMode: ScheduleSessionMode.BOUND, text: "Report on this task." })));
      await apply(triggerScheduleMutation(scheduleId));
      const observedSchedule = scheduleId;
      await waitFor(async () => store.countUnreadScheduleRuns(observedSchedule), count => count === 1, "the unread scheduled occurrence");
    }
    const scope = create(SnapshotScopeSchema, { kind: { case: "owner", value: {} } });
    const read = async () => (await phone.clients.event.getSnapshot({ scope })).snapshot!.sessions.find(task => task.sessionId === sessionId)!;
    const send = async (text: string) => {
      const before = await read();
      await apply(sendInputMutation(sessionId, before.nativeBinding!.runtimeGeneration, text));
      return waitFor(read, task => task.attention?.unread === true
        && task.attention.attentionCursor!.sequence > (before.attention?.attentionCursor?.sequence ?? 0n)
        && store.listRuns({ sessionId, activeOnly: true, limit: 1 }).length === 0, "the next terminal task reminder");
    };
    const complete = (task: Awaited<ReturnType<typeof read>>) => create(OperationMutationSchema, {
      payload: { case: "applyOfflineInboxIntent", value: { sessionId, backendId, targetId,
        runtimeGeneration: task.nativeBinding!.runtimeGeneration, basedOnUserInputAt: task.lastUserInputAt,
        basedOnActivityAt: timestampFromMs(Math.max(timestampMs(task.lastActivityAt!), timestampMs(task.attention!.updatedAt!))),
        choice: { case: "complete", value: true } } }
    });
    const first = await send("First reminder.");
    const old = complete(first);
    await waitFor(async () => Date.now(), at => at > Math.max(timestampMs(first.lastActivityAt!), timestampMs(first.attention!.updatedAt!)), "a later host event");
    store.appendEvent({ sessionId, backendId, targetId, generation: Number(first.nativeBinding!.runtimeGeneration),
      traceId: "later-terminal-reminder", payload: { type: "done", outcome: "completed" } });
    const latest = await read();
    expect(latest.lastUserInputAt).toEqual(first.lastUserInputAt);
    expect(latest.attention!.attentionCursor!.sequence).toBeGreaterThan(first.attention!.attentionCursor!.sequence);
    await expect(apply(old)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(store.getSessionAttention(sessionId).unread).toBe(true);
    const intent = complete(latest), operationId = "settle-reminder";
    let unseenHistory: bigint[] = [];
    if (scheduleId) {
      const observedAt = Math.max(timestampMs(latest.lastActivityAt!), timestampMs(latest.attention!.updatedAt!));
      const sibling = sessionIdFrom(await apply(createSessionMutation({ backendId, targetId })));
      unseenHistory = [
        store.recordScheduleOccurrence({ scheduleId, sessionId: sibling, runId: "other-task-occurrence",
          firedAt: observedAt - 1, finishedAt: observedAt, status: "completed" }).id,
        store.recordScheduleOccurrence({ scheduleId, sessionId, runId: "later-occurrence",
          firedAt: observedAt, finishedAt: observedAt + 1, status: "completed" }).id
      ];
    }
    expect((await apply(intent, operationId)).state).toBe(OperationState.SUCCEEDED);
    expect((await read()).archived).toBe(false);
    expect((await read()).inboxCompletion).toMatchObject({ keepOpen: true, showCompleted: false, handledAt: expect.anything() });
    expect(store.getSessionAttention(sessionId)).toMatchObject({ unread: false, readThroughCursor: latest.attention!.attentionCursor!.sequence });
    if (scheduleId) {
      expect(store.getSchedule(scheduleId).enabled).toBe(true);
      expect(store.countUnreadScheduleRuns(scheduleId)).toBe(unseenHistory.length);
      for (const id of unseenHistory) expect(store.getScheduleRun(id).readAt).toBeUndefined();
    } else expect((await read()).pinned).toBe(true);
    await send("New reminder after completion.");
    expect((await read()).inboxCompletion?.handledAt).toBeUndefined();
    expect((await apply(intent, operationId)).state).toBe(OperationState.SUCCEEDED);
    expect(store.getSessionAttention(sessionId).unread).toBe(true);
    expect((await phone.clients.operation.getOperation({ operationId })).operation?.mutation).toEqual(intent);
    expect(store.findSessionLifecycleCleanup(operationId)).toBeUndefined();

    const snapshot = (await phone.clients.event.getSnapshot({ scope })).snapshot!;
    const observed = snapshot.sessions.find(task => task.sessionId === sessionId)!;
    const online = retainedInboxCompletion(observed, snapshot.schedules, observed.nativeBinding!.runtimeGeneration, inboxCompletionTime(observed), inboxCompletionView(observed));
    if (!online) throw new Error("The owner snapshot must identify the retained inbox task before the other device changes it.");
    const desktop = await fixture.pair("Inbox desktop");
    const release = scheduleId ? create(OperationMutationSchema, {
      payload: { case: "setScheduleEnabled", value: { scheduleId, enabled: false } }
    }) : pinMutation(sessionId, false);
    expect((await submit(desktop.clients.operation, desktop.connectionId, release)).state).toBe(OperationState.SUCCEEDED);
    await expect(apply(online, "stale-online-completion")).rejects.toMatchObject({ code: Code.Aborted });
    expect((await read()).archived).toBe(false);
    expect(store.getSessionAttention(sessionId).unread).toBe(true);
    expect(store.findSessionLifecycleCleanup("stale-online-completion")).toBeUndefined();
  } finally { await fixture.close(); }
});

const browserPath = process.env["JOKO_BROWSER_EXECUTABLE"]?.trim();
const webDirectory = process.env["JOKO_MOUNTED_WEB_DIR"]?.trim();
it.skipIf(!browserPath || !webDirectory)("moves a task between the live Web inbox sections and keeps snooze choices keyboard accessible", { timeout: 90_000 }, async () => {
  const fixture = await OrchestratorE2eFixture.start({ profiles: [PI_LIKE_PROFILE], webDirectory });
  try {
    const owner = await fixture.pair("Inbox service observer");
    await initInboxProject(fixture.workspaceDirectory);
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
      createSessionMutation({ backendId: PI_LIKE_PROFILE.id, targetId: fixture.targetId(), useWorktree: true, displayName: "Review inbox delivery" })));
    const browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    try {
      const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
      await routeFixtureDiscovery(page.context(), fixture.baseUrl);
      await page.goto(fixture.baseUrl, { waitUntil: "domcontentloaded" });
      await pairMountedNode(page, fixture, "Inbox Web");
      await waitForMountedConnection(page);
      const deviceIds = () => fixture.application.store.listDevices().filter(item => item.name === "Inbox Web").map(item => item.id);
      const paired = deviceIds();
      expect(paired).toHaveLength(1);
      await page.evaluate(() => { location.hash = "#/task-inbox"; });
      const inbox = page.getByRole("region", { name: "Inbox", exact: true });
      const snoozed = page.getByRole("region", { name: "Snoozed", exact: true });
      await inbox.getByRole("button", { name: "Review inbox delivery", exact: true }).waitFor();
      await inbox.getByRole("button", { name: "Snooze", exact: true }).press("Enter");
      const choice = page.getByRole("dialog", { name: "Snooze" });
      await choice.getByRole("button", { name: "Until I wake it", exact: true }).press("Enter");
      await snoozed.getByRole("button", { name: "Wake", exact: true }).waitFor();
      expect(fixture.application.store.getSession(sessionId).descriptor.snooze?.until).toBeUndefined();
      expect(fixture.application.store.getSession(sessionId).descriptor.snooze?.setAt).toBeDefined();
      await page.emulateMedia({ colorScheme: "dark" });
      await page.setViewportSize({ width: 390, height: 900 });
      await closeCompactNavigationDrawer(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await snoozed.getByRole("button", { name: "Wake", exact: true }).click();
      await inbox.getByRole("button", { name: "Review inbox delivery", exact: true }).waitFor();
      expect(fixture.application.store.getSession(sessionId).descriptor.snooze).toBeUndefined();
      const { store } = fixture.application, before = store.getSession(sessionId).descriptor.worktree!;
      const untracked = join(before.path, "inbox-draft.txt");
      await writeFile(untracked, "retain real worktree");
      await inbox.getByRole("button", { name: "Done", exact: true }).press("Enter");
      const completed = page.getByRole("region", { name: "Processed", exact: true }).locator("li").filter({ hasText: "Review inbox delivery" });
      const reopen = completed.getByRole("button", { name: "Reopen", exact: true });
      await reopen.waitFor();
      expect(store.findInboxHandling(sessionId)).toMatchObject({ silentLeaseId: before.leaseId });
      expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: false, worktree: before });
      expect(await readFile(untracked, "utf8")).toBe("retain real worktree");
      expect(await inbox.getByRole("button", { name: "Review inbox delivery", exact: true }).count()).toBe(0);
      await page.reload({ waitUntil: "domcontentloaded" });
      await reconnectSavedMountedNode(page, fixture.baseUrl);
      expect(deviceIds()).toEqual(paired);
      await page.evaluate(() => { location.hash = "#/task-inbox"; });
      await reopen.waitFor();
      await closeCompactNavigationDrawer(page);
      await reopen.click();
      await inbox.getByRole("button", { name: "Review inbox delivery", exact: true }).waitFor();
      expect(store.findInboxHandling(sessionId)).toBeUndefined();
      expect(store.getSession(sessionId).descriptor).toMatchObject({ archived: false, worktree: before });
      expect(store.listRuns({ sessionId })).toHaveLength(0);
      expect(await readFile(untracked, "utf8")).toBe("retain real worktree");
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});

async function initInboxProject(cwd: string) {
  const env = { ...process.env };
  for (const key of ["GIT_COMMON_DIR", "GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"]) delete env[key];
  for (const args of [["init"], ["add", "README.md"], ["-c", "user.name=Inbox", "-c", "user.email=inbox@joko.invalid",
    "commit", "-m", "inbox baseline"]]) await promisify(execFile)("git", args, { cwd, env, windowsHide: true });
}

it("retains a dirty worktree on offline inbox completion and reopens only the exact receipt across restart", { timeout: 60_000 }, async () => {
  const options = { createAdapter: (profile: typeof PI_LIKE_PROFILE) => new PromptRecordingFakeAdapter(profile) };
  let fixture = await OrchestratorE2eFixture.start(options);
  try {
    await initInboxProject(fixture.workspaceDirectory);
    const phone = await fixture.pair("Inbox phone");
    const backendId = fixture.adapter().id, targetId = fixture.targetId();
    const id = sessionIdFrom(await submit(phone.clients.operation, phone.connectionId,
      createSessionMutation({ backendId, targetId, useWorktree: true, displayName: "Retain me" })));
    const task = fixture.application.store.getSession(id).descriptor;
    const lease = task.worktree!, note = join(lease.path, "inbox.txt");
    await writeFile(note, "keep dirty checkout\n");
    const scope = create(SnapshotScopeSchema, { kind: { case: "owner", value: {} } });
    const read = async () => (await fixture.clients(phone.authKey).event.getSnapshot({ scope })).snapshot!.sessions.find(t => t.sessionId === id)!;
    const intent = async () => {
      const row = await read(), state = inboxCompletionView(row);
      expect(state?.keepOpen).toBe(true);
      const full = retainedInboxCompletion(row, [], row.nativeBinding!.runtimeGeneration, inboxCompletionTime(row), state)!;
      return create(OperationMutationSchema, { payload: full.payload });
    };
    const apply = (mutation: Awaited<ReturnType<typeof intent>>, operationId: string) =>
      submit(fixture.clients(phone.authKey).operation, phone.connectionId, mutation, operationId);
    const first = await intent();
    const legacy = create(OperationMutationSchema, { payload: { case: "applyOfflineInboxIntent", value: {
      sessionId: id, backendId, targetId, runtimeGeneration: (await read()).nativeBinding!.runtimeGeneration,
      basedOnActivityAt: (await read()).lastActivityAt, choice: { case: "complete", value: true }
    } } });
    await expect(apply(legacy, "legacy-unknown-worktree")).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await read()).inboxCompletion?.handledAt).toBeUndefined();
    expect((await apply(first, "worktree-done")).state).toBe(OperationState.SUCCEEDED);
    const handled = await read();
    expect(handled).toMatchObject({ archived: false, inboxCompletion: { showCompleted: true, handledAt: expect.anything() } });
    expect(fixture.application.store.findSessionLifecycleCleanup("worktree-done")).toBeUndefined();
    const reopen = await intent();
    const rootDirectory = fixture.rootDirectory;
    await fixture.close({ removeRoot: false });
    fixture = await OrchestratorE2eFixture.start({ rootDirectory, ...options });
    expect((await read()).inboxCompletion).toEqual(handled.inboxCompletion);
    expect((await apply(reopen, "worktree-reopen")).state).toBe(OperationState.SUCCEEDED);
    expect((await read()).inboxCompletion?.handledAt).toBeUndefined();
    expect((await apply(first, "worktree-done")).state).toBe(OperationState.SUCCEEDED);
    expect((await read()).inboxCompletion?.handledAt).toBeUndefined();
    await expect(apply(first, "old-worktree-completion")).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await read()).inboxCompletion?.handledAt).toBeUndefined();
    expect((await apply(await intent(), "worktree-done-again")).state).toBe(OperationState.SUCCEEDED);
    const next = await read();
    expect(timestampMs(next.inboxCompletion!.handledAt!)).toBeGreaterThan(timestampMs(handled.inboxCompletion!.handledAt!));
    await expect(apply(reopen, "stale-worktree-reopen")).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await read()).inboxCompletion).toEqual(next.inboxCompletion);
    expect(fixture.application.store.getSession(id).descriptor.worktree).toMatchObject({ leaseId: lease.leaseId, path: lease.path, state: "active" });
    expect(await readFile(note, "utf8")).toBe("keep dirty checkout\n");
    const sent = await apply(sendInputMutation(id, next.nativeBinding!.runtimeGeneration, "The user is back."), "input-after-done");
    expect(sent.state).toBe(OperationState.SUCCEEDED);
    await waitFor(read, row => !row.inboxCompletion?.handledAt && !!row.lastUserInputAt, "new input reopens the original task");
    await fixture.application.sessionHost.currentQueueDrain(id);
    expect(fixture.adapter().sendCalls.map(input => input.text)).toEqual(["The user is back."]);
    expect(fixture.application.store.findInboxHandling(id)).toBeUndefined();
    expect(fixture.application.store.listQueueItems({ sessionId: id })).toHaveLength(1);
    expect(await readFile(note, "utf8")).toBe("keep dirty checkout\n");
  } finally { await fixture.close({ removeRoot: true }); }
});

it("preserves an attached conversation and rejects an offline inbox intent after rebinding, including attaching back", async () => {
  const fixture = await OrchestratorE2eFixture.start();
  try {
    const phone = await fixture.pair("Inbox route owner"), { store } = fixture.application;
    const backendId = fixture.adapter().id, targetId = fixture.targetId();
    const createTask = async () => sessionIdFrom(await submit(phone.clients.operation, phone.connectionId, createSessionMutation({ backendId, targetId })));
    const id = await createTask(), other = await createTask();
    const initial = store.createMessagingConnection({ channel: "telegram", ownerProviderUserId: "42", configuration: {} });
    const channel = store.replaceMessagingCredential({ connectionId: initial.id, expectedRevision: initial.revision,
      expectedGeneration: initial.generation, credentialReferenceId: "test-ref", credentialGeneration: "1".repeat(64), enable: true });
    const route = store.putMessagingRoute({ connectionId: channel.id, targetId, fastMode: false, permissionMode: "ask", planMode: false });
    const conversation = store.ensureMessagingConversation({ connectionId: channel.id, expectedChannelGeneration: channel.generation,
      providerConversationId: "42", conversationKind: "direct" });
    const attach = (sessionId: string) => {
      const before = store.getMessagingConversation(conversation.id);
      store.rebindMessagingConversationLocalSession({ conversationId: conversation.id, expectedRevision: before.revision,
        expectedChannelGeneration: channel.generation, expectedSessionId: before.sessionId,
        sessionId, expectedSessionGeneration: store.getSession(sessionId).descriptor.binding.generation, routeScopeKey: route.scopeKey });
    };
    attach(id);
    const scope = create(SnapshotScopeSchema, { kind: { case: "owner", value: {} } });
    const read = async () => (await phone.clients.event.getSnapshot({ scope })).snapshot!.sessions.find(t => t.sessionId === id)!;
    const current = await read();
    const complete = create(OperationMutationSchema, { payload: { case: "applyOfflineInboxIntent", value: { sessionId: id, backendId, targetId,
      retentionKey: current.inboxCompletion!.retentionKey, runtimeGeneration: current.nativeBinding!.runtimeGeneration,
      basedOnActivityAt: current.lastActivityAt, choice: { case: "complete", value: true } } } });
    const apply = () => submit(phone.clients.operation, phone.connectionId, complete);
    expect((await apply()).state).toBe(OperationState.SUCCEEDED);
    expect((await read()).inboxCompletion).toMatchObject({ showCompleted: true, handledAt: expect.anything() });
    expect(store.getMessagingConversation(conversation.id)).toMatchObject({ status: "active", sessionId: id });
    attach(other);
    await expect(apply()).rejects.toMatchObject({ code: Code.FailedPrecondition });
    attach(id);
    await expect(apply()).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await read()).inboxCompletion?.handledAt).toBeUndefined();
    expect(store.getSession(id).descriptor.archived).toBe(false);
    expect(store.listRuns({ sessionId: id })).toHaveLength(0);
  } finally { await fixture.close(); }
});
