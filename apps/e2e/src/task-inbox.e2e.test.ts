import { create } from "@bufbuild/protobuf";
import { timestampFromDate, timestampFromMs, timestampMs } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { inboxCompletionTime, OperationMutationSchema, OperationState, retainedInboxCompletion, ScheduleSessionMode, SnapshotScopeSchema } from "@joko/contracts";
import { TaskShareStore } from "@joko/store";
import { PI_LIKE_PROFILE } from "@joko/testkit";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { closeCompactNavigationDrawer, OrchestratorE2eFixture, waitFor } from "./fixture.js";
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
    expect(store.getSessionAttention(sessionId)).toMatchObject({ unread: false, readThroughCursor: latest.attention!.attentionCursor!.sequence });
    if (scheduleId) {
      expect(store.getSchedule(scheduleId).enabled).toBe(true);
      expect(store.countUnreadScheduleRuns(scheduleId)).toBe(unseenHistory.length);
      for (const id of unseenHistory) expect(store.getScheduleRun(id).readAt).toBeUndefined();
    } else expect((await read()).pinned).toBe(true);
    await send("New reminder after completion.");
    expect((await apply(intent, operationId)).state).toBe(OperationState.SUCCEEDED);
    expect(store.getSessionAttention(sessionId).unread).toBe(true);
    expect((await phone.clients.operation.getOperation({ operationId })).operation?.mutation).toEqual(intent);
    expect(store.findSessionLifecycleCleanup(operationId)).toBeUndefined();

    const snapshot = (await phone.clients.event.getSnapshot({ scope })).snapshot!;
    const observed = snapshot.sessions.find(task => task.sessionId === sessionId)!;
    const online = retainedInboxCompletion(observed, snapshot.schedules, observed.nativeBinding!.runtimeGeneration, inboxCompletionTime(observed));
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
    const sessionId = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
      createSessionMutation({ backendId: PI_LIKE_PROFILE.id, targetId: fixture.targetId(), displayName: "Review inbox delivery" })));
    const challenge = (await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Inbox Web" })).challenge!;
    const browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    try {
      const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
      await page.goto(fixture.baseUrl + "/#/task-inbox", { waitUntil: "domcontentloaded" });
      await page.locator(".connection-tabs > button").nth(2).click();
      await page.locator("details.device-authorization__manual > summary").click();
      await page.getByLabel("Joko node address").fill(fixture.baseUrl);
      await page.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challengeId));
      await page.getByLabel("Device name").fill("Inbox Web");
      await page.locator("form.pair-form button[type=submit]").click();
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
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
});
