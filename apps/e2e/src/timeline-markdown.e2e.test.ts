import { createHash, randomBytes, randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Code, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { EntityKind, GetSnapshotResponseSchema, InteractionState, MessageRole, OperationMutationSchema, OperationState, RunState, SessionAttentionAcknowledgementIntent,
  SessionService, SessionState, SubmitOperationRequestSchema, TaskSharingGuestService, TaskSharingService, type ViewedTaskAttention } from "@joko/contracts";
import type { AdapterContext, NativeHistoryEventContext, PromptInput } from "@joko/core";
import { isPrivateLanHost } from "@joko/orchestrator";
import { SessionRuntimeHandoffStore } from "@joko/store";
import { PI_LIKE_PROFILE } from "@joko/testkit";
import { TerminalProvider } from "@joko/tool-terminal";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InstrumentedFakeAdapter, OrchestratorE2eFixture, pairMountedNode, reconnectSavedMountedNode, waitFor } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, resolvePermissionMutation, sendInputMutation, sessionIdFrom, submit } from "./operations.js";

const mountedIt = process.env.JOKO_BROWSER_EXECUTABLE?.trim()
  && process.env.JOKO_MOUNTED_WEB_DIR?.trim() ? it : it.skip;

describe("mounted Timeline Markdown documents", () => {
  let fixture: OrchestratorE2eFixture | undefined;
  let browser: Browser | undefined;

  afterEach(async () => {
    try {
      await browser?.close();
    } finally {
      browser = undefined;
      await fixture?.close({ removeRoot: true });
      fixture = undefined;
    }
  });

  mountedIt("opens the consumed runtime handoff from its original timeline", { timeout: 90_000 }, async () => {
    const profile = { ...PI_LIKE_PROFILE,
      capabilities: PI_LIKE_PROFILE.capabilities.map(capability => capability.key === "permission.modes"
        ? { ...capability, options: ["ask", "auto", "bypassPermissions"] } : capability),
      models: PI_LIKE_PROFILE.models.map(model => ({ ...model, contextWindow: 100_000 })) };
    const first = { ...profile, id: "handoff-first" }, second = { ...profile, id: "handoff-second" };
    const active = fixture = await OrchestratorE2eFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!, profiles: [first, second], taskSharing: true });
    const manager = await active.pair("Handoff inspector"), store = active.application.store;
    const mutate = (mutation: Parameters<typeof submit>[2]) => submit(manager.clients.operation, manager.connectionId, mutation);
    const createTask = async (displayName: string) => sessionIdFrom(await mutate(createSessionMutation({
      backendId: first.id, targetId: active.targetId(first.id), providerId: "test", modelId: "text", displayName,
    })));
    const sessionId = await createTask("Original handoff task"), other = await createTask("Unrelated handoff task");
    const send = async (text: string) => {
      const generation = BigInt(store.getSession(sessionId).descriptor.binding.generation);
      const runId = queueRunIdFrom(await mutate(sendInputMutation(sessionId, generation, text)));
      await waitFor(async () => store.getRun(runId).descriptor.state, state => state === "completed", "the original handoff Run");
    };
    const before = "Retain the exact previous work in the handoff.";
    await send(before);
    const runtime = (await manager.clients.session.getSessionRuntimeControl({ sessionId })).control!;
    const selection = await mutate(create(OperationMutationSchema, { payload: { case: "setSessionRuntime",
      value: { sessionId, expectedRuntimeGeneration: runtime.generation, backendId: second.id, providerId: "test", modelId: "text" },
    } }));
    expect(selection.state, selection.error?.message).toBe(OperationState.SUCCEEDED);
    expect((await manager.clients.session.getSessionRuntimeControl({ sessionId })).control).toMatchObject({
      effective: { backendId: first.id }, pending: { backendId: second.id, providerId: "test", modelId: "text" }
    });
    await send("Continue from the previous work once.");
    expect(store.getSession(sessionId).descriptor.backendId).toBe(second.id);
    expect(active.adapter(second.id).sendCalls).toEqual([expect.objectContaining({ text: expect.stringContaining(before) })]);
    const boundary = store.listEvents({ sessionId }).find(event => event.payload.type === "runtime_handoff");
    expect(boundary?.payload).toMatchObject({ fromBackendId: first.id, toBackendId: second.id,
      metrics: { workLedgerCount: 0, handoffTokens: expect.any(Number) } });
    const binding = store.getSession(sessionId).descriptor.binding;
    const historyBoundary = store.listEvents({ sessionId, activeNativeTimeline: true, afterCursor: boundary!.globalCursor - 1n, limit: 1 })[0];
    expect(historyBoundary?.id, `Original handoff generation ${boundary!.generation}, active generation ${binding.generation}`).toBe(boundary!.id);
    expect(new SessionRuntimeHandoffStore(store).consumption(sessionId, boundary!.generation)).toMatchObject({ preview: expect.stringContaining(before) });
    expect((await manager.clients.session.getSessionRuntimeControl({ sessionId: other, handoffEventId: boundary!.id })).handoff).toBeUndefined();
    const receipt = (await manager.clients.session.getSessionRuntimeControl({ sessionId, handoffEventId: boundary!.id })).handoff;
    expect(receipt).toMatchObject({ consumed: true, preview: expect.stringContaining(before) });
    const transport = (authorization: string) => createConnectTransport({ baseUrl: active.baseUrl, httpVersion: "1.1",
      interceptors: [next => request => { request.header.set("authorization", authorization); return next(request); }] });
    const shareClient = createClient(TaskSharingService, transport(`Bearer ${manager.authKey}`));
    const share = (await shareClient.createTaskShare({ sessionId, operationId: randomUUID() })).share!;
    const invitation = (await shareClient.createTaskShareInvitation({ shareId: share.shareId, operationId: randomUUID() })).invitation;
    const guestSecret = randomBytes(32).toString("base64url"), guestTransport = transport(`TaskShareGuest ${guestSecret}`);
    const guest = createClient(TaskSharingGuestService, guestTransport);
    const joined = (await guest.acceptTaskShareJoin({ intentId: randomUUID(), invitation,
      credentialSha256Hex: createHash("sha256").update(guestSecret).digest("hex"),
      displayName: "Handoff guest", homeServerId: "handoff-guest-home", homeDeviceId: "handoff-guest-device" })).member!;
    const guestSnapshot = await guest.getSharedTaskSnapshot({ scope: { hostServerId: share.hostServerId,
      shareId: share.shareId, sessionId, shareGeneration: share.shareGeneration, memberId: joined.memberId, memberGeneration: joined.memberGeneration } });
    expect(guestSnapshot.state?.snapshot?.timeline.find(event => event.eventId === boundary!.id)?.payload?.kind)
      .toMatchObject({ case: "runtimeHandoff", value: { modelId: "text" } });
    const guestBoundary = guestSnapshot.state!.snapshot!.timeline.find(event => event.eventId === boundary!.id)?.payload?.kind;
    expect(guestBoundary?.case === "runtimeHandoff" && guestBoundary.value.metrics).toBeUndefined();
    await expect(createClient(SessionService, guestTransport).getSessionRuntimeControl({ sessionId, handoffEventId: boundary!.id }))
      .rejects.toMatchObject({ code: Code.Unauthenticated });

    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
    await page.goto(`${active.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`);
    await pairMountedNode(page, active, "Handoff browser");
    const card = page.getByRole("region", { name: "Execution changed", exact: true });
    await card.getByRole("button", { name: "View handoff", exact: true }).click();
    await card.getByText("Sent to the runtime", { exact: true }).waitFor();
    expect(await card.locator("pre").textContent()).toBe(receipt!.preview);
    await card.getByRole("button", { name: "Hide handoff", exact: true }).click();
    expect(await card.locator("pre").count()).toBe(0);
    expect(store.listRuns({ sessionId })).toHaveLength(2);
  });

  mountedIt("keeps the active run over a stale idle list and honors the original permission and unread cursors", { timeout: 90_000 }, async () => {
    const profile = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "session.attention", supported: true }] };
    const active = fixture = await OrchestratorE2eFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!,
      profiles: [profile], createAdapter: item => new MarkdownAdapter(item) });
    const adapter = active.adapter() as MarkdownAdapter, manager = await active.pair("Activity owner");
    const createTask = async (displayName: string) => sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
      createSessionMutation({ backendId: profile.id, targetId: active.targetId(), displayName })));
    const sessionId = await createTask("Background activity"), other = await createTask("Open activity");
    const read = async () => (await manager.clients.session.getSession({ sessionId })).session!;
    const generation = (await read()).nativeBinding!.runtimeGeneration;
    const begin = async (text: string) => {
      const previous = adapter.context;
      const runId = queueRunIdFrom(await submit(manager.clients.operation, manager.connectionId, sendInputMutation(sessionId, generation, text)));
      const context = await waitFor(async () => adapter.context, item => item !== undefined && item !== previous, text);
      if (!context) throw new Error("Missing controlled turn.");
      return { context, runId };
    };
    const first = await begin("First completion");
    await first.context.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Older answer" }] });
    await first.context.emit({ type: "done", outcome: "completed" });
    await waitFor(() => manager.clients.run.getRun({ runId: first.runId }), item => item.run?.state === RunState.SUCCEEDED, "earlier run");
    const older = await waitFor(read, item => item.attention?.unread === true && item.state === SessionState.IDLE, "earlier idle list");
    const current = await begin("Remain active while the list catches up");
    const running = await waitFor(read, item => item.attention?.unread === false, "owner lifecycle receipt");
    expect(running.attention!.attentionCursor!.sequence).toBeGreaterThan(older.attention!.attentionCursor!.sequence);
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
    let delayed = 0, claims = 0, replay = true;
    page.on("request", request => {
      if (!request.url().endsWith("/SubmitOperation") || request.method() !== "POST") return;
      const payload = fromBinary(SubmitOperationRequestSchema, request.postDataBuffer()!).mutation?.payload;
      if (payload?.case === "acknowledgeSessionAttention" && payload.value.sessionId === sessionId) claims++;
    });
    await page.route("**/joko.v1.EventService/GetSnapshot", async route => {
      if (!replay || route.request().method() !== "POST") return route.continue();
      const response = await route.fetch();
      const body = fromBinary(GetSnapshotResponseSchema, await response.body()), snapshot = body.snapshot;
      const row = snapshot?.sessions.find(session => session.sessionId === sessionId);
      const run = snapshot?.runs.find(item => item.runId === current.runId);
      if (row && run?.sessionId === sessionId && run.state === RunState.RUNNING
        && run.version?.generation === generation && row.nativeBinding?.runtimeGeneration === generation) {
        row.state = older.state;
        row.attention = older.attention;
        row.taskActivity = older.taskActivity;
        delayed++;
      }
      await route.fulfill({ response, body: Buffer.from(toBinary(GetSnapshotResponseSchema, body)) });
    });
    await page.goto(`${active.baseUrl}/#/tasks/${encodeURIComponent(other)}`);
    await pairMountedNode(page, active, "Activity browser");
    await page.getByRole("main", { name: "Open activity", exact: true }).waitFor();
    const row = page.locator(`.sidebar .session-row:has([data-session-id="${sessionId}"])`).first();
    await row.locator('[data-sidebar-right-status="running"]').waitFor();
    expect(delayed).toBeGreaterThan(0);
    expect(await row.locator('[data-sidebar-right-status="done"]').count()).toBe(0);
    expect((await read()).attention).toEqual(running.attention);
    replay = false;
    const interactionId = "current-permission-" + randomUUID();
    const decision = current.context.requestInteraction({ id: interactionId, kind: "permission", title: "Test permission",
      toolName: "write", summary: "Write the conformance fixture.", risk: "medium", choices: ["allow_once", "deny_once"] });
    const pending = await waitFor(() => manager.clients.interaction.listInteractions({ sessionId, runId: current.runId }),
      reply => reply.interactions.some(item => item.state === InteractionState.PENDING), "current permission");
    const interaction = pending.interactions.find(item => item.state === InteractionState.PENDING)!;
    expect(interaction.generation).toBe(generation);
    await row.locator('[data-sidebar-right-status="awaiting"]').waitFor();
    expect(claims).toBe(0);
    await submit(manager.clients.operation, manager.connectionId, resolvePermissionMutation({
      connectionId: manager.connectionId, interactionId: interaction.interactionId, generation
    }));
    await decision;
    await current.context.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Newer answer" }] });
    await current.context.emit({ type: "done", outcome: "completed" });
    await row.locator('[data-sidebar-right-status="done"]').waitFor();
    const latest = (await read()).attention!;
    expect(latest.unread).toBe(true);
    expect(latest.subjectCursor!.sequence).toBeGreaterThan(running.attention!.attentionCursor!.sequence);
    expect(claims).toBe(0);
  });

  mountedIt("keeps background task attention visible and preserves the viewed cursor when leaving before its receipt", { timeout: 90_000 }, async () => {
    const profile = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "session.attention", supported: true }] };
    const active = fixture = await OrchestratorE2eFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!, profiles: [profile] });
    const manager = await active.pair("Task attention observer"), store = active.application.store;
    const createTask = async (displayName: string) => sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
      createSessionMutation({ backendId: profile.id, targetId: active.targetId(), displayName })));
    const original = await createTask("Original attention task"), other = await createTask("Other attention task");
    const read = async () => (await manager.clients.session.getSession({ sessionId: original })).session?.attention;
    const send = (text: string) => submit(manager.clients.operation, manager.connectionId,
      sendInputMutation(original, BigInt(store.getSession(original).descriptor.binding.generation), text));
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
    await page.addInitScript(() => {
      let foreground = false;
      document.hasFocus = () => foreground;
      window.addEventListener("joko-test-foreground", () => { foreground = true; window.dispatchEvent(new Event("focus")); });
    });
    await page.goto(`${active.baseUrl}/#/tasks/${encodeURIComponent(original)}`);
    await pairMountedNode(page, active, "Attention browser");
    const indicator = page.locator(`.sidebar .session-row:has([data-session-id="${original}"]) [data-sidebar-right-status="done"]`).first();
    const host = active.application.sessionHost, mutate = host.mutate.bind(host);
    let release!: () => void, claims = 0;
    const hold = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(host, "mutate").mockImplementation(async mutation => {
      if (mutation.kind === "acknowledgeSessionAttention") { claims++; await hold; }
      return mutate(mutation);
    });
    try {
      await send("Complete while this task is in the background");
      const first = await waitFor(read, value => value?.unread === true, "the first unread attention cursor");
      await indicator.waitFor();
      expect(claims).toBe(0);
      await page.evaluate(() => window.dispatchEvent(new Event("joko-test-foreground")));
      await expect.poll(() => claims).toBe(1);
      await indicator.waitFor({ state: "hidden" });
      await page.evaluate(id => { location.hash = `/tasks/${encodeURIComponent(id)}`; }, other);
      await page.getByRole("main", { name: "Other attention task", exact: true }).waitFor();
      expect(await indicator.isVisible()).toBe(false);
      expect(await read()).toMatchObject({ unread: true, attentionCursor: first?.attentionCursor });
      release();
      await waitFor(read, value => value?.unread === false, "the acknowledged original completion");
      await send("Finish a newer turn after leaving the original task");
      await waitFor(read, value => value?.unread === true && value.attentionCursor!.sequence > first!.attentionCursor!.sequence,
        "the distinct newer unread cursor");
      await indicator.waitFor();
      expect(claims).toBe(1);
      const row = page.locator(`.sidebar .session-row__main[data-session-id="${original}"]`).first();
      await row.click();
      const seen = await waitFor(read, value => value?.unread === false, "the newer read receipt");
      await indicator.waitFor({ state: "hidden" });
      await row.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Mark as unread", exact: true }).click();
      const marked = await waitFor(read, value => value?.unread === true && value.manualUnread, "the original reading reminder");
      expect(marked!.attentionCursor!.sequence).toBeGreaterThan(seen!.readThroughCursor!.sequence);
      expect(marked!.readThroughCursor).toMatchObject({ opaqueToken: seen!.readThroughCursor!.opaqueToken,
        sequence: seen!.readThroughCursor!.sequence, generation: seen!.readThroughCursor!.generation });
      await indicator.waitFor();
      await page.evaluate(() => window.dispatchEvent(new Event("joko-test-foreground")));
      await page.setViewportSize({ width: 1300, height: 900 });
      await page.getByRole("main", { name: "Original attention task", exact: true }).waitFor();
      expect(await indicator.isVisible()).toBe(true);
      expect((await read())?.unread).toBe(true);
      expect(claims).toBe(2);
      await row.click();
      await waitFor(read, value => value?.unread === false && !value.manualUnread
        && value.readThroughCursor?.sequence === marked!.attentionCursor!.sequence, "explicitly reopening the marked task");
      await indicator.waitFor({ state: "hidden" });
      expect(claims).toBe(3);
    } finally { release(); }
  });

  mountedIt.each(["matches", "advances", "manually marked"] as const)("persists a viewed cursor while offline when the remote cursor %s before cold reconnect", { timeout: 120_000 }, async outcome => {
    const profile = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "session.attention", supported: true }] };
    const active = fixture = await OrchestratorE2eFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!, profiles: [profile] });
    const manager = await active.pair("Offline attention observer"), store = active.application.store;
    const title = "Original offline attention task", label = "Offline attention browser";
    const id = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
      createSessionMutation({ backendId: profile.id, targetId: active.targetId(), displayName: title })));
    const generation = BigInt(store.getSession(id).descriptor.binding.generation);
    const read = async () => (await manager.clients.session.getSession({ sessionId: id })).session?.attention;
    const send = (text: string) => submit(manager.clients.operation, manager.connectionId, sendInputMutation(id, generation, text));
    const openBrowser = () => chromium.launchPersistentContext(join(active.rootDirectory, "offline-attention-browser"), {
      executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true, viewport: { width: 1440, height: 900 }, locale: "en-US"
    });
    let context: BrowserContext | undefined, release: (() => void) | undefined;
    try {
      context = await openBrowser();
      const page = await context.newPage();
      await page.addInitScript(() => {
        let foreground = false;
        document.hasFocus = () => foreground;
        window.addEventListener("joko-test-foreground", () => { foreground = true; window.dispatchEvent(new Event("focus")); });
      });
      await page.goto(`${active.baseUrl}/#/tasks/${encodeURIComponent(id)}`);
      await pairMountedNode(page, active, label);
      const taskRow = page.locator(`.sidebar .session-row__main[data-session-id="${id}"]`).first();
      const timeline = page.locator(`.timeline[data-timeline-session-id="${id}"]`);
      await taskRow.waitFor();
      if (!await timeline.isVisible()) await taskRow.click();
      await timeline.waitFor();
      const originalPair = store.listConnections().find(connection => connection.state === "active" && connection.name === label)!;
      const seen = "The original completion becomes visible offline";
      await send(seen);
      const original = await waitFor(read, value => value?.unread === true, "the original unread attention");
      const cursor = original!.attentionCursor!;
      const indicator = page.locator(`.sidebar .session-row:has([data-session-id="${id}"]) [data-sidebar-right-status="done"]`).first();
      await indicator.waitFor();
      const completed = store.findVisibleSessionMessageOrigin({ sessionId: id, role: "assistant", includeRetainedContext: false });
      expect(completed?.messageId).toBeDefined();
      await timeline.locator(`article[data-message-client-id="${completed!.messageId}"]`)
        .getByText(`Reply from ${profile.id}: ${seen}`, { exact: true }).waitFor();
      release = active.suspendPublicClientConnection(originalPair.id);
      await context.setOffline(true);
      await page.locator(".offline-banner").waitFor({ timeout: 20_000 });
      await page.evaluate(() => window.dispatchEvent(new Event("joko-test-foreground")));
      await expect.poll(() => viewedRows(page)).toMatchObject([{ sessionId: id, operationId: expect.any(String),
        state: "queued", cursor: { sequence: cursor.sequence.toString(), generation: cursor.generation.toString(), opaqueToken: cursor.opaqueToken } }]);
      await indicator.waitFor({ state: "hidden" });
      const { operationId } = (await viewedRows(page))[0]!;
      expect(store.findOperation(operationId)).toBeUndefined();
      await context.close(); context = undefined;
      if (outcome === "manually marked") {
        const viewed = await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
          payload: { case: "acknowledgeSessionAttention", value: { sessionId: id, throughCursor: cursor, intent: SessionAttentionAcknowledgementIntent.VIEWED } }
        }));
        expect(viewed.state).toBe(OperationState.SUCCEEDED);
        const mark = await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
          payload: { case: "markSessionUnread", value: { sessionId: id, expectedAttentionCursor: cursor } },
          preconditions: [{ entity: { kind: EntityKind.SESSION, id }, expectedGeneration: generation }]
        }));
        expect(mark.state).toBe(OperationState.SUCCEEDED);
        expect((await read())?.manualUnread).toBe(true);
      } else if (outcome === "advances") {
        await send("A later turn finished while the viewing device was offline");
        await waitFor(read, state => !!state?.unread && state.attentionCursor!.sequence > cursor.sequence, "the newer unread cursor");
      }
      release(); release = undefined;
      context = await openBrowser();
      const reopened = await context.newPage();
      await reopened.goto(`${active.baseUrl}/#/settings`);
      await reconnectSavedMountedNode(reopened, active.baseUrl);
      if (outcome === "matches") {
        const operation = async () => (await manager.clients.operation.getOperation({ operationId }).catch(() => undefined))?.operation;
        await expect.poll(async () => (await operation())?.state, { timeout: 20_000 }).toBe(OperationState.SUCCEEDED);
        expect(await operation()).toMatchObject({ connectionId: originalPair.id, mutation: {
          payload: { case: "acknowledgeSessionAttention", value: { sessionId: id, intent: SessionAttentionAcknowledgementIntent.VIEWED,
            requireOrdinaryTask: true, throughCursor: { generation: cursor.generation, sequence: cursor.sequence, opaqueToken: cursor.opaqueToken } } },
          preconditions: [{ entity: { id }, expectedGeneration: generation }]
        }, result: { payload: { case: "sessionAttention", value: { readThroughCursor: { sequence: cursor.sequence, generation: cursor.generation } } } } });
        await waitFor(read, value => value?.unread === false, "the original viewed receipt");
      } else {
        await expect.poll(() => viewedRows(reopened)).toEqual([]);
        expect(store.findOperation(operationId)).toBeUndefined();
        expect(await read()).toMatchObject({ unread: true, manualUnread: outcome === "manually marked" });
        if (outcome === "manually marked") {
          const retained = (await read())!;
          expect(retained.attentionCursor!.sequence).toBeGreaterThan(cursor.sequence);
          expect(retained.readThroughCursor).toMatchObject({ sequence: cursor.sequence, generation: cursor.generation, opaqueToken: cursor.opaqueToken });
          expect(new URL(reopened.url()).hash).toContain("/settings");
          await reopened.locator(".settings-back").click();
          await reopened.locator(`.timeline[data-timeline-session-id="${id}"]`).waitFor();
          await reopened.bringToFront();
          await waitFor(read, value => value?.unread === false && value.readThroughCursor?.sequence === retained.attentionCursor!.sequence,
            "the marked task was explicitly reopened after cold recovery");
        }
      }
      await expect.poll(() => viewedRows(reopened)).toEqual([]);
      expect(new URL(reopened.url()).hash).toContain(outcome === "manually marked" ? `/tasks/${encodeURIComponent(id)}` : "/settings");
    } finally { release?.(); await context?.close(); }
  });

  mountedIt("holds an oversized streaming reply at its start and honors manual reading and jump to latest", { timeout: 100_000 }, async () => {
    fixture = await OrchestratorE2eFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!,
      profiles: [{ ...PI_LIKE_PROFILE, streamDelayMs: 0 }], createAdapter: profile => new MarkdownAdapter(profile) });
    const active = fixture, adapter = active.adapter() as MarkdownAdapter, manager = await active.pair("Reply follow manager");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
      createSessionMutation({ backendId: adapter.id, targetId: active.targetId(), displayName: "Reply follow task" })));
    const session = active.application.store.getSession(sessionId).descriptor;
    for (let index = 0; index < 24; index++) {
      active.application.store.appendEvent({ id: `backlog-${index}`, backendId: session.backendId, targetId: session.targetId, sessionId,
        generation: session.binding.generation, traceId: `backlog-${index}`,
        payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text: `Original history message ${index}` }] } });
    }
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const page = await browser.newPage({ viewport: { width: 1200, height: 740 }, locale: "en-US", reducedMotion: "reduce" });
    await page.goto(`${active.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`);
    await pairMountedNode(page, active, "Reply follow browser");
    const timeline = page.locator(`.timeline[data-timeline-session-id="${sessionId}"]`);
    await timeline.waitFor();
    const state = () => timeline.evaluate(node => ({ top: node.scrollTop, end: node.scrollHeight - node.clientHeight - node.scrollTop }));
    const begin = async (input: string) => {
      const previous = adapter.context;
      await submit(manager.clients.operation, manager.connectionId, sendInputMutation(sessionId, BigInt(session.binding.generation), input));
      const next = await waitFor(async () => adapter.context, value => value !== undefined && value !== previous, input);
      if (!next) throw new Error("Missing controlled Markdown run.");
      return next;
    };
    const short = await begin("Short reply input"), shortText = "The short reply follows the bottom.";
    await short.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: shortText }] });
    await short.emit({ type: "done", outcome: "completed" });
    await timeline.getByText(shortText, { exact: true }).waitFor();
    await expect.poll(async () => (await state()).end).toBeLessThan(3);

    const questionText = "Which updates are ready?";
    const questionRun = await begin(questionText);
    const opening = "The updates are ready.";
    const explanation = opening + "\n\n" + "Some additional context.\n\n".repeat(42);
    // Pi emits attempt-scoped provisional blocks. An arbitrary id denotes an independent native message.
    const streamPrefix = "assistant-" + randomUUID();
    const questionBlock = streamPrefix + "-1-0", longBlock = streamPrefix + "-2-0";
    await questionRun.emit({ type: "text_delta", blockId: questionBlock, delta: explanation });
    const question = timeline.locator(".message-user__content").filter({ hasText: questionText });
    const position = async () => {
      const row = await question.evaluate(node => node.closest<HTMLElement>(".timeline__row")!.getBoundingClientRect().top);
      const start = await timeline.getByText(opening, { exact: true }).evaluate(node => node.closest<HTMLElement>(".timeline__row")!.getBoundingClientRect().top);
      const viewport = await timeline.evaluate(node => ({ top: node.getBoundingClientRect().top, bottom: node.getBoundingClientRect().bottom }));
      return Math.abs(row - viewport.top - 16) < 1 && start > row && start + 120 <= viewport.bottom;
    };
    await expect.poll(position, { timeout: 15_000 }).toBe(true);
    await questionRun.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: explanation }] });
    await questionRun.emit({ type: "done", outcome: "completed" });
    const finalMessage = (line: string, block: string) => timeline.getByText(line, { exact: true }).evaluateAll((nodes, id) => {
      const current = nodes[0]?.closest(".message-assistant")?.getAttribute("data-message-client-id");
      return nodes.length === 1 && !!current && current !== id;
    }, block);
    await expect.poll(() => finalMessage(opening, questionBlock)).toBe(true);
    await expect.poll(position).toBe(true);
    await page.getByRole("button", { name: /Jump to latest/u }).click();
    await expect.poll(async () => (await state()).end).toBeLessThan(3);

    const long = await begin("Long reply input\n" + "Detailed question line.\n".repeat(56));
    const longQuestion = timeline.locator(".timeline__row").filter({ hasText: "Long reply input" });
    await longQuestion.locator(".message-user__collapse-toggle").click();
    await expect.poll(() => longQuestion.evaluate(node => node.getBoundingClientRect().height > node.closest(".timeline")!.clientHeight)).toBe(true);
    const title = "Start of the oversized reply.";
    const body = timeline.getByText(title, { exact: true });
    const anchor = () => body.evaluate(node => {
      const row = node.closest<HTMLElement>(".timeline__row")!;
      return Math.round(row.getBoundingClientRect().top - row.closest(".timeline")!.getBoundingClientRect().top);
    });
    let text = `${title}\n\n`;
    const append = async (next: string) => { text += next; await long.emit({ type: "text_delta", blockId: longBlock, delta: next }); };
    const lines = (first: number, count: number) => Array.from({ length: count }, (_, index) => `Details paragraph ${first + index}.\n\n`).join("");
    await long.emit({ type: "text_delta", blockId: longBlock, delta: text });
    await append(lines(1, 38));
    await expect.poll(anchor, { timeout: 15_000 }).toBeCloseTo(16, 0);
    expect((await state()).end).toBeGreaterThan(100);
    await append(lines(39, 26));
    await page.setViewportSize({ width: 980, height: 690 });
    const navigation = page.locator(".sidebar.is-open").getByRole("button", { name: "Close navigation", exact: true });
    if (await navigation.isVisible()) {
      await navigation.click();
      await navigation.waitFor({ state: "hidden" });
    }
    await timeline.getByText("Details paragraph 64.", { exact: true }).waitFor({ state: "attached" });
    await expect.poll(anchor).toBeCloseTo(16, 0);

    const atStart = (await state()).top;
    const pointer = await body.evaluate(node => {
      const bounds = node.getBoundingClientRect();
      const x = bounds.left + Math.min(20, bounds.width / 2), y = bounds.top + bounds.height / 2;
      const receivesWheel = node.ownerDocument.elementFromPoint(x, y)?.closest(".timeline") === node.closest(".timeline");
      return { x, y, receivesWheel };
    });
    expect(pointer.receivesWheel).toBe(true);
    await page.mouse.move(pointer.x, pointer.y);
    await page.mouse.wheel(0, 245);
    await expect.poll(async () => (await state()).top).toBeGreaterThan(atStart + 180);
    await frames(page);
    const manual = (await state()).top;
    await append(lines(65, 24));
    await timeline.getByText("Details paragraph 88.", { exact: true }).waitFor({ state: "attached" });
    await frames(page);
    expect((await state()).top).toBeCloseTo(manual, 0);
    await page.getByRole("button", { name: /Jump to latest/u }).click();
    await expect.poll(async () => (await state()).end).toBeLessThan(3);
    await append(lines(89, 15));
    await timeline.getByText("Details paragraph 103.", { exact: true }).waitFor({ state: "attached" });
    await expect.poll(async () => (await state()).end).toBeLessThan(3);
    await long.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text }] });
    await long.emit({ type: "done", outcome: "completed" });
    await expect.poll(() => finalMessage("Details paragraph 103.", longBlock)).toBe(true);
    await expect.poll(async () => (await state()).end).toBeLessThan(3);
  });

  mountedIt("copies message text, its canonical link and a terminal selection on an explicitly enabled private HTTP node", { timeout: 90_000 }, async (context) => {
    const publicLanHost = Object.values(networkInterfaces()).flatMap((addresses) => addresses ?? [])
      .find((address) => address.family === "IPv4" && !address.internal && isPrivateLanHost(address.address))?.address;
    if (publicLanHost === undefined) { context.skip(); return; }
    const terminalText = "LANCLIPBOARD";
    const terminalProgram = `
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdout.write(${JSON.stringify(terminalText + "\r\n")});
      process.stdin.on("data", (bytes) => {
        for (const byte of bytes) process.stdout.write("INPUT:" + byte.toString(16).padStart(2, "0") + "\\r\\n");
      });
    `;
    const terminals = new TerminalProvider({ shells: async () => [{ id: "test-tty", label: "Test TTY", executable: process.execPath,
      args: ["-e", terminalProgram],
      isDefault: true }] });
    fixture = await OrchestratorE2eFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!, publicLanHost, terminals });
    const manager = await fixture.pair("Private HTTP manager");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
      createSessionMutation({ backendId: fixture.adapter().id, targetId: fixture.targetId(), displayName: "Private HTTP task" })));
    const store = fixture.application.store;
    const session = store.getSession(sessionId).descriptor;
    const messageId = "private-http-message";
    const text = "Copy this ordinary message over private HTTP.";
    store.appendEvent({ id: messageId, backendId: session.backendId, targetId: session.targetId, sessionId,
      generation: session.binding.generation, traceId: "private-http-clipboard",
      payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text }] } });
    const challenge = await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Private HTTP browser" });
    if (challenge.challenge === undefined) throw new Error("Browser pairing returned no challenge.");
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: "en-US" });
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${fixture.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`, { waitUntil: "domcontentloaded" });
    expect(await page.evaluate(() => ({
      secure: window.isSecureContext,
      clipboard: navigator.clipboard !== undefined,
      randomUuid: typeof window.crypto.randomUUID === "function"
    }))).toEqual({ secure: false, clipboard: false, randomUuid: false });
    await page.locator(".connection-tabs > button").nth(2).click();
    await page.locator("details.device-authorization__manual > summary").click();
    await page.getByLabel("Joko node address").fill(fixture.baseUrl);
    await page.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challenge.challengeId));
    await page.getByLabel("Device name").fill("Private HTTP browser");
    await page.getByRole("checkbox", { name: "I trust this private network and accept unencrypted transport." }).check();
    await page.locator("form.pair-form button[type=submit]").click();
    const message = page.locator(`[data-user-msg-id="${messageId}"]`);
    try {
      await message.waitFor({ state: "visible", timeout: 20_000 });
    } catch (cause) {
      throw new Error(`The private HTTP task did not mount. ${JSON.stringify({ pageErrors })}`, { cause });
    }
    const clipboardValue = async (): Promise<string> => {
      await page.evaluate(() => {
        const input = document.createElement("textarea");
        input.id = "clipboard-reading-fixture";
        document.body.append(input);
      });
      const input = page.locator("#clipboard-reading-fixture");
      try { await input.press("ControlOrMeta+v"); return await input.inputValue(); }
      finally { await input.evaluate((element) => element.remove()); }
    };

    await message.locator(".message-user__bubble").hover();
    await message.getByRole("button", { name: "Copy", exact: true }).click();
    await message.getByRole("status").filter({ hasText: "Copied" }).waitFor();
    expect(await clipboardValue()).toBe(text);

    const menu = message.locator("details.message-action-menu");
    await menu.locator("summary").click();
    await menu.getByRole("menuitem", { name: "Copy message link" }).click();
    await message.getByRole("status").filter({ hasText: "Link copied" }).waitFor();
    const link = new URL(await clipboardValue());
    expect(link.origin).toBe(fixture.baseUrl);
    const anchor = new URL(link.hash.slice(1), link.origin);
    expect(anchor.pathname).toBe(`/tasks/${encodeURIComponent(sessionId)}`);
    expect(Object.fromEntries(anchor.searchParams)).toEqual({ event: messageId, message: messageId });

    await page.getByRole("button", { name: "Add tab", exact: true }).click();
    await page.getByRole("menuitem", { name: "New terminal", exact: true }).click();
    const terminal = page.locator(".interactive-terminal .xterm");
    const row = terminal.locator(".xterm-rows > div").filter({ hasText: terminalText });
    await row.scrollIntoViewIfNeeded();
    const bounds = await row.boundingBox();
    if (bounds === null) throw new Error("The original terminal text has no visible row.");
    await page.mouse.dblclick(bounds.x + 18, bounds.y + bounds.height / 2);
    await terminal.locator(".xterm-selection > div").first().waitFor({ state: "visible" });
    const input = terminal.locator("textarea.xterm-helper-textarea");
    expect(await input.evaluate(element => element === document.activeElement)).toBe(true);
    await page.keyboard.press("ControlOrMeta+c");
    expect(await input.evaluate(element => element === document.activeElement)).toBe(true);
    expect(await clipboardValue()).toBe(terminalText);
    const liveTerminals = (await manager.clients.terminal.listTerminals({ sessionId })).terminals;
    expect(liveTerminals).toHaveLength(1);
    const native = liveTerminals[0]!;
    // The external paste check leaves the terminal. Let the original view
    // regain focus and become writable before sending a single real key.
    await input.focus();
    await waitFor(() => input.evaluate(element => ({
      focused: element === element.ownerDocument.activeElement && element.ownerDocument.hasFocus(),
      writable: element instanceof HTMLTextAreaElement && !element.readOnly,
      feedback: element.closest(".interactive-terminal")?.querySelector(".interactive-terminal__status")?.textContent?.slice(0, 240)
    })), state => state.focused && state.writable, "the original terminal to accept input after the paste check");
    await input.press("x");
    const screen = await waitFor(async () => (await manager.clients.terminal.getTerminal({
      sessionId, terminalId: native.id, generation: native.generation
    })).serialized, value => value.includes("INPUT:78"), "terminal input after copying the selection");
    expect(screen).not.toContain("INPUT:03");
    expect(pageErrors).toEqual([]);
  });

  mountedIt("retains native selection while streaming repairs and later definitions update the document", { timeout: 120_000 }, async () => {
    fixture = await OrchestratorE2eFixture.start({
      webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!,
      profiles: [{ ...PI_LIKE_PROFILE, streamDelayMs: 0 }],
      createAdapter: (profile) => new MarkdownAdapter(profile)
    });
    const manager = await fixture.pair("Markdown manager");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
      createSessionMutation({ backendId: fixture.adapter().id, targetId: fixture.targetId(), displayName: "Markdown document" })));
    const adapter = fixture.adapter() as MarkdownAdapter;
    const challenge = await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Markdown browser" });
    if (challenge.challenge === undefined) throw new Error("Markdown pairing returned no challenge.");
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1200 }, reducedMotion: "no-preference", locale: "en-US" });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(fixture.baseUrl).origin });
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.name));
    await page.goto(`${fixture.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`, { waitUntil: "domcontentloaded" });
    await page.locator(".connection-tabs > button").nth(2).click();
    await page.locator('details.device-authorization__manual > summary').click();
    await page.getByLabel("Joko node address").fill(fixture.baseUrl);
    await page.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challenge.challengeId));
    await page.getByLabel("Device name").fill("Markdown browser");
    const automatic = page.locator(".connection-auto-choice").getByRole("checkbox");
    if (await automatic.getAttribute("aria-checked") !== "true") await automatic.click();
    await page.locator("form.pair-form button[type=submit]").click();
    await page.locator(`.timeline[data-timeline-session-id="${sessionId}"]`).waitFor({ state: "visible", timeout: 20_000 });
    await page.getByRole("button", { name: "Close Context tab", exact: true }).click();
    await page.getByRole("button", { name: "Open details", exact: true }).waitFor({ state: "visible", timeout: 30_000 });
    expect(await page.locator(".inspector-dock-group[data-edge]").count()).toBe(0);

    const operation = await submit(manager.clients.operation, manager.connectionId,
      sendInputMutation(sessionId, BigInt(fixture.application.store.getSession(sessionId).descriptor.binding.generation), "Stream a Markdown document"));
    const context = await waitFor(async () => adapter.context, (value) => value !== undefined, "the controlled Markdown Run");
    if (context === undefined) throw new Error("Markdown Run has no active context.");
    const nativeHistory: NativeHistoryEventContext = { identity: { entryId: "markdown-document-answer" } };
    const stableText = "Stable paragraph keeps native selection.";
    let source = `${stableText}\n\n[reference][target]\n\nGrowing tail.`;
    const append = async (delta: string): Promise<void> => {
      source += delta;
      await context.emit({ type: "text_delta", blockId: nativeHistory.identity!.entryId, delta, nativeHistory });
    };
    await context.emit({ type: "text_delta", blockId: nativeHistory.identity!.entryId, delta: source, nativeHistory });
    const body = page.locator(".message-assistant__body");
    await body.getByText(stableText, { exact: true }).waitFor({ state: "visible" });
    expect(await body.locator("a").count()).toBe(0);
    await waitFor(() => body.locator(".stream-word").count(), (value) => value > 0, "mounted streaming words");
    await frames(page);
    const selectionGeometry = await selectParagraphByMouse(page);
    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? "");
    expect(selected.trim(), JSON.stringify(selectionGeometry)).toBe(stableText);
    const observation = await body.locator("p").first().evaluateHandle((paragraph) => {
      const selection = window.getSelection();
      if (selection === null || selection.anchorNode === null || selection.focusNode === null) throw new Error("Native Markdown selection is absent.");
      const state = {
        paragraph, anchorNode: selection.anchorNode, anchorOffset: selection.anchorOffset,
        focusNode: selection.focusNode, focusOffset: selection.focusOffset,
        text: selection.toString(), mutations: 0,
        words: [...paragraph.querySelectorAll(".stream-word")].map((word) => ({ node: word, style: word.getAttribute("style"),
          key: word.getAttribute("data-wf-key"), startedAt: word.getAttribute("data-wf-started-at") })),
        observer: undefined as MutationObserver | undefined
      };
      state.observer = new MutationObserver((records) => { state.mutations += records.length; });
      state.observer.observe(paragraph, { attributes: true, childList: true, characterData: true, subtree: true });
      return state;
    });
    const continuity = async (): Promise<void> => {
      await frames(page);
      const result = await observation.evaluate((state) => {
        const selection = window.getSelection();
        state.mutations += state.observer!.takeRecords().length;
        return { invariants: {
          connected: state.paragraph.isConnected,
          sameBlock: document.querySelector(".message-assistant__body p") === state.paragraph,
          sameAnchor: selection?.anchorNode === state.anchorNode && selection.anchorOffset === state.anchorOffset,
          sameFocus: selection?.focusNode === state.focusNode && selection.focusOffset === state.focusOffset,
          sameText: selection?.toString() === state.text,
          sameWords: state.words.every((word) => word.node.isConnected && word.node.getAttribute("style") === word.style),
          mutations: state.mutations
        }, words: [...state.paragraph.querySelectorAll(".stream-word")].map((node, index) => ({
          sameNode: state.words[index]?.node === node, key: node.getAttribute("data-wf-key"),
          startedAt: node.getAttribute("data-wf-started-at"), style: node.getAttribute("style"),
          previous: { key: state.words[index]?.key, startedAt: state.words[index]?.startedAt, style: state.words[index]?.style }
        })) };
      });
      expect(result.invariants, JSON.stringify(result.words)).toEqual({ connected: true, sameBlock: true, sameAnchor: true, sameFocus: true, sameText: true, sameWords: true, mutations: 0 });
    };

    await append(" More words.\n\n```ts\nconst partial = \"unfinished");
    await waitFor(() => body.locator("pre code").textContent(), (value) => value === "const partial = \"unfinished\n", "the synthetic closing fence to render growing code");
    await continuity();
    const partialHistory = await manager.clients.session.listSessionTimeline({ sessionId, limit: 100 });
    const partialDeltas = partialHistory.events.flatMap((event) => event.payload?.kind.case === "textDelta" ? [event.payload.kind.value.delta] : []).join("");
    expect(partialDeltas).toBe(source);
    expect(partialDeltas.endsWith("\n```")).toBe(false);

    const referenceUrl = "https://example.test/reference?q=%5Ba%5D";
    const explicitUrl = "https://example.test/search?q=%5Ba%5D";
    const bareCorpus = "https://example.test/foo/93（含说明），https://other.test/y。";
    await append(`\";\n\`\`\`\n\n[target]: ${referenceUrl}\n\n${bareCorpus}\n\n[explicit](https://example.test/search?q=[a])`);
    await body.getByRole("link", { name: "reference", exact: true }).waitFor({ state: "visible" });
    expect(await body.getByRole("link", { name: "reference", exact: true }).getAttribute("href")).toBe(referenceUrl);
    expect(await body.locator("pre code").textContent()).toBe("const partial = \"unfinished\";\n");
    await continuity();
    expect(await body.locator("a").evaluateAll((links) => links.map((link) => link.getAttribute("href")))).toEqual([
      referenceUrl, "https://example.test/foo/93", "https://other.test/y", explicitUrl
    ]);
    expect(await body.textContent()).toContain(bareCorpus);
    await observation.evaluate((state) => state.observer!.disconnect());
    await observation.dispose();

    const terminalOwnerRefresh = page.waitForResponse((response) => response.ok()
      && new URL(response.url()).pathname === "/joko.v1.EventService/GetSnapshot", { timeout: 20_000 });
    await context.emit({ type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: source }], nativeHistory });
    await context.emit({ type: "done", outcome: "completed" });
    await waitFor(() => manager.clients.run.getRun({ runId: queueRunIdFrom(operation) }),
      (value) => value.run?.state === RunState.SUCCEEDED, "the Markdown Run to complete");
    await waitFor(() => body.locator(".stream-word,.streaming-cursor").count(), (value) => value === 0, "the final Markdown surface");
    expect(await body.locator("pre code").textContent()).toBe("const partial = \"unfinished\";\n");
    expect(await body.locator("a").evaluateAll((links) => links.map((link) => link.getAttribute("href")))).toEqual([
      referenceUrl, "https://example.test/foo/93", "https://other.test/y", explicitUrl
    ]);
    const history = await manager.clients.session.listSessionTimeline({ sessionId, limit: 100 });
    const completed = history.events.find((event) => event.payload?.kind.case === "messageCompleted"
      && event.payload.kind.value.role === MessageRole.ASSISTANT
      && event.payload.kind.value.nativeIdentity?.entryId === nativeHistory.identity!.entryId);
    if (completed?.payload?.kind.case !== "messageCompleted") throw new Error("Generated history has no completed Markdown answer.");
    expect(completed.payload.kind.value.blocks.map((block) => block.content)).toEqual([{ case: "text", value: source }]);

    const terminalWorkspaceDiff = await waitFor(async () => fixture!.application.store.listEvents({ sessionId })
      .find((event) => event.payload.type === "workspace_diff"), (value) => value !== undefined, "the durable terminal workspace projection");
    const refreshedOwner = fromBinary(GetSnapshotResponseSchema, await (await terminalOwnerRefresh).body()).snapshot;
    expect(refreshedOwner).toBeDefined();
    expect(refreshedOwner!.timeline).toEqual([]);
    expect(refreshedOwner!.resumeCursor!.sequence).toBeGreaterThanOrEqual(terminalWorkspaceDiff!.globalCursor);
    await frames(page);
    expect(await body.locator("pre code").textContent()).toBe("const partial = \"unfinished\";\n");

    const explicit = body.getByRole("link", { name: "explicit", exact: true });
    const beforeMenu = await markdownViewport(page);
    const originalLink = await explicit.elementHandle();
    if (originalLink === null) throw new Error("Completed Markdown has no explicit link.");
    await explicit.evaluate((node) => node.focus({ preventScroll: true }));
    try {
      await settledBounds(page, explicit);
    } catch (error) {
      const original = await originalLink.evaluate((node) => ({ connected: node.isConnected,
        visibility: getComputedStyle(node).visibility, display: getComputedStyle(node).display,
        rowConnected: node.closest("[data-timeline-item-id]")?.isConnected }));
      throw new Error(`Completed Markdown link geometry ${JSON.stringify({ beforeMenu, after: await markdownViewport(page), original })}`, { cause: error });
    }
    await originalLink.dispose();
    await page.keyboard.press("Shift+F10");
    const menu = page.getByRole("menu", { name: "Open link", exact: true });
    await menu.waitFor({ state: "visible" });
    await menu.getByRole("menuitem", { name: "Copy link", exact: true }).click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    const copyDiagnostics = { clipboardMatches: copied === explicitUrl, menu: await menu.count(), statuses: await menu.getByRole("status").allTextContents(),
      activeElement: await page.evaluate(() => document.activeElement?.outerHTML?.slice(0, 200)) };
    await waitFor(() => menu.getByRole("status").allTextContents(), (values) => values.includes("Link copied"), `the link-menu copy feedback ${JSON.stringify(copyDiagnostics)}`);
    expect(copied === explicitUrl).toBe(true);
    const menuFocus = await menu.evaluate((node) => ({ containsFocus: node.contains(node.ownerDocument.activeElement),
      activeElement: node.ownerDocument.activeElement?.outerHTML.slice(0, 200),
      items: [...node.querySelectorAll<HTMLButtonElement>("button")].map((button) => ({ disabled: button.disabled, text: button.textContent })) }));
    expect(menuFocus.containsFocus, JSON.stringify({ copyDiagnostics, menuFocus })).toBe(true);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
    expect(await explicit.evaluate((node) => node.ownerDocument.activeElement === node)).toBe(true);
    await page.goto(`${fixture.baseUrl}/#/settings/appearance`);
    const layout = page.getByRole("combobox", { name: "Conversation layout", exact: true });
    await layout.selectOption("wide");
    const width = page.getByRole("slider", { name: "Conversation width", exact: true });
    await width.waitFor({ state: "visible" });
    expect(await width.inputValue()).toBe("75");
    await width.press("End");
    await waitFor(() => page.evaluate(() => new Promise<boolean>((resolve, reject) => {
      const open = indexedDB.open("joko-ui"); open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result, read = db.transaction("preferences").objectStore("preferences").get("ui");
        read.onsuccess = () => { db.close(); resolve(read.result?.chatWidthPercent === 100 && read.result?.chatLayout === "wide"); };
        read.onerror = () => { db.close(); reject(read.error); };
      };
    })), Boolean, "the durable wide conversation preference");
    await page.reload();
    await page.locator(".app").waitFor({ state: "visible" });
    await page.goto(`${fixture.baseUrl}/#/settings/appearance`);
    await width.waitFor({ state: "visible" });
    expect(await layout.inputValue()).toBe("wide");
    expect(await width.inputValue()).toBe("100");
    await page.setViewportSize({ width: 1920, height: 1000 });
    await page.goto(`${fixture.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`);
    const pane = page.locator(".session-pane").filter({ has: page.locator(`[data-timeline-session-id="${sessionId}"]`) });
    const column = pane.locator(".timeline__virtual");
    const composer = pane.locator(".composer-stack");
    await column.waitFor({ state: "visible" });
    await composer.waitFor({ state: "visible" });
    const measuredWidth = (element: typeof column) => element.evaluate(node => node.getBoundingClientRect().width);
    const wideColumn = await measuredWidth(column);
    expect(wideColumn).toBeGreaterThan(914);
    expect(await measuredWidth(composer)).toBeCloseTo(wideColumn + 20, 0);
    await page.setViewportSize({ width: 650, height: 1000 });
    await frames(page);
    const narrowColumn = await measuredWidth(column);
    expect(narrowColumn).toBeGreaterThan(0);
    expect(narrowColumn).toBeLessThan(wideColumn);
    expect(await measuredWidth(composer)).toBeLessThanOrEqual(await measuredWidth(pane));
    expect(await measuredWidth(composer)).toBeCloseTo(narrowColumn + 20, 0);
    expect(pageErrors).toEqual([]);
  });
});

