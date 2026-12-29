import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fromBinary } from "@bufbuild/protobuf";
import { chromium } from "playwright-core";
import { expect } from "vitest";
import { GetPluginEngineAccountsRequestSchema, MessageRole, OperationState, RunState } from "@joko/contracts";
import { pairMountedNode, routeFixtureDiscovery, waitFor } from "./fixture.js";
import { abortRunMutation, createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import type { RealPiSystemFixture } from "./real-pi-fixture.js";

export async function exerciseMountedEngineAccounts(fixture: RealPiSystemFixture, owner: Awaited<ReturnType<RealPiSystemFixture["pair"]>>,
  backendId: string, targetId: string, scenario: "account windows" | "capacity windows") {
  const browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
  try {
    const open = async (label: string) => {
      const context = await browser.newContext({ viewport: { width: 1680, height: 980 }, locale: "en-US" });
      await routeFixtureDiscovery(context, fixture.baseUrl);
      const page = await context.newPage(), requests = { reads: 0, watches: 0 };
      page.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (path === "/joko.v1.BackendService/GetPluginEngineAccounts") requests.reads++;
        if (path === "/joko.v1.BackendService/WatchPluginEngineAccounts") requests.watches++;
      });
      await page.goto(fixture.baseUrl + "/#/settings/providers", { waitUntil: "domcontentloaded" });
      await pairMountedNode(page, fixture, label);
      await page.locator(".provider-master-row", { hasText: "ACP fixture" }).click();
      const settings = page.locator("section.provider-detail-section").filter({ has: page.getByRole("heading", { name: "Engine accounts" }) });
      await settings.getByRole("group", { name: "Original", exact: true }).waitFor();
      return { page, settings, requests };
    };
    const editor = await open("Account editor"), observer = await open("Account observer");
    const initialReads = observer.requests.reads;
    expect(observer.requests.watches).toBeGreaterThan(0);
    await editor.settings.getByRole("button", { name: "Add account", exact: true }).click();
    const login = editor.page.getByRole("dialog", { name: "Add account" });
    await login.getByLabel("Key", { exact: true }).fill("private-fixture-input");
    await login.getByRole("button", { name: "Start sign-in" }).click();
    const account = editor.settings.getByRole("group", { name: "Independent identity", exact: true });
    await observer.settings.getByRole("group", { name: "Independent identity", exact: true }).getByText(/63\.5/).waitFor({ timeout: 12_000 });
    expect(observer.requests.reads).toBe(initialReads);
    await editor.settings.getByText("Account change saved.", { exact: true }).waitFor();

    const { clients, connectionId } = owner;
    const readAccounts = async () => (await clients.backend.getPluginEngineAccounts({ backendId })).pool!.accounts;
    const accountId = (await readAccounts()).find(row => row.identity === "Independent identity")!.id;
    const browserState = join(fixture.rootDirectory, "data", "extension-acp", "accounts", backendId, accountId, "browser-state");
    const refresh = editor.settings.getByRole("button", { name: "Refresh", exact: true });
    await writeFile(browserState, "status-unavailable");
    await refresh.click();
    const retry = account.getByRole("button", { name: "Retry", exact: true });
    await retry.waitFor();
    expect(await editor.settings.getByRole("group", { name: "Original", exact: true }).getByRole("button", { name: "Retry", exact: true }).count()).toBe(0);
    const beforeRetry = await readAccounts();
    expect(beforeRetry.find(row => row.id === accountId)?.statusUnavailable).toBe(true);
    const refreshed: Array<string | undefined> = [];
    editor.page.on("request", request => {
      const body = request.postDataBuffer();
      if (!body || !request.url().endsWith("/joko.v1.BackendService/GetPluginEngineAccounts")) return;
      const { refresh, refreshAccountId } = fromBinary(GetPluginEngineAccountsRequestSchema, body);
      if (refresh || refreshAccountId !== undefined) refreshed.push(refreshAccountId);
    });
    await retry.click();
    await account.getByRole("alert").getByText("Could not read this account's status.", { exact: true }).waitFor();
    await writeFile(browserState, "available");
    await retry.click();
    await retry.waitFor({ state: "hidden" });
    await account.getByText(/Authenticated/).waitFor();
    const afterRetry = await readAccounts();
    expect(afterRetry.find(row => row.id === accountId)).toMatchObject({ state: "signed-in", statusUnavailable: false });
    expect(refreshed).toEqual([accountId, accountId]);
    expect(afterRetry.find(row => row.original)?.quota).toEqual(beforeRetry.find(row => row.original)?.quota);
    expect(observer.requests.reads).toBe(initialReads);

    const result = await submit(clients.operation, connectionId, createSessionMutation({ backendId, targetId, providerId: backendId, modelId: "default", displayName: "Observed ACP account" }));
    expect(result.state, result.error?.message).toBe(OperationState.SUCCEEDED);
    const sessionId = sessionIdFrom(result);
    await observer.page.evaluate(id => { location.hash = "#/tasks/" + id; }, sessionId);
    const timeline = observer.page.locator(`.timeline[data-timeline-session-id="${sessionId}"]`);
    await timeline.waitFor();
    const initial = (await clients.session.getSession({ sessionId })).session!;
    async function reconnect() {
      await observer.page.reload({ waitUntil: "domcontentloaded" });
      const savedNodes = observer.page.getByRole("button", { name: "Saved nodes", exact: true });
      const taskAccount = observer.page.getByRole("button", { name: "Task account", exact: true });
      if (await Promise.race([savedNodes.waitFor().then(() => true), taskAccount.waitFor().then(() => false)])) {
        await savedNodes.click();
        await observer.page.locator(".connection-card .profile-card").filter({ hasText: fixture.baseUrl })
          .getByRole("button", { name: "Connect", exact: true }).click();
      }
      return taskAccount;
    }

    if (scenario === "capacity windows") {
      await account.getByText("Est. capacity · Learning · 0% of 10% observed", { exact: true }).click();
      await account.getByText(/This computer needs to observe a 10% quota change/).waitFor();
      const segmented = queueRunIdFrom(await submit(clients.operation, connectionId,
        sendInputMutation(sessionId, initial.version!.generation, "segmented ACP response")));
      const { run } = await waitFor(() => clients.run.getRun({ runId: segmented }),
        result => result.run?.state === RunState.SUCCEEDED, "the segmented ACP reply");
      expect(run?.usage?.usage).toMatchObject({ inputTokens: 10n, outputTokens: 4n, totalTokens: 14n });
      await timeline.getByText("ACP final answer.", { exact: true }).waitFor();
      await observer.page.getByRole("button", { name: "Task account", exact: true }).click();
      const task = observer.page.getByRole("dialog", { name: "Task account" });
      await task.getByText("Independent identity", { exact: true }).waitFor();
      await task.getByText(/63\.5/).waitFor();
      const beforeLearning = observer.requests.reads;
      expect(await task.getByText(/Learning/).count()).toBe(0);
      // The segmented response reports 14 tokens. One change from 63.5 to
      // 43.5 percent remaining teaches only the original independent login.
      await writeFile(browserState, "after-usage");
      await refresh.click();
      await account.getByText(/43\.5/).waitFor();
      const learned = (await readAccounts()).find(row => row.id === accountId)!;
      expect(learned.quota?.windows[0]?.capacity).toMatchObject({ status: "ready", sampleCount: 1,
        observedDeltaPercent: 20, fullTokens: 70, remainingTokens: 30, currentWindowTokens: 14 });
      expect(learned.quota?.windows[1]?.capacity).toBeUndefined();
      const estimate = "Est. capacity · ~<1k tokens · ~<1k tokens left";
      await Promise.all([account, task].map(panel => panel.getByText(estimate, { exact: true }).waitFor()));
      expect(await editor.settings.getByRole("group", { name: "Original", exact: true }).getByText(estimate).count()).toBe(0);
      await writeFile(browserState, "available");
      await refresh.click();
      await task.getByText(/63\.5/).waitFor();
      expect(observer.requests.reads).toBe(beforeLearning);
      await task.getByRole("button", { name: "Close", exact: true }).click();
      await task.waitFor({ state: "hidden" });
      await observer.page.getByRole("button", { name: "Task account", exact: true }).click();
      await task.getByText(estimate, { exact: true }).waitFor();
      await writeFile(browserState, "signed-out");
      await refresh.click();
      await task.getByText(/Signed out/).waitFor({ timeout: 10_000 });
      expect(await task.getByText(/Est\. capacity/).count()).toBe(0);
      await (await reconnect()).click();
      await task.getByText(/Signed out/).waitFor();
      expect(await task.getByText(/Est\. capacity/).count()).toBe(0);
      return;
    }
    const prompt = "single ACP response";
    const replyRun = queueRunIdFrom(await submit(clients.operation, connectionId, sendInputMutation(sessionId, initial.version!.generation, prompt)));
    await waitFor(() => clients.run.getRun({ runId: replyRun }), result => result.run?.state === RunState.SUCCEEDED, "the ACP foreground reply");
    const completion = (await clients.session.listSessionTimeline({ sessionId, limit: 100 })).events.find(event =>
      event.identity?.runId === replyRun && event.payload?.kind.case === "messageCompleted" && event.payload.kind.value.role === MessageRole.ASSISTANT);
    if (completion?.payload?.kind.case !== "messageCompleted") throw new Error("Missing the ACP foreground completion.");
    const finalRow = timeline.locator(`[data-timeline-item-ids~="${completion.payload.kind.value.messageId}"]`);
    const expectOneReply = async () => {
      await finalRow.getByText("new: " + prompt, { exact: true }).waitFor();
      expect(await timeline.getByText("new: " + prompt, { exact: true }).count()).toBe(1);
    };
    await expectOneReply();
    const segmentsRun = queueRunIdFrom(await submit(clients.operation, connectionId,
      sendInputMutation(sessionId, initial.version!.generation, "segmented ACP response")));
    await waitFor(() => clients.run.getRun({ runId: segmentsRun }), result => result.run?.state === RunState.SUCCEEDED, "the segmented ACP reply");
    const segments = (await clients.session.listSessionTimeline({ sessionId, limit: 100 })).events.flatMap(event =>
      event.identity?.runId === segmentsRun && event.payload?.kind.case === "messageCompleted" && event.payload.kind.value.role === MessageRole.ASSISTANT
        ? [event.payload.kind.value.messageId] : []);
    expect(segments).toHaveLength(2);
    const expectSegments = async () => {
      for (const [index, text] of ["ACP progress report.", "ACP final answer."].entries()) {
        await timeline.locator(`[data-timeline-item-ids~="${segments[index]}"]`).getByText(text, { exact: true }).waitFor();
        expect(await timeline.getByText(text, { exact: true }).count()).toBe(1);
      }
    };
    await expectSegments();
    const thoughtRun = queueRunIdFrom(await submit(clients.operation, connectionId,
      sendInputMutation(sessionId, initial.version!.generation, "ACP thought receipt")));
    await waitFor(() => clients.run.getRun({ runId: thoughtRun }), result => result.run?.state === RunState.SUCCEEDED, "the ACP thinking phases");
    const thoughtEvents = (await clients.session.listSessionTimeline({ sessionId, limit: 100 })).events.filter(event => event.identity?.runId === thoughtRun);
    const sources = [...new Set(thoughtEvents.flatMap(event => event.payload?.kind.case === "thinkingDelta"
      ? [event.payload.kind.value.messageId + ":thinking:" + event.payload.kind.value.contentIndex] : []))];
    expect(sources).toHaveLength(2);
    const finished = thoughtEvents.flatMap(event => event.payload?.kind.case === "messageCompleted" && event.payload.kind.value.role === MessageRole.ASSISTANT
      ? [event.payload.kind.value.messageId] : []);
    expect(finished).toHaveLength(2);
    const mountedRows = () => timeline.locator("[data-timeline-item-ids]").evaluateAll(rows => rows.map(row => ({
      key: row.getAttribute("data-timeline-item-id")!,
      children: (row.getAttribute("data-timeline-item-ids") ?? "").split(" ").filter(id => id.includes(":thinking:"))
    })));
    const expectThinkingOnce = async (tail: Awaited<ReturnType<typeof mountedRows>> = []) => {
      for (const [index, text] of ["Checking.", "Ready."].entries()) {
        await timeline.locator(`[data-timeline-item-ids~="${finished[index]}"]`).getByText(text, { exact: true }).waitFor();
        expect(await timeline.getByText(text, { exact: true }).count()).toBe(1);
      }
      // A folded work group can be mounted in both viewports. Count that row once,
      // retaining duplicate children within a row and across distinct rows.
      const observed = new Map<string, string[]>();
      for (const { key, children } of [...await mountedRows(), ...tail]) {
        expect(key).toBeTruthy();
        if (observed.has(key)) expect(children).toEqual(observed.get(key));
        else observed.set(key, children);
      }
      expect([...observed.values()].flat()).toEqual(sources);
    };
    await expectThinkingOnce();
    const planRun = queueRunIdFrom(await submit(clients.operation, connectionId,
      sendInputMutation(sessionId, initial.version!.generation, "ACP plan and tool boundaries")));
    const plan = timeline.locator("[data-inline-plan-card]");
    const expectOnePlan = async () => {
      await plan.locator(".inline-plan__count").filter({ hasText: /^1\/2$/u }).waitFor();
      expect(await plan.count()).toBe(1);
      expect(await plan.locator(".inline-plan__step.is-completed").allTextContents()).toEqual(["Inspect"]);
      expect(await plan.locator(".inline-plan__step.is-inProgress").allTextContents()).toEqual(["Write"]);
    };
    await expectOnePlan();
    const activePlan = await plan.getAttribute("data-inline-plan-key");
    expect(activePlan).toBeTruthy();
    await writeFile(join(fixture.workspaceDirectory, "finish-acp-plan"), "continue", "utf8");
    await waitFor(() => clients.run.getRun({ runId: planRun }), result => result.run?.state === RunState.SUCCEEDED, "the ACP plan receipt");
    const planEvents = (await clients.session.listSessionTimeline({ sessionId, limit: 100 })).events.filter(event => event.identity?.runId === planRun);
    const source = planEvents.flatMap(event => event.payload?.kind.case === "thinkingDelta" && event.payload.kind.value.final
      ? [event.payload.kind.value.messageId + ":thinking:" + event.payload.kind.value.contentIndex] : []);
    expect(source).toHaveLength(1);
    sources.push(...source);
    const expectSettledPlan = async () => {
      await timeline.getByText("Finished.", { exact: true }).waitFor();
      await expectOnePlan();
      expect(await plan.getAttribute("data-inline-plan-key")).toBe(activePlan);
      expect(await timeline.getByText("Late replacement", { exact: true }).count()).toBe(0);
    };
    await expectSettledPlan();
    await observer.page.getByRole("button", { name: "Task account", exact: true }).click();
    const task = observer.page.getByRole("dialog", { name: "Task account" });
    await task.getByText("Independent identity", { exact: true }).waitFor();
    await task.getByText(/0 active/).waitFor();
    expect(await task.textContent()).not.toContain("Original");
    const taskReads = observer.requests.reads;
    const { session } = await clients.session.getSession({ sessionId });
    const runId = queueRunIdFrom(await submit(clients.operation, connectionId, sendInputMutation(sessionId, session!.version!.generation, "cancel-check")));
    await Promise.all([account, task].map(panel => panel.getByText(/1 active/).waitFor({ timeout: 10_000 })));
    expect((await submit(clients.operation, connectionId, abortRunMutation(runId))).state).toBe(OperationState.SUCCEEDED);
    await Promise.all([account, task].map(panel => panel.getByText(/0 active/).waitFor({ timeout: 10_000 })));
    const bound = (await clients.backend.getPluginEngineAccounts({ backendId, sessionId })).pool!;
    expect(bound.accounts.map(row => row.id)).toEqual([bound.boundAccountId]);
    expect(bound.boundAccountId).toBe(accountId);
    await writeFile(browserState, "signed-out");
    await refresh.click();
    await task.getByText(/Signed out/).waitFor({ timeout: 10_000 });
    expect(await task.getByText(/63\.5/).count()).toBe(0);
    expect(observer.requests.reads).toBe(taskReads);
    const taskAccount = await reconnect();
    await expectSettledPlan();
    const tail = await mountedRows();
    // Reload follows the newest turn. Use the timeline's history control to
    // mount earlier rows before looking up the original completion identities.
    await timeline.press("Home");
    await expectOneReply();
    await expectSegments();
    await expectThinkingOnce(tail);
    await taskAccount.click();
    await task.getByText(/Signed out/).waitFor();
    expect(await task.getByText("Independent identity", { exact: true }).count()).toBe(1);
    expect(await task.getByText(/63\.5/).count()).toBe(0);
  } finally { await browser.close(); }
}
