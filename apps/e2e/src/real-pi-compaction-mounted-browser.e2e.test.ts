import { create, fromBinary } from "@bufbuild/protobuf";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CompactionState,
  GetSessionStatisticsRequestSchema,
  GetTaskProviderGroupUsageRequestSchema,
  ListRuntimeCommandsRequestSchema,
  ListSessionResourcesRequestSchema,
  RunState,
  SessionAttentionAcknowledgementIntent,
  SessionSnapshotScopeSchema,
  SnapshotScopeSchema,
  SubmitOperationRequestSchema
} from "@joko/contracts";
import { chromium, type Browser, type Page, type Request, type Route } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";

import { waitFor } from "./fixture.js";
import { contextInspectorTrigger, requestContextCompaction } from "./real-pi-context-inspector.js";
import { createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

const mountedIt = process.env.JOKO_BROWSER_EXECUTABLE?.trim()
  && process.env.JOKO_MOUNTED_WEB_DIR?.trim() ? it : it.skip;

describe("mounted Pi compaction product chain", () => {
  let fixture: RealPiSystemFixture | undefined;
  let browser: Browser | undefined;
  let releasePendingProvider: (() => void) | undefined;
  let failureState: (() => Promise<unknown>) | undefined;

  afterEach(async ({ task }) => {
    if (task.result?.state === "fail" && browser !== undefined) {
      try {
        const page = browser.contexts()[0]?.pages()[0];
        console.error("Mounted compaction failure state", JSON.stringify({
          server: await failureState?.(),
          page: (await page?.locator("body").innerText())?.slice(0, 6_000),
          rings: await page?.locator(".context-capacity-ring").evaluateAll((elements) =>
            elements.map((element) => element.outerHTML.slice(0, 2_000)))
        }));
        if (page !== undefined && process.env.RUNNER_TEMP !== undefined) {
          const directory = join(process.env.RUNNER_TEMP, "joko-web-evidence", "compaction");
          await mkdir(directory, { recursive: true });
          await page.screenshot({ path: join(directory, task.name.includes("overflow")
            ? "overflow-failed.png" : task.name.includes("threshold") ? "threshold-failed.png" : "manual-failed.png"),
          fullPage: true, timeout: 5_000 });
        }
      } catch {
        console.error("Mounted compaction failure evidence was unavailable.");
      }
    }
    failureState = undefined;
    releasePendingProvider?.();
    releasePendingProvider = undefined;
    await browser?.close();
    browser = undefined;
    await fixture?.close({ removeRoot: true });
    fixture = undefined;
  });

  mountedIt("keeps typed manual outcomes, route ownership, live feedback and restart recovery aligned", { timeout: 180_000 }, async (context) => {
    let releaseSummary: (() => void) | undefined;
    let holdNextSummary = false;
    let failSummary = false;
    const summaryGate = new Promise<void>((resolve) => { releaseSummary = resolve; });
    releasePendingProvider = releaseSummary;
    fixture = await RealPiSystemFixture.start({
      webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!,
      keepRoot: true,
      enableInternalServer: true,
      piSettings: { compaction: { enabled: true, reserveTokens: 0, keepRecentTokens: 1 } },
      providerResponder: async ({ requestNumber }) => {
        if (holdNextSummary) {
          holdNextSummary = false;
          await summaryGate;
        }
        if (failSummary) throw new Error("Controlled compaction Provider failure.");
        return { kind: "text", text: `Mounted Pi reply ${requestNumber}` };
      }
    });
    const rootDirectory = fixture.rootDirectory;
    const webDirectory = process.env.JOKO_MOUNTED_WEB_DIR!;
    const port = Number(new URL(fixture.baseUrl).port);
    const internalPort = fixture.application.config.internalPort;
    const manager = await fixture.pair("Mounted Pi compaction manager");
    const createSession = async (name: string) => sessionIdFrom(await submit(
      manager.clients.operation,
      manager.connectionId,
      createSessionMutation({
        backendId: "pi",
        targetId: "workspace-real-pi",
        displayName: name,
        providerId: REAL_PI_PROVIDER_ID,
        modelId: REAL_PI_MODEL_ID,
        effortId: "off"
      })
    ));
    const compactSessionId = await createSession("Mounted compact outcomes");
    let observedSessionId = compactSessionId;
    failureState = async () => {
      const { session } = await manager.clients.session.getSession({ sessionId: observedSessionId });
      return { sessionId: observedSessionId, state: session?.state, compacting: session?.contextState?.compacting,
        usedTokens: session?.context?.usedTokens.toString(),
        compactions: fixture!.application.store.listEvents({ sessionId: observedSessionId })
          .flatMap((event) => event.payload.type === "compaction"
            ? [{ state: event.payload.state, reason: event.payload.reason }] : []).slice(-8) };
    };
    const otherSessionId = await createSession("Mounted route owner");
    const failingSessionId = await createSession("Mounted compact failure");
    const send = async (sessionId: string, text: string) => {
      const generation = BigInt(fixture!.application.store.getSession(sessionId).descriptor.binding.generation);
      const queued = await submit(manager.clients.operation, manager.connectionId,
        sendInputMutation(sessionId, generation, text));
      const runId = queueRunIdFrom(queued);
      await waitFor(() => manager.clients.run.getRun({ runId }),
        (response) => response.run?.state === RunState.SUCCEEDED, `Pi turn: ${text}`, 30_000);
      return runId;
    };
    const timelineStates = async (sessionId: string) => {
      const response = await manager.clients.event.getSnapshot({ scope: create(SnapshotScopeSchema, {
        kind: { case: "session", value: create(SessionSnapshotScopeSchema, { sessionId, recentTimelineItems: 500 }) }
      }) });
      return (response.snapshot?.timeline ?? []).flatMap((item) => item.payload?.kind.case === "compactionChanged"
        ? [item.payload.kind.value.state] : []);
    };
    await send(compactSessionId, "One turn for a manual Pi compaction.");
    await send(failingSessionId, "First turn for a genuine Provider failure.");
    await send(failingSessionId, "Second turn for a genuine Provider failure.");
    const failingSessionReply = `Mounted Pi reply ${fixture.providerRequests.length}`;

    const challenge = await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Mounted Pi compact Web" });
    if (challenge.challenge === undefined) throw new Error("Mounted Web pairing returned no challenge.");
    const pairingCode = fixture.pairingCode(challenge.challenge.challengeId);
    const taskUrl = (sessionId: string) => `${fixture!.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`;
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    let attentionBeforeResume: bigint | undefined;
    const permittedAttentionErrors: string[] = [];
    const permittedUsageErrors: string[] = [];
    const observedUsageGenerations: { sessionId: string; requested: string; current: string; afterResume: boolean }[] = [];
    const permittedAttentionCursors: { submitted: string; current: string; generation: string }[] = [];
    let usagePhase = "initial";
    const { errors, settle: settleBrowserErrors, pauseUsageCapture, resumeUsageCapture, usageDiagnostics } = await observeBrowserErrors(page, conflict => {
      if (attentionBeforeResume === undefined || conflict.sessionId !== compactSessionId
        || conflict.intent !== SessionAttentionAcknowledgementIntent.VIEWED) return;
      const current = fixture!.application.store.getSessionAttention(compactSessionId);
      if (conflict.generation !== BigInt(current.attentionGeneration) || conflict.sequence <= 0n
        || conflict.sequence >= current.attentionCursor) return;
      permittedAttentionErrors.push(conflict.responseError, conflict.consoleError);
      permittedAttentionCursors.push({ submitted: conflict.sequence.toString(), current: current.attentionCursor.toString(),
        generation: conflict.generation.toString() });
    }, stale => {
      const generation = BigInt(fixture!.application.store.getSession(stale.sessionId).descriptor.binding.generation);
      observedUsageGenerations.push({ sessionId: stale.sessionId, requested: stale.generation.toString(),
        current: generation.toString(), afterResume: attentionBeforeResume !== undefined });
      if (attentionBeforeResume === undefined || stale.sessionId !== compactSessionId) return;
      if (stale.generation <= 0n || stale.generation >= generation) return;
      permittedUsageErrors.push(stale.responseError, stale.consoleError);
    }, () => usagePhase);
    context.onTestFailed(() => console.error("[compaction-usage-capture]", JSON.stringify({
      phase: usagePhase, browserErrorCount: errors.length, permittedAttentionErrorCount: permittedAttentionErrors.length,
      permittedUsageErrorCount: permittedUsageErrors.length, ...usageDiagnostics()
    })));
    await page.goto(taskUrl(compactSessionId), { waitUntil: "domcontentloaded" });
    await page.locator(".connection-tabs > button").nth(2).click();
    await page.locator('details.device-authorization__manual > summary').click();
    await page.getByLabel("Joko node address").fill(fixture.baseUrl);
    await page.getByLabel("Pairing code").fill(pairingCode);
    await page.getByLabel("Device name").fill("Mounted Pi compact Web");
    await page.locator("form.pair-form button[type=submit]").click();

    const compactTrigger = (sessionId: string) => contextInspectorTrigger(page.locator(`.session-pane[data-input-session-id='${sessionId}']`));
    const trigger = compactTrigger(compactSessionId);
    try {
      await trigger.waitFor({ state: "visible", timeout: 30_000 });
    } catch (error) {
      throw new Error(`The mounted compact control was unavailable: ${JSON.stringify({
        page: (await page.locator("body").innerText()).slice(0, 5_000),
        rings: await page.locator(".context-capacity-ring").allTextContents()
      })}`, { cause: error });
    }
    usagePhase = "initial-drain";
    await pauseUsageCapture();
    await settleBrowserErrors();
    errors.splice(0);
    usagePhase = "active";
    await resumeUsageCapture();
    await requestContextCompaction(trigger, "One turn for a manual Pi compaction.");
    const confirmation = page.getByRole("dialog", { name: "Compact context?" });
    await confirmation.waitFor({ state: "visible" });
    const cancel = confirmation.getByRole("button", { name: "Cancel" });
    expect(await cancel.evaluate((element) => element === document.activeElement)).toBe(true);
    await cancel.press("Escape");
    await confirmation.waitFor({ state: "hidden" });
    await waitFor(() => trigger.evaluate((element) => element === document.activeElement),
      (focused) => focused, "focus returning to the active compact control");
    expect(await timelineStates(compactSessionId)).toEqual([]);
    expect((await manager.clients.session.getSession({ sessionId: compactSessionId })).session?.context?.usedTokens).toBeGreaterThan(0n);

    await requestContextCompaction(trigger);
    await confirmation.getByRole("button", { name: "Compact", exact: true }).click();
    const feedback = page.locator(".compact-action-feedback");
    await page.locator(".compact-action-feedback--compacted").waitFor({ state: "visible", timeout: 30_000 });
    expect(await feedback.getAttribute("role")).toBe("status");
    expect(await feedback.getAttribute("aria-live")).toBe("polite");
    expect(await feedback.innerText()).toContain("Context compacted");
    expect(await timelineStates(compactSessionId)).toContain(CompactionState.COMPLETED);
    const compacted = (await manager.clients.session.getSession({ sessionId: compactSessionId })).session;
    expect(compacted?.sessionId).toBe(compactSessionId);
    expect(compacted?.context).toBeUndefined();
    const compactedStats = (await manager.clients.session.getSessionStatistics({ sessionId: compactSessionId })).statistics;
    expect(compactedStats?.usage?.inputTokens).toBeGreaterThan(0n);
    expect(compactedStats?.context).toBeUndefined();
    await waitFor(() => trigger.innerText(), text => text.trim() === "—", "the mounted ring to display unknown context", 30_000);
    await feedback.getByRole("button", { name: "Dismiss" }).click();

    await requestContextCompaction(trigger);
    expect(await confirmation.innerText()).toContain("Current context capacity is unavailable.");
    await confirmation.getByRole("button", { name: "Compact", exact: true }).click();
    await page.locator(".compact-action-feedback--noop").waitFor({ state: "visible", timeout: 30_000 });
    expect(await feedback.innerText()).toContain("already compact");
    expect(await timelineStates(compactSessionId)).toContain(CompactionState.NO_OP);
    await feedback.getByRole("button", { name: "Dismiss" }).click();

    await send(compactSessionId, "A new turn after compaction is available to summarize.");
    await waitFor(() => manager.clients.session.getSession({ sessionId: compactSessionId }),
      response => (response.session?.context?.usedTokens ?? 0n) > 0n, "current context usage after the next native response", 30_000);
    const requestsBeforeSummary = fixture.providerRequests.length;
    const completedBeforeSummary = (await timelineStates(compactSessionId)).filter(state => state === CompactionState.COMPLETED).length;
    holdNextSummary = true;
    await requestContextCompaction(trigger);
    await confirmation.getByRole("button", { name: "Compact", exact: true }).click();
    await waitFor(() => Promise.resolve(fixture!.providerRequests.length), (count) => count > requestsBeforeSummary,
      "the installed Pi summary request", 30_000);
    await navigateMountedTask(page, otherSessionId, "Mounted route owner");
    releaseSummary?.();
    releasePendingProvider = undefined;
    await waitFor(() => timelineStates(compactSessionId),
      states => states.filter(state => state === CompactionState.COMPLETED).length > completedBeforeSummary,
      "the held native compaction to complete", 30_000);
    expect(await page.locator(".compact-action-feedback").count()).toBe(0);
    await navigateMountedTask(page, compactSessionId, "Mounted compact outcomes");
    await page.getByText("Context compacted", { exact: true }).first().waitFor({ state: "visible", timeout: 30_000 });

    observedSessionId = failingSessionId;
    await navigateMountedTask(page, failingSessionId, "Mounted compact failure");
    // The route heading can render from the owner snapshot before the task
    // timeline catches up. Wait for the finished turn before pressing its ring.
    await page.locator(`.timeline[data-timeline-session-id='${failingSessionId}']:not([aria-busy='true'])`)
      .getByText(failingSessionReply, { exact: true }).waitFor({ state: "visible" });
    const failingTrigger = compactTrigger(failingSessionId);
    await failingTrigger.waitFor({ state: "visible" });
    const compactControlBeforeClick = await failingTrigger.evaluate(button => ({
      element: button.tagName, label: button.getAttribute("aria-label"),
      bounds: button.getBoundingClientRect().toJSON()
    }));
    await page.evaluate(() => {
      const phases: unknown[] = [];
      for (const type of ["pointerdown", "pointerup", "click"] as const) {
        document.addEventListener(type, event => {
          const target = event.target instanceof Element ? event.target : undefined;
          const owner = target?.closest<HTMLElement>(".session-pane");
          const control = owner?.querySelector<HTMLElement>(".context-capacity-ring");
          phases.push({ type, time: performance.now(), x: event.clientX, y: event.clientY,
            element: target?.tagName, button: target?.closest("button")?.getAttribute("aria-label"),
            sessionId: owner?.dataset.inputSessionId, generation: owner?.dataset.inputSessionGeneration,
            control: control === undefined || control === null ? undefined : { element: control.tagName,
              label: control.getAttribute("aria-label"), bounds: control.getBoundingClientRect().toJSON() }
          });
          document.documentElement.dataset.compactionClickTarget = JSON.stringify(phases);
        }, { capture: true, once: true });
      }
    });
    const requestsBeforeFailure = fixture.providerRequests.length;
    failSummary = true;
    await requestContextCompaction(failingTrigger, "Second turn for a genuine Provider failure.");
    await confirmation.getByRole("button", { name: "Compact", exact: true }).click().catch(async (cause: unknown) => {
      throw new Error(`Could not confirm manual compaction: ${JSON.stringify({
        compactControlBeforeClick,
        clickTarget: await page.locator("html").getAttribute("data-compaction-click-target"),
        browserErrors: errors
      })}`, { cause });
    });
    const failure = page.locator(".compact-action-feedback--failure");
    await failure.waitFor({ state: "visible", timeout: 30_000 }).catch(async (error: unknown) => {
      throw new Error(`Mounted Pi failure feedback was absent: ${JSON.stringify({
        feedback: await page.locator(".compact-action-feedback").allTextContents(),
        timeline: await timelineStates(failingSessionId),
        providerRequests: fixture!.providerRequests.length
      })}`, { cause: error });
    });
    failSummary = false;
    expect(await failure.getAttribute("role")).toBe("alert");
    expect(await failure.getAttribute("aria-live")).toBe("assertive");
    expect(await failure.innerText()).toContain("Couldn't compact context");
    const failureStates = await timelineStates(failingSessionId);
    expect(failureStates).toContain(CompactionState.FAILED);
    expect(failureStates).not.toContain(CompactionState.NO_OP);
    expect(fixture.providerRequests.length).toBeGreaterThan(requestsBeforeFailure);
    expect(errors.filter((error) => error.startsWith("pageerror:"))).toEqual([]);
    // The controlled Provider refusal is intentionally surfaced as HTTP 503.
    usagePhase = "provider-failure-drain";
    await pauseUsageCapture();
    await settleBrowserErrors();
    errors.splice(0);

    observedSessionId = compactSessionId;
    const readNativeCompactions = async (pi: typeof manager.clients.pi) =>
      (await pi.listPiEntries({ sessionId: compactSessionId })).entries
        .filter(entry => entry.payload.case === "compaction").map(entry => entry.entryId);
    const nativeCompactions = await readNativeCompactions(manager.clients.pi);
    expect(nativeCompactions).toHaveLength(2);
    const originalBinding = fixture.application.store.getSession(compactSessionId).descriptor.binding;
    const authKey = manager.authKey;
    usagePhase = "service-stop";
    await fixture.close({ removeRoot: false });
    fixture = undefined;
    fixture = await RealPiSystemFixture.start({
      rootDirectory, webDirectory, port, internalPort, enableInternalServer: true,
      piSettings: { compaction: { enabled: true, reserveTokens: 0, keepRecentTokens: 1 } }
    });
    const reconnected = fixture.clients(authKey);
    const restartedTimeline = await reconnected.event.getSnapshot({ scope: create(SnapshotScopeSchema, {
      kind: { case: "session", value: create(SessionSnapshotScopeSchema, {
        sessionId: compactSessionId, recentTimelineItems: 500
      }) }
    }) });
    expect(restartedTimeline.snapshot?.timeline.some((item) => item.payload?.kind.case === "compactionChanged"
      && item.payload.kind.value.state === CompactionState.COMPLETED)).toBe(true);
    const bindingBeforePage = fixture.application.store.getSession(compactSessionId).descriptor.binding;
    expect(bindingBeforePage).toEqual(originalBinding);
    // Statistics reads the native tree. The command and resource catalogs can also attach the cold session.
    const activationRoute = /\/joko\.v1\.SessionService\/(GetSessionStatistics|ListRuntimeCommands|ListSessionResources)$/u;
    const readSessionId: Record<string, (body: Uint8Array) => string> = {
      GetSessionStatistics: body => fromBinary(GetSessionStatisticsRequestSchema, body).sessionId,
      ListRuntimeCommands: body => fromBinary(ListRuntimeCommandsRequestSchema, body).sessionId,
      ListSessionResources: body => fromBinary(ListSessionResourcesRequestSchema, body).sessionId
    };
    const activationReads = new Set<string>();
    let releaseActivation!: () => void;
    const activationGate = new Promise<void>(resolve => { releaseActivation = resolve; });
    await page.route(activationRoute, async route => {
      const request = route.request(), body = request.postDataBuffer();
      const method = new URL(request.url()).pathname.split("/").at(-1)!;
      if (body && readSessionId[method]?.(body) === compactSessionId) {
        activationReads.add(method);
        await activationGate;
      }
      await route.continue();
    });
    try {
      usagePhase = "reconnect-document";
      await page.goto(taskUrl(compactSessionId), { waitUntil: "domcontentloaded" });
      usagePhase = "reconnect-ready";
      await resumeUsageCapture();
      await page.getByText("Context compacted", { exact: true }).first().waitFor({ state: "visible", timeout: 30_000 });
      expect(await page.locator(".compact-action-feedback").count()).toBe(0);
      // Background Connect polls may fail while the service is deliberately stopped.
      usagePhase = "reconnect-drain";
      await pauseUsageCapture();
      await settleBrowserErrors();
      errors.splice(0);
      usagePhase = "restarted-continuation";
      await resumeUsageCapture();
      await waitFor(async () => activationReads.size, count => count > 0, "the mounted task's first Pi runtime read", 30_000);
      await requestContextCompaction(trigger);
      await confirmation.waitFor({ state: "visible" });
      expect(fixture.application.store.getSession(compactSessionId).descriptor.binding).toEqual(bindingBeforePage);
      attentionBeforeResume = fixture.application.store.getSessionAttention(compactSessionId).attentionCursor;
    } finally {
      releaseActivation();
      await page.unroute(activationRoute);
    }
    const bindingBeforeInput = await waitFor(async () => fixture!.application.store.getSession(compactSessionId).descriptor.binding,
      binding => binding.generation > bindingBeforePage.generation, "the first mounted read to activate the original Pi session", 30_000);
    expect(bindingBeforeInput).toEqual({ ...originalBinding, generation: originalBinding.generation + 1 });
    const continuationRunId = await send(compactSessionId, "The same native Pi context continues after service restart.");
    const completion = await waitFor(async () => fixture!.application.store.listEvents({ sessionId: compactSessionId })
      .findLast(event => event.runId === continuationRunId && event.payload.type === "done" && event.payload.outcome === "completed"),
    event => event !== undefined, "the resumed native completion", 30_000);
    if (completion === undefined) throw new Error("The resumed Pi Run has no durable completion.");
    const bindingAfterInput = fixture.application.store.getSession(compactSessionId).descriptor.binding;
    expect(bindingAfterInput).toEqual(bindingBeforeInput);
    await confirmation.waitFor({ state: "hidden" });
    expect(await readNativeCompactions(reconnected.pi)).toEqual(nativeCompactions);
    const acknowledged = await waitFor(() => reconnected.session.getSession({ sessionId: compactSessionId }), response => {
      const attention = response.session?.attention;
      return attention?.unread === false && (attention.readThroughCursor?.sequence ?? 0n) >= completion.globalCursor
        && attention.readThroughCursor?.sequence === attention.attentionCursor?.sequence
        && attention.readThroughCursor?.generation === attention.attentionCursor?.generation;
    }, "the mounted page to acknowledge the latest resumed projection", 30_000);
    usagePhase = "final-drain";
    await pauseUsageCapture();
    await settleBrowserErrors();
    if (process.env.RUNNER_TEMP !== undefined) {
      const directory = join(process.env.RUNNER_TEMP, "joko-web-evidence", "compaction");
      const attention = acknowledged.session!.attention!;
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "manual-attention-recovery.json"), JSON.stringify({
        sourceCommit: process.env.GITHUB_SHA ?? "working-tree",
        staleViewedAcknowledgements: permittedAttentionErrors.length / 2,
        staleViewedCursors: permittedAttentionCursors,
        observedUsageGenerations,
        activationReads: [...activationReads],
        bindingGenerations: { beforeRestart: originalBinding.generation, beforePage: bindingBeforePage.generation,
          beforeInput: bindingBeforeInput.generation, afterInput: bindingAfterInput.generation },
        preResumeCursor: attentionBeforeResume.toString(),
        nativeCompletionCursor: completion.globalCursor.toString(),
        readThroughCursor: attention.readThroughCursor?.sequence.toString(),
        readThroughGeneration: attention.readThroughCursor?.generation.toString(),
        attentionCursor: attention.attentionCursor?.sequence.toString(),
        attentionGeneration: attention.attentionCursor?.generation.toString(),
        unread: attention.unread
      }, null, 2));
    }
    expect(permittedAttentionErrors.length).toBeLessThanOrEqual(2);
    expect(permittedUsageErrors.length).toBeLessThanOrEqual(2);
    expect(errors.toSorted()).toEqual([...permittedAttentionErrors, ...permittedUsageErrors].toSorted());
  });

  mountedIt.each([
    {
      reason: "threshold" as const,
      settings: { compaction: { enabled: true, thresholdPercent: 50, keepRecentTokens: 1 } },
      usage: { promptTokens: 10_000, completionTokens: 3 },
      overflowRequests: [] as number[],
      expectedStatus: "Auto-compacting..."
    },
    {
      reason: "overflow" as const,
      settings: { compaction: { enabled: true, thresholdPercent: 95, keepRecentTokens: 1 } },
      usage: { promptTokens: 7, completionTokens: 3 },
      overflowRequests: [2],
      expectedStatus: "Context overflow detected, auto-compacting..."
    }
  ])("shows the installed Pi $reason trigger through production Web live status", async ({
    reason, settings, usage, overflowRequests, expectedStatus
  }) => {
    let releaseSummary: (() => void) | undefined;
    const summaryGate = new Promise<void>((resolve) => { releaseSummary = resolve; });
    releasePendingProvider = releaseSummary;
    fixture = await RealPiSystemFixture.start({
      webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!,
      piSettings: settings,
      providerUsage: usage,
      overflowRequestNumbers: overflowRequests,
      providerResponder: async ({ request, requestNumber }) => {
        if (JSON.stringify(request.body).includes("You are a context summarization assistant")) await summaryGate;
        return { kind: "text", text: `Mounted automatic Pi reply ${requestNumber}` };
      }
    });
    const manager = await fixture.pair(`Mounted Pi ${reason} manager`);
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
      createSessionMutation({
        backendId: "pi", targetId: "workspace-real-pi", displayName: `Mounted Pi ${reason}`,
        providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effortId: "off"
      })));
    failureState = async () => {
      const { session } = await manager.clients.session.getSession({ sessionId });
      return { state: session?.state, compacting: session?.contextState?.compacting,
        usedTokens: session?.context?.usedTokens.toString(),
        compactions: fixture!.application.store.listEvents({ sessionId })
          .flatMap((event) => event.payload.type === "compaction"
            ? [{ state: event.payload.state, reason: event.payload.reason }] : []).slice(-8) };
    };
    const challenge = await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Mounted Pi automatic Web" });
    if (challenge.challenge === undefined) throw new Error("Mounted Web pairing returned no challenge.");
    const pairingCode = fixture.pairingCode(challenge.challenge.challengeId);
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    const { errors } = await observeBrowserErrors(page);
    await page.goto(`${fixture.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`, { waitUntil: "domcontentloaded" });
    await page.locator(".connection-tabs > button").nth(2).click();
    await page.locator('details.device-authorization__manual > summary').click();
    await page.getByLabel("Joko node address").fill(fixture.baseUrl);
    await page.getByLabel("Pairing code").fill(pairingCode);
    await page.getByLabel("Device name").fill("Mounted Pi automatic Web");
    await page.locator("form.pair-form button[type=submit]").click();
    await page.locator("main.session-pane").waitFor({ state: "visible", timeout: 30_000 });
    errors.splice(0);

    const send = async (text: string) => {
      const generation = BigInt(fixture!.application.store.getSession(sessionId).descriptor.binding.generation);
      const queued = await submit(manager.clients.operation, manager.connectionId,
        sendInputMutation(sessionId, generation, text));
      return queueRunIdFrom(queued);
    };
    if (reason === "overflow") {
      const firstRunId = await send("Establish context before overflow.");
      await waitFor(() => manager.clients.run.getRun({ runId: firstRunId }),
        (response) => response.run?.state === RunState.SUCCEEDED, "pre-overflow Pi turn", 30_000);
    }
    const runId = await send(`Trigger installed Pi ${reason} compaction.`);
    await waitFor(() => Promise.resolve(fixture!.providerRequests.some((request) =>
      JSON.stringify(request.body).includes("You are a context summarization assistant"))),
    (seen) => seen, `${reason} summary request`, 30_000);
    const status = page.locator(".compaction-status-indicator");
    await status.waitFor({ state: "visible", timeout: 30_000 });
    expect(await status.getAttribute("role")).toBe("status");
    expect(await status.getAttribute("aria-live")).toBe("polite");
    expect(await status.innerText()).toContain(expectedStatus);
    releaseSummary?.();
    releasePendingProvider = undefined;
    await waitFor(() => manager.clients.run.getRun({ runId }),
      (response) => response.run?.state === RunState.SUCCEEDED, `${reason} Pi turn`, 30_000);
    await page.getByText("Context compacted", { exact: true }).first().waitFor({ state: "visible", timeout: 30_000 });
    await status.waitFor({ state: "hidden", timeout: 30_000 });
    expect(errors.filter((error) => error.startsWith("pageerror:"))).toEqual([]);
  }, 120_000);
});