class MarkdownAdapter extends InstrumentedFakeAdapter {
  context: AdapterContext | undefined;

  override async send(input: PromptInput, context: AdapterContext): Promise<void> {
    this.sendCalls.push(input);
    await context.emit({ type: "message_complete", role: "user", blocks: [{ kind: "text", text: input.text }] });
    this.context = context;
  }
}

async function frames(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

function viewedRows(page: Page): Promise<ViewedTaskAttention[]> {
  return page.evaluate(() => {
    const key = Object.keys(window.localStorage).find(item => item.startsWith("joko.viewed-task-attention.v1:"));
    return key ? JSON.parse(window.localStorage.getItem(key) ?? "[]") as ViewedTaskAttention[] : [];
  });
}

async function selectParagraphByMouse(page: Page) {
  const paragraph = page.locator(".message-assistant__body p").first();
  const beforeSelection = await paragraph.boundingBox();
  if (beforeSelection === null) throw new Error("Stable Markdown paragraph is not mounted.");
  await page.mouse.click(Math.floor(beforeSelection.x) - 12, Math.round(beforeSelection.y + beforeSelection.height / 2));
  await settledBounds(page, paragraph);
  const geometry = await paragraph.evaluate((node) => {
    const walker = node.ownerDocument.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const first = walker.nextNode();
    let last = first;
    while (walker.nextNode() !== null) last = walker.currentNode;
    if (first === null || last === null) throw new Error("Stable Markdown paragraph has no text geometry.");
    const range = node.ownerDocument.createRange();
    range.setStart(first, 0);
    range.setEnd(last, last.textContent?.length ?? 0);
    const rectangles = [...range.getClientRects()];
    const start = rectangles[0];
    const end = rectangles.at(-1);
    if (start === undefined || end === undefined) throw new Error("Stable Markdown text has no visible rectangle.");
    // Native mouse coordinates are integral; keep both endpoints inside glyphs.
    const startX = Math.ceil(start.left) + 1;
    const startY = Math.round(start.top + start.height / 2);
    const endX = Math.ceil(end.right) - 1;
    const endY = Math.round(end.top + end.height / 2);
    return { startX, startY, endX, endY,
      startHit: node.ownerDocument.elementFromPoint(startX, startY)?.getAttribute("class"),
      endHit: node.ownerDocument.elementFromPoint(endX, endY)?.getAttribute("class"),
      userSelect: getComputedStyle(node).userSelect };
  });
  await page.mouse.move(geometry.startX, geometry.startY);
  await page.mouse.down();
  await frames(page);
  await page.mouse.move(geometry.endX, geometry.endY, { steps: 20 });
  await frames(page);
  await page.mouse.up();
  return geometry;
}

async function settledBounds(page: Page, element: Locator): Promise<void> {
  let previous: { left: number; top: number; width: number; height: number; scrollTop: number } | undefined;
  let stableFrames = 0;
  for (let frame = 0; frame < 90; frame += 1) {
    await frames(page);
    if (await element.count() === 0) throw new Error("Markdown pointer target disappeared.");
    const current = await element.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height, scrollTop: node.closest(".timeline")?.scrollTop ?? 0 };
    });
    stableFrames = previous !== undefined && Math.abs(current.left - previous.left) < 0.1
      && Math.abs(current.top - previous.top) < 0.1 && Math.abs(current.width - previous.width) < 0.1
      && Math.abs(current.height - previous.height) < 0.1 && Math.abs(current.scrollTop - previous.scrollTop) < 0.1 ? stableFrames + 1 : 0;
    previous = current;
    if (stableFrames >= 8) return;
  }
  throw new Error("Markdown pointer geometry did not settle.");
}

async function markdownViewport(page: Page) {
  return page.evaluate(() => {
    const timeline = document.querySelector<HTMLElement>(".timeline");
    const bodies = [...document.querySelectorAll(".message-assistant__body")];
    const spacer = timeline?.querySelector<HTMLElement>(".timeline__virtual");
    return { timeline: timeline === null ? null : { scrollTop: timeline.scrollTop, clientHeight: timeline.clientHeight,
      scrollHeight: timeline.scrollHeight, rows: timeline.querySelectorAll("[data-timeline-item-id]").length,
      className: timeline.className, connected: timeline.isConnected, offsetHeight: timeline.offsetHeight,
      rectHeight: timeline.getBoundingClientRect().height, spacerHeight: spacer?.style.height,
      welcome: timeline.querySelectorAll(".timeline-welcome").length },
      bodies: bodies.length, links: bodies.flatMap((body) => [...body.querySelectorAll("a")].map((link) => ({
        explicit: link.textContent === "explicit", connected: link.isConnected,
        ariaHidden: link.closest('[aria-hidden="true"]')?.className,
        inert: link.closest("[inert]")?.className,
        top: link.getBoundingClientRect().top, height: link.getBoundingClientRect().height,
        visibility: getComputedStyle(link).visibility, display: getComputedStyle(link).display
      }))) };
  });
}