interface StaleViewedAcknowledgement {
  readonly sessionId: string;
  readonly sequence: bigint;
  readonly generation: bigint;
  readonly intent: SessionAttentionAcknowledgementIntent;
  readonly responseError: string;
  readonly consoleError: string;
}

async function navigateMountedTask(page: Page, sessionId: string, name: string): Promise<void> {
  await page.evaluate((id) => { window.location.hash = `/tasks/${encodeURIComponent(id)}`; }, sessionId);
  // Sidebar titles and the previous task's ring can remain visible during the
  // route transition. Wait for the actual task pane before choosing its action.
  await page.locator(`.session-pane[data-input-session-id='${sessionId}'] .session-header .breadcrumbs`)
    .getByRole("button", { name, exact: true })
    .waitFor({ state: "visible" });
}

async function observeBrowserErrors(page: Page, onAttentionConflict?: (conflict: StaleViewedAcknowledgement) => void,
  onStaleUsage?: (stale: { sessionId: string; generation: bigint; responseError: string; consoleError: string }) => void,
  phase: () => string = () => "active"
): Promise<{ readonly errors: string[]; readonly settle: () => Promise<void>;
  readonly pauseUsageCapture: () => Promise<void>; readonly resumeUsageCapture: () => Promise<void>;
  readonly usageDiagnostics: () => { captures: number; activeCaptures: number; transportFailures: readonly UsageTransportFailure[] } }> {
  const errors: string[] = [];
  const pending = new Set<Promise<void>>();
  const capturePending = new Set<Promise<void>>();
  const usagePattern = "**/joko.v1.ProviderGroupService/GetTaskProviderGroupUsage";
  let capturing = false;
  let captures = 0, documentLoads = 0;
  const transportFailures: UsageTransportFailure[] = [];
  page.on("domcontentloaded", () => { documentLoads++; });
  const usageFailures = new WeakMap<Request, { readonly code: string; readonly message: string }>();
  const captureUsage = async (route: Route): Promise<void> => {
    if (!capturing) { await route.continue(); return; }
    const capturePhase = phase(), captureDocumentLoad = documentLoads;
    let stage: "fetch" | "fulfill" = "fetch", status: number | undefined;
    // Keep the exact read-only server refusal before navigation or request
    // cancellation retires Chromium's response body. Forward it unchanged.
    const capture = (async () => {
      captures++;
      try {
        const response = await route.fetch({ maxRetries: 0, maxRedirects: 0 });
        status = response.status();
        try {
          if (response.status() === 400) {
            const bytes = await response.body();
            if (bytes.length <= 64 * 1024) {
              const failure = JSON.parse(bytes.toString("utf8")) as { code?: string; message?: string };
              if (typeof failure.code === "string" && typeof failure.message === "string") {
                usageFailures.set(route.request(), { code: failure.code, message: failure.message });
              }
            }
          }
        } catch { /* An unavailable or invalid refusal must still fail classification. */ }
        stage = "fulfill";
        await route.fulfill({ response });
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        const pageClosed = page.isClosed(), requestAborted = route.request().failure()?.errorText === "net::ERR_ABORTED";
        if (transportFailures.length === 16) transportFailures.shift();
        transportFailures.push({ capturePhase, failurePhase: phase(), stage, status, pageClosed, requestAborted,
          // A later DOMContentLoaded is evidence of a load boundary. Its absence
          // does not prove the request still belongs to the current document.
          documentLoadRelation: documentLoads > captureDocumentLoad ? "later-load-observed" : "same-observed-load",
          interceptionUnavailable: /invalid interception\s*id/iu.test(message),
          routeAlreadyHandled: message.includes("Route is already handled"),
          targetClosed: message.includes("Target page, context or browser has been closed"),
          connectionRefused: message.includes("ECONNREFUSED"), connectionReset: message.includes("ECONNRESET") });
        if (!pageClosed && !requestAborted) {
          errors.push("requestfailed:GetTaskProviderGroupUsage:capture_transport_unavailable");
        }
        await route.abort("failed").catch(() => undefined);
      }
    })();
    capturePending.add(capture);
    try { await capture; } finally { capturePending.delete(capture); }
  };
  const pauseUsageCapture = async (): Promise<void> => {
    const wasCapturing = capturing;
    capturing = false;
    // Removing the interceptor forwards its in-flight routes in Playwright
    // 1.60. Complete each owned fulfill before releasing that interceptor.
    await Promise.all([...capturePending]);
    if (wasCapturing) await page.unroute(usagePattern, captureUsage);
  };
  const resumeUsageCapture = async (): Promise<void> => {
    if (onStaleUsage !== undefined && !capturing) {
      capturing = true;
      await page.route(usagePattern, captureUsage);
    }
  };
  await resumeUsageCapture();
  page.on("pageerror", (error) => errors.push(`pageerror:${error.message}`));
  const observeResponse = async (response: import("playwright-core").Response) => {
    if (response.status() < 400) return;
    const url = new URL(response.url());
    let operation = "";
    let acknowledgement: Omit<StaleViewedAcknowledgement, "responseError" | "consoleError"> | undefined;
    if (url.pathname === "/joko.v1.OperationService/SubmitOperation") {
      operation = ":operation=unavailable";
      const request = response.request();
      const bytes = request.postDataBuffer();
      if (request.headers()["content-type"]?.startsWith("application/proto") && bytes !== null && bytes.length <= 64 * 1024) {
        try {
          const mutation = fromBinary(SubmitOperationRequestSchema, bytes).mutation?.payload;
          operation = `:operation=${mutation?.case ?? "unavailable"}`;
          if (mutation?.case === "acknowledgeSessionAttention") {
            operation += `:cursorGeneration=${mutation.value.throughCursor?.generation.toString() ?? "unavailable"}:intent=${mutation.value.intent}`;
            if (mutation.value.throughCursor !== undefined) acknowledgement = {
              sessionId: mutation.value.sessionId, sequence: mutation.value.throughCursor.sequence,
              generation: mutation.value.throughCursor.generation, intent: mutation.value.intent
            };
          }
        } catch { /* Never include request bytes or free-form decode failures. */ }
      }
    }
    let responseError = `response:${response.status()}:${response.request().method()}:${url.origin}${url.pathname}${operation}`;
    // A resume can retire the observed generation between rendering and its read-only quota request.
    // Admit only the exact old-generation request; the caller checks it against durable server state.
    if (response.status() === 400 && url.pathname === "/joko.v1.ProviderGroupService/GetTaskProviderGroupUsage") {
      const request = response.request(), bytes = request.postDataBuffer();
      const contentType = request.headers()["content-type"];
      responseError += `:request=${contentType?.startsWith("application/proto") ? "proto" : contentType === undefined ? "missing_type" : "other_type"}:bytes=${bytes?.length ?? "unavailable"}`;
      if (contentType?.startsWith("application/proto") && bytes !== null && bytes.length <= 64 * 1024) {
        let decoded = false;
        try {
          const usage = fromBinary(GetTaskProviderGroupUsageRequestSchema, bytes);
          decoded = true;
          responseError += `:generation=${usage.generation}`;
          const failure = usageFailures.get(request)
            ?? await response.json() as { code?: string; message?: string };
          const retired = failure.code === "failed_precondition"
            && failure.message === "The original task generation is no longer current.";
          responseError += `:reason=${retired ? "retired_generation" : "unclassified"}`;
          if (retired) onStaleUsage?.({ sessionId: usage.sessionId, generation: usage.generation, responseError,
            consoleError: `console:Failed to load resource: the server responded with a status of 400 (Bad Request):${url.origin}${url.pathname}` });
        } catch { responseError += `:decode=${decoded ? "response_unavailable" : "invalid_request"}`; }
      }
    }
    errors.push(responseError);
    if (response.status() === 409 && acknowledgement !== undefined) onAttentionConflict?.({
      ...acknowledgement, responseError,
      consoleError: `console:Failed to load resource: the server responded with a status of 409 (Conflict):${url.origin}${url.pathname}`
    });
  };
  page.on("response", response => {
    if (response.status() < 400) return;
    const observation = observeResponse(response);
    pending.add(observation);
    void observation.finally(() => pending.delete(observation));
  });
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    let location = "";
    try {
      const url = new URL(message.location().url);
      location = `${url.origin}${url.pathname}`.slice(0, 512);
    } catch { /* Some browser errors have no source location. */ }
    errors.push(`console:${message.text()}:${location}`);
  });
  return { errors, pauseUsageCapture, resumeUsageCapture,
    settle: async () => { await Promise.all([...pending]); },
    usageDiagnostics: () => ({ captures, activeCaptures: capturePending.size,
      transportFailures: transportFailures.map(failure => ({ ...failure })) }) };
}

type UsageTransportFailure = { readonly capturePhase: string; readonly failurePhase: string;
  readonly stage: "fetch" | "fulfill"; readonly status?: number; readonly pageClosed: boolean;
  readonly requestAborted: boolean; readonly documentLoadRelation: "later-load-observed" | "same-observed-load";
  readonly interceptionUnavailable: boolean; readonly routeAlreadyHandled: boolean; readonly targetClosed: boolean;
  readonly connectionRefused: boolean; readonly connectionReset: boolean };
