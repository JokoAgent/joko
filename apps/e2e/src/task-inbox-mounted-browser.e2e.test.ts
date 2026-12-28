import { mkdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { timestampMs } from "@bufbuild/protobuf/wkt";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { expect, it, vi } from "vitest";
import { capabilityNames, OperationState, ScheduleRunOutcome, ScheduleSessionMode } from "@joko/contracts";
import { JokoError } from "@joko/core";
import { CODEX_LIKE_PROFILE, MINIMAL_PROFILE, PI_LIKE_PROFILE, serveProjectGit } from "@joko/testkit";
import { InstrumentedFakeAdapter, OrchestratorE2eFixture, pairMountedNode, reconnectSavedMountedNode, routeFixtureDiscovery, waitFor } from "./fixture.js";
import { createManualScheduleMutation, createSessionMutation, scheduleIdFrom, sessionIdFrom, submit, triggerScheduleMutation } from "./operations.js";

const browserPath = process.env.JOKO_BROWSER_EXECUTABLE, webDirectory = process.env.JOKO_MOUNTED_WEB_DIR;
const mountedIt = browserPath && webDirectory ? it : it.skip;

mountedIt.each([false, true])("cold-recovers the original Automation view in mounted Chromium (admitted=%s)", { timeout: 90_000 }, async admitted => {
  const fixture = await OrchestratorE2eFixture.start({ webDirectory, profiles: [PI_LIKE_PROFILE] });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const { clients, connectionId } = await fixture.pair("Automation state inspector");
    const backendId = PI_LIKE_PROFILE.id, targetId = fixture.targetId(), store = fixture.application.store;
    const sessionId = sessionIdFrom(await submit(clients.operation, connectionId,
      createSessionMutation({ backendId, targetId, displayName: "Task linked from Automation" })));
    const scheduleId = scheduleIdFrom(await submit(clients.operation, connectionId, createManualScheduleMutation({
      backendId, targetId, sessionId, sessionMode: ScheduleSessionMode.BOUND, text: "Check the original task."
    })));
    const firedAt = Date.now() - 3_000;
    const original = store.recordScheduleOccurrence({ scheduleId, sessionId,
      runId: "original-viewed-occurrence", status: "failed", firedAt, finishedAt: firedAt + 500 });
    const historyUrl = `${fixture.baseUrl}/#/schedules?focus=${encodeURIComponent(scheduleId)}`;
    const originalCard = (page: Page) => page.locator(".schedule-history-card").filter({ has: page.getByText(original.runId, { exact: true }) });

    browser = await chromium.launch({ executablePath: browserPath, headless: true });
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    const first = await context.newPage();
    await first.goto(historyUrl);
    await pairMountedNode(first, fixture, "Automation view browser");
    let firstResponse: number | undefined, submissions = 0;
    await first.route("**/joko.v1.OperationService/GetOperation", async route => {
      if (submissions > 0) await route.abort("internetdisconnected");
      else await route.continue();
    });
    await first.route("**/joko.v1.OperationService/SubmitOperation", async route => {
      if (++submissions === 1 && admitted) firstResponse = (await route.fetch()).status();
      await route.abort("internetdisconnected");
    });
    await originalCard(first).getByRole("button", { name: "Open task", exact: true }).click();
    await first.locator(`.timeline[data-timeline-session-id="${sessionId}"]`).waitFor();
    await vi.waitFor(() => expect(admitted ? firstResponse : submissions).toBe(admitted ? 200 : 1));
    const pending = await first.evaluate(() => Object.keys(localStorage)
      .filter(key => key.startsWith("joko.schedule-run-view.v1:"))
      .flatMap(key => JSON.parse(localStorage.getItem(key)!) as { operationId: string; scheduleId: string; triggerId: string }[]));
    expect(pending).toMatchObject([{ scheduleId, triggerId: original.id.toString() }]);
    const operationId = pending[0]!.operationId;
    expect(store.getScheduleRun(original.id).readAt !== undefined).toBe(admitted);
    await first.close();

    const newer = store.recordScheduleOccurrence({ scheduleId, sessionId,
      runId: "newer-unread-occurrence", status: "failed", firedAt: firedAt + 1_000, finishedAt: firedAt + 1_500 });
    const cold = await context.newPage();
    let coldSubmissions = 0;
    cold.on("request", request => { if (request.url().endsWith("/joko.v1.OperationService/SubmitOperation")) coldSubmissions += 1; });
    await cold.goto(historyUrl);
    await reconnectSavedMountedNode(cold, fixture.baseUrl);
    await originalCard(cold).waitFor();
    await cold.waitForFunction(id => Object.keys(localStorage).filter(key => key.startsWith("joko.schedule-run-view.v1:"))
      .every(key => !localStorage.getItem(key)?.includes(id)), operationId);
    expect(coldSubmissions).toBe(admitted ? 0 : 1);
    expect(store.getOperation(operationId)).toMatchObject({ kind: "markScheduleRunRead", status: "completed", response: { accepted: true } });
    const history = (await clients.scheduler.listScheduleRunHistory({ scheduleId })).history;
    expect(history.find(run => run.triggerId === original.id.toString())?.readAt).toBeDefined();
    expect(history.find(run => run.triggerId === original.id.toString())?.failureDismissedAt).toBeUndefined();
    expect(history.find(run => run.triggerId === newer.id.toString())?.readAt).toBeUndefined();
  } finally {
    await browser?.close();
    await fixture.close({ removeRoot: true });
  }
});

mountedIt("keeps a read failure visible until a second window dismisses it, retains history and shows the next schedule failure", { timeout: 90_000 }, async () => {
  let dispatches = 0;
  const failure = (n: number) => `Scheduled check failure ${n}`;
  const fixture = await OrchestratorE2eFixture.start({
    webDirectory, profiles: [PI_LIKE_PROFILE],
    // Distinct dispatch errors distinguish a new occurrence from the original banner resurfacing.
    createAdapter: profile => new class extends InstrumentedFakeAdapter {
      override async send(): Promise<void> {
        throw new JokoError({
          code: "SCHEDULE_CHECK_FAILED", phase: "dispatch", message: failure(++dispatches),
          retryable: false, stateMayHaveChanged: false, recovery: "Inspect this run."
        });
      }
    }(profile)
  });
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  try {
    const { clients, connectionId } = await fixture.pair("Schedule inspector");
    const backendId = PI_LIKE_PROFILE.id, targetId = fixture.targetId();
    const sessionId = sessionIdFrom(await submit(clients.operation, connectionId,
      createSessionMutation({ backendId, targetId, displayName: "Scheduled notices" })));
    const scheduleId = scheduleIdFrom(await submit(clients.operation, connectionId, createManualScheduleMutation({
      backendId, targetId, sessionId, sessionMode: ScheduleSessionMode.BOUND, text: "Check this task."
    })));
    const history = async () => (await clients.scheduler.listScheduleRunHistory({ scheduleId })).history;
    expect((await submit(clients.operation, connectionId, triggerScheduleMutation(scheduleId))).state).toBe(OperationState.SUCCEEDED);
    const original = (await waitFor(history, rows => rows.length === 1 && rows[0]?.outcome === ScheduleRunOutcome.FAILED,
      "the first failed occurrence", 20_000))[0]!;
    expect(original).toMatchObject({ sessionId, error: { message: failure(1) } });
    expect(original.readAt).toBeUndefined();

    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    const taskUrl = `${fixture.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`;
    const notice = (page: Page) => page.locator(".session-bottom-overlay .error-tail-banner").filter({ hasText: "E2E unattended schedule" });
    const card = (page: Page, runId: string) => page.locator(".schedule-history-card").filter({ has: page.getByText(runId, { exact: true }) });
    const openHistory = (page: Page) => page.evaluate(id => { location.hash = "#/schedules?focus=" + encodeURIComponent(id); }, scheduleId);
    const first = await context.newPage();
    await first.goto(taskUrl);
    await pairMountedNode(first, fixture, "Schedule browser");
    await first.bringToFront();
    await notice(first).getByText(failure(1), { exact: true }).waitFor();
    const viewed = await waitFor(history, rows => rows.some(row => row.triggerId === original.triggerId && row.readAt !== undefined),
      "the foreground task to mark the original run read", 20_000);
    expect(viewed[0]?.failureDismissedAt).toBeUndefined();
    const firstDocument = await first.evaluateHandle(() => document);

    const second = await context.newPage();
    await second.goto(taskUrl);
    await reconnectSavedMountedNode(second, fixture.baseUrl);
    await notice(second).getByText(failure(1), { exact: true }).waitFor();
    expect(await notice(first).getByText(failure(1), { exact: true }).isVisible()).toBe(true);
    const shellGeometry = await second.evaluate(() => {
      const nav = document.querySelector(".app > .sidebar")?.getBoundingClientRect();
      const main = document.querySelector(".app > .app__main")?.getBoundingClientRect();
      const dock = document.querySelector(".app .inspector-dock-group, .app .inspector-dock-placeholder")?.getBoundingClientRect();
      return {
        navRight: nav ? Math.round(nav.right) : null,
        mainLeft: main ? Math.round(main.left) : null,
        mainRight: main ? Math.round(main.right) : null,
        dockLeft: dock ? Math.round(dock.left) : null
      };
    });
    expect(shellGeometry.navRight).toBe(shellGeometry.mainLeft);
    if (shellGeometry.dockLeft !== null) expect(shellGeometry.mainRight).toBe(shellGeometry.dockLeft);
    // Observe the real write without making receipt of a particular browser event a condition of success.
    const finished = original.finishedAt ?? original.triggeredAt;
    const prefix = "joko:schedule-failure-dismissal:v1:";
    const suffix = ":" + JSON.stringify([finished ? timestampMs(finished) : 0, scheduleId, original.runId, original.triggerId]);
    const dismissalKey = prefix + JSON.stringify([fixture.application.serverId, sessionId]) + suffix;
    // A successful Playwright click does not prove that the original button received it.
    // Observe the second document without changing focus, hit testing or the click itself.
    const observeClick = second.evaluateHandle(expected => {
      const doc = document, controller = new AbortController();
      const options = { capture: true, passive: true, signal: controller.signal };
      const button = () => Array.from(doc.querySelectorAll<HTMLButtonElement>(
        '.session-bottom-overlay .error-tail-banner[role="status"] button[aria-label="Dismiss"]'
      )).find(node => node.closest(".error-tail-banner")?.querySelector("p")?.textContent === expected);
      const originalButton = button();
      const hit = (event: Event) => {
        const live = button();
        return live && event.composedPath().includes(live) ? live : undefined;
      };
      let down: HTMLButtonElement | undefined, up: HTMLButtonElement | undefined, clicked: HTMLButtonElement | undefined;
      let captured: Event | undefined, bubbled = false;
      const sample = (event: PointerEvent) => {
        const live = button();
        const rect = live?.getBoundingClientRect();
        const { clientX: x, clientY: y } = event;
        const target = event.composedPath()[0];
        const top = doc.elementFromPoint(x, y);
        // Distinguish a moving shell from reflow inside the same visible notice.
        // Only collect geometry and state, never task, file or terminal content.
        const banner = live?.closest(".error-tail-banner");
        const app = banner?.closest(".app");
        const span = (node: Element | null | undefined) => {
          if (!node) return null;
          const { x, width, height } = node.getBoundingClientRect();
          return { x, width, visible: width > 0 && height > 0 && getComputedStyle(node).visibility === "visible" };
        };
        return {
          x, y,
          button: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
          layout: {
            navigation: span(app?.querySelector(".sidebar")), main: span(banner?.closest(".app__main")),
            inspector: span(app?.querySelector(".inspector")), dock: span(app?.querySelector(".inspector-dock-group")),
            terminal: span(app?.querySelector(".xterm")), shellAnimations: app?.getAnimations().length,
            pane: span(banner?.closest(".session-pane")), overlay: span(banner?.closest(".session-bottom-overlay")),
            banner: span(banner), title: span(banner?.querySelector("strong")), error: span(banner?.querySelector("p")),
            fonts: doc.fonts.status, fontSize: banner ? getComputedStyle(banner).fontSize : null,
            children: Array.from(banner?.children ?? [], child => ({
              tag: child.localName, span: span(child), hit: target instanceof Node && child.contains(target)
            }))
          },
          inside: !!rect && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom,
          target: target instanceof Element ? target.localName : null,
          top: top?.localName ?? null,
          topInDismiss: !!live && !!top && live.contains(top),
          inBanner: target instanceof Element && target.closest(".error-tail-banner") !== null
        };
      };
      let downSample: ReturnType<typeof sample> | undefined, upSample: ReturnType<typeof sample> | undefined;
      doc.addEventListener("pointerdown", event => {
        if (event.isTrusted) { down = hit(event); downSample = sample(event); }
      }, options);
      doc.addEventListener("pointerup", event => {
        if (event.isTrusted) { up = hit(event); upSample = sample(event); }
      }, options);
      doc.addEventListener("click", event => {
        if (!event.isTrusted) return;
        captured = event;
        clicked = hit(event);
        bubbled = false;
      }, options);
      doc.addEventListener("click", event => { if (event === captured) bubbled = true; }, { ...options, capture: false });
      return {
        read: () => ({
          sameDocument: doc === document, originalFound: !!originalButton, pointerDown: !!down, pointerUp: !!up, clickCaptured: !!captured,
          clickOnDismiss: !!clicked, clickBubbled: bubbled, clickPrevented: captured?.defaultPrevented === true,
          sameButton: !!clicked && down === clicked && up === clicked, clickedOriginal: !!clicked && clicked === originalButton,
          originalStillMounted: !!originalButton && originalButton === button(), clickedStillMounted: !!clicked && clicked === button(),
          downSample, upSample
        }),
        stop: () => controller.abort()
      };
    }, failure(1)).catch(() => undefined);
    const probe = await firstDocument.evaluateHandle((doc, key) => {
      const owner = doc.defaultView!;
      const receipt = { trustedWrite: false, sameStorageArea: false, readableAtEvent: false, documentVisible: false };
      const observe = (event: StorageEvent) => {
        if (!event.isTrusted || event.key !== key || event.newValue !== "1") return;
        receipt.trustedWrite = true;
        receipt.documentVisible = doc.visibilityState === "visible";
        try {
          receipt.sameStorageArea = event.storageArea === owner.localStorage;
          receipt.readableAtEvent = owner.localStorage.getItem(key) === "1";
        } catch { /* Storage may be unavailable to this document. */ }
      };
      owner.addEventListener("storage", observe);
      return { receipt, stop: () => owner.removeEventListener("storage", observe) };
    }, dismissalKey);
    const clickProbe = await observeClick;
    try {
      await notice(second).getByRole("button", { name: "Dismiss", exact: true }).click();
      await Promise.all([notice(first).waitFor({ state: "detached" }), notice(second).waitFor({ state: "detached" })]);
      expect(await firstDocument.evaluate(doc => doc === document)).toBe(true);
    } catch (cause) {
      const detached = (page: Page) => notice(page).count().then(count => count === 0).catch(() => null);
      const hasMarker = (page: Page) => page.evaluate(key => localStorage.getItem(key) === "1", dismissalKey).catch(() => null);
      const otherOwner = (page: Page) => page.evaluate(({ prefix, suffix, dismissalKey, sessionId }) => {
        for (let index = 0; index < localStorage.length; index++) {
          const key = localStorage.key(index);
          if (!key || key === dismissalKey || !key.startsWith(prefix) || !key.endsWith(suffix) || localStorage.getItem(key) !== "1") continue;
          try {
            const scope: unknown = JSON.parse(key.slice(prefix.length, -suffix.length));
            if (Array.isArray(scope) && scope.length === 2 && typeof scope[0] === "string" && scope[1] === sessionId
              && prefix + JSON.stringify(scope) + suffix === key) return true;
          } catch { /* Ignore unrelated malformed keys. */ }
        }
        return false;
      }, { prefix, suffix, dismissalKey, sessionId }).catch(() => null);
      const [firstDetached, secondDetached, firstMarker, secondMarker, firstEvent, secondClick, firstOtherOwner, secondOtherOwner] = await Promise.all([
        detached(first), detached(second), hasMarker(first), hasMarker(second), probe.evaluate(value => value.receipt).catch(() => null),
        clickProbe?.evaluate(value => value.read()).catch(() => null) ?? null, otherOwner(first), otherOwner(second)
      ]);
      throw new Error(`Schedule dismissal did not converge: ${JSON.stringify({
        firstDetached, secondDetached, firstMarker, secondMarker, firstEvent, secondClick, firstOtherOwner, secondOtherOwner
      })}`, { cause });
    } finally {
      await clickProbe?.evaluate(value => value.stop()).catch(() => undefined);
      await clickProbe?.dispose().catch(() => undefined);
      await probe.evaluate(value => value.stop()).catch(() => undefined);
      await probe.dispose();
      await firstDocument.dispose();
    }
    expect(await first.locator(`.timeline[data-timeline-session-id="${sessionId}"]`).count()).toBe(1);

    await openHistory(second);
    await card(second, original.runId).getByText(failure(1), { exact: true }).waitFor();
    expect(await history()).toMatchObject([{
      triggerId: original.triggerId, runId: original.runId, sessionId, outcome: ScheduleRunOutcome.FAILED,
      readAt: viewed[0]!.readAt, failureDismissedAt: expect.anything()
    }]);
    await second.locator(".schedule-detail__actions").getByRole("button", { name: "Run now", exact: true }).click();
    const repeated = await waitFor(history, rows => rows.length === 2 &&
      rows.some(row => row.triggerId !== original.triggerId && row.outcome === ScheduleRunOutcome.FAILED), "the next failed occurrence", 20_000);
    const next = repeated.find(row => row.triggerId !== original.triggerId)!;
    expect(next.runId).not.toBe(original.runId);
    expect(next).toMatchObject({ sessionId, error: { message: failure(2) } });

    await first.bringToFront();
    await openHistory(first);
    await card(first, original.runId).getByText(failure(1), { exact: true }).waitFor();
    await card(first, next.runId).getByText(failure(2), { exact: true }).waitFor();
    await card(first, next.runId).getByRole("button", { name: "Open task", exact: true }).click();
    const opened = await waitFor(history, rows => rows.some(row => row.triggerId === next.triggerId && row.readAt !== undefined),
      "opening the task to acknowledge viewing without dismissing the failure", 20_000);
    expect(opened.find(row => row.triggerId === next.triggerId)?.failureDismissedAt).toBeUndefined();
    await notice(first).getByText(failure(2), { exact: true }).waitFor();
    expect(await notice(first).getByText(failure(1), { exact: true }).count()).toBe(0);
    // A separate browser context pairs independently and cannot receive storage events from the first two pages.
    const remote = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    const other = await remote.newPage();
    await other.goto(taskUrl);
    await pairMountedNode(other, fixture, "Independent schedule browser");
    await notice(other).getByText(failure(2), { exact: true }).waitFor();
    const otherDocument = await other.evaluateHandle(() => document);
    expect(await other.evaluate(key => localStorage.getItem(key), dismissalKey)).toBeNull();
    await first.bringToFront();
    await notice(first).getByRole("button", { name: "Dismiss", exact: true }).click();
    await Promise.all([notice(first).waitFor({ state: "detached" }), notice(other).waitFor({ state: "detached" })]);
    expect(await otherDocument.evaluate(doc => doc === document)).toBe(true);
    expect(await other.evaluate(prefix => Object.keys(localStorage).some(key => key.startsWith(prefix)), prefix)).toBe(false);
    expect((await history()).find(row => row.triggerId === next.triggerId)?.failureDismissedAt).toBeDefined();
    await otherDocument.dispose();
    await remote.close();
    expect(dispatches).toBe(2);
  } finally { await browser.close(); await fixture.close(); }
});

mountedIt("cold-confirms the original deletion after the browser closes with its draft file still staged", { timeout: 90_000 }, async () => {
  const fixture = await OrchestratorE2eFixture.start({ webDirectory, profiles: [PI_LIKE_PROFILE] });
  const openBrowser = () => chromium.launchPersistentContext(join(fixture.rootDirectory, "deleting-browser"), {
    executablePath: browserPath, headless: true, locale: "en-US", viewport: { width: 1440, height: 900 }
  });
  let context: BrowserContext | undefined;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  try {
    const owner = await fixture.pair("Task creator");
    const id = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
      createSessionMutation({ backendId: PI_LIKE_PROFILE.id, targetId: fixture.targetId(), providerId: "vision", modelId: "multimodal", displayName: "Draft to discard" })));
    context = await openBrowser();
    const page = await context.newPage();
    await page.goto(`${fixture.baseUrl}/#/tasks/${encodeURIComponent(id)}`); await pairMountedNode(page, fixture, "Removing browser");
    await page.locator(".composer-rich-editor__content[contenteditable=true]").fill("Unsent draft from the removal window");
    await page.locator(".composer-add-menu__trigger").click();
    const picker = page.waitForEvent("filechooser");
    await page.getByRole("menuitem", { name: /Attach image or file/u }).click();
    await (await picker).setFiles({ name: "staged.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZfekAAAAASUVORK5CYII=", "base64") });
    await expect.poll(() => deletionDraft(page, id)).toMatchObject({ file: "staged.png", text: "Unsent draft from the removal window", retired: false });

    const host = fixture.application.sessionHost;
    const mutations = vi.spyOn(host, "mutate");
    const close = host.closeIfActive.bind(host);
    const boundary = vi.spyOn(host, "closeIfActive").mockImplementationOnce(async taskId => {
      expect(taskId).toBe(id); await hold; await close(taskId);
    });
    const row = page.locator(`.sidebar [data-session-id="${id}"]`).first();
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Delete task", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
    await expect.poll(() => boundary.mock.calls.length).toBe(1);
    const original = await deletionDraft(page, id);
    expect(original).toMatchObject({ file: "staged.png", retired: false, operationId: expect.any(String) });
    await context.close(); release();
    await expect.poll(() => fixture.application.store.getSession(id).descriptor.deletedAt).toBeDefined();
    const reads = vi.spyOn(fixture.application.store, "getOperation");
    context = await openBrowser();
    const reopened = await context.newPage();
    await reopened.goto(fixture.baseUrl);
    const saved = reopened.getByRole("button", { name: "Saved nodes", exact: true });
    const savedProfile = reopened.locator(".connection-card .profile-card").filter({ hasText: fixture.baseUrl }).getByRole("button", { name: "Connect", exact: true });
    await saved.or(savedProfile).or(reopened.locator(".sidebar")).first().waitFor();
    if (await saved.isVisible()) await saved.click();
    if (await savedProfile.isVisible()) await savedProfile.click();
    await expect.poll(() => deletionDraft(reopened, id), { timeout: 25_000 }).toEqual({ retired: true });
    expect(fixture.application.store.listOperations({ limit: 50 }).filter(item => item.kind === "deleteSession").map(item => item.id)).toEqual([original.operationId]);
    expect(reads.mock.calls.some(([operationId]) => operationId === original.operationId)).toBe(true);
    expect(mutations.mock.calls.filter(([input]) => input.kind === "deleteSession").map(([input]) => input.operationId)).toEqual([original.operationId]);
  } finally { release(); await context?.close(); await fixture.close(); }
});

function deletionDraft(page: Page, id: string): Promise<{ retired: boolean; operationId?: string; text?: string; file?: string }> {
  return page.evaluate(task => new Promise<{ retired: boolean; operationId?: string; text?: string; file?: string }>((resolve, reject) => {
    const opening = indexedDB.open("joko-ui");
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const database = opening.result, tx = database.transaction("drafts"), cursor = tx.objectStore("drafts").openCursor();
      const result: { retired: boolean; operationId?: string; text?: string; file?: string } = { retired: false };
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row) return;
        const key = String(row.key);
        if (key.startsWith("task-deletion-v1\u0000") && row.value.id === task) result.operationId = row.value.operationId;
        if (key.startsWith("deleted-task-draft-v1:") && JSON.parse(key.slice("deleted-task-draft-v1:".length))[2] === task) result.retired = row.value === true;
        if (row.value?.draft && key.startsWith("[") && JSON.parse(key)[2] === task) {
          result.text = row.value.draft.text; result.file = row.value.draft.attachments[0]?.name;
        }
        row.continue();
      };
      tx.oncomplete = () => { database.close(); resolve(result); };
      tx.onerror = () => { database.close(); reject(tx.error); };
    };
  }), id);
}

mountedIt("opens the cold offline inbox from IndexedDB and applies the saved action to the original task after reconnect", { timeout: 90_000 }, async () => {
  const fixture = await OrchestratorE2eFixture.start({ webDirectory, profiles: [PI_LIKE_PROFILE] });
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  try {
    const client = await fixture.pair("Inbox owner");
    const title = "Cold-start inbox task";
    const id = sessionIdFrom(await submit(client.clients.operation, client.connectionId,
      createSessionMutation({ backendId: PI_LIKE_PROFILE.id, targetId: fixture.targetId(), displayName: title })));
    const challenge = fixture.application.connections.issuePairing("Inbox browser");
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 900 } });
    await page.goto(fixture.baseUrl);
    await page.locator(".connection-tabs > button").nth(2).click();
    await page.locator("details.device-authorization__manual > summary").click();
    await page.getByLabel("Joko node address", { exact: true }).fill(fixture.baseUrl);
    const key = page.locator(".pair-form textarea");
    if (await key.count()) await key.fill(fixture.application.linkspanIdentity!.publicKey);
    await page.getByLabel("Pairing code", { exact: true }).fill(challenge.code);
    await page.getByLabel("Device name", { exact: true }).fill("Inbox browser");
    await page.locator("form.pair-form button[type=submit]").click();
    await page.locator(".app").waitFor();
    await page.evaluate(() => { location.hash = "#/task-inbox"; });
    const row = page.locator(".task-inbox-page li").filter({ hasText: title });
    await row.waitFor();
    await expect.poll(() => page.evaluate(sessionId => new Promise<boolean>((resolve, reject) => {
      const open = indexedDB.open("joko-ui");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const request = db.transaction("machine-caches").objectStore("machine-caches").getAll();
        request.onerror = () => { db.close(); reject(request.error); };
        request.onsuccess = () => {
          db.close();
          resolve(request.result.some(cache => cache.deviceId && cache.sessions.some((task: { id: string; inbox?: { allowed: boolean } }) =>
            task.id === sessionId && task.inbox?.allowed)));
        };
      };
    }), id)).toBe(true);
    let offline = true, refusedConnections = 0;
    await page.routeWebSocket(url => url.pathname === "/_linkspan", socket => {
      if (offline) {
        refusedConnections++;
        return socket.close({ code: 4000, reason: "Owner offline" });
      }
      socket.connectToServer();
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    const connect = page.locator(".connection-card .profile-card").filter({ hasText: fixture.baseUrl }).getByRole("button", { name: "Connect", exact: true });
    const back = page.locator(".task-inbox-page").getByRole("button", { name: "Back", exact: true });
    const openInbox = page.locator(".full-state__actions").getByRole("button", { name: "Task Inbox", exact: true });
    await connect.or(back).or(openInbox).first().waitFor();
    if (await connect.isVisible()) await connect.click();
    await back.or(openInbox).first().waitFor({ timeout: 15_000 }).catch(async error => {
      throw new Error(`The offline inbox did not open. Browser view: ${await page.locator("body").innerText()}`, { cause: error });
    });
    expect(refusedConnections).toBeGreaterThan(0);
    if (await openInbox.isVisible()) await openInbox.click();
    await row.getByRole("button", { name: "Done", exact: true }).click();
    await row.getByRole("button", { name: "Cancel", exact: true }).waitFor();
    expect(fixture.application.store.getSession(id).descriptor.archived).toBe(false);
    offline = false;
    await back.click();
    await page.getByRole("button", { name: "Reconnect", exact: true }).click();
    await expect.poll(() => fixture.application.store.getSession(id).descriptor.archived, { timeout: 30_000 }).toBe(true);
  } finally { await browser.close(); await fixture.close(); }
});

mountedIt("restores two selected Agents on the original connection without admitting the third", { timeout: 90_000 }, async () => {
  const profiles = [PI_LIKE_PROFILE, CODEX_LIKE_PROFILE, MINIMAL_PROFILE];
  const fixture = await OrchestratorE2eFixture.start({ webDirectory, profiles });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const owner = await fixture.pair("List inspector");
    const tasks = new Map<string, string>();
    for (const profile of profiles) {
      tasks.set(profile.id, sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
        createSessionMutation({ backendId: profile.id, targetId: fixture.targetId(profile.id), displayName: "Agent " + profile.id }))));
    }
    browser = await chromium.launch({ executablePath: browserPath, headless: true });
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    await routeFixtureDiscovery(context, fixture.baseUrl);
    const page = await context.newPage();
    await page.goto(fixture.baseUrl);
    await pairMountedNode(page, fixture, "List browser");
    const visible = async (selected: typeof profiles) => {
      for (const profile of profiles) {
        const row = page.locator('.sidebar-main-view [data-session-id="' + tasks.get(profile.id) + '"]');
        await row.waitFor({ state: selected.includes(profile) ? "visible" : "detached" });
      }
    };
    const open = async () => {
      await page.locator(".sidebar-list-settings > button[aria-haspopup=menu]").click();
      await page.locator(".sidebar-list-settings__menu").getByRole("menuitem", { name: /^Filters\b/ }).click();
      await page.getByRole("menu", { name: "Filters", exact: true }).getByRole("menuitem", { name: /^Agent\b/ }).click();
    };
    const agent = (name: string) => page.getByRole("menu", { name: "Agent", exact: true })
      .getByRole("menuitemcheckbox", { name, exact: true });
    await visible(profiles);
    await open();
    await agent(PI_LIKE_PROFILE.displayName).click();
    await visible([PI_LIKE_PROFILE]);
    await agent(CODEX_LIKE_PROFILE.displayName).click();
    await visible([PI_LIKE_PROFILE, CODEX_LIKE_PROFILE]);
    await page.reload();
    await reconnectSavedMountedNode(page, fixture.baseUrl);
    await visible([PI_LIKE_PROFILE, CODEX_LIKE_PROFILE]);
    await open();
    for (const profile of profiles) {
      expect(await agent(profile.displayName).getAttribute("aria-checked")).toBe(String(profile !== MINIMAL_PROFILE));
    }
    await agent(PI_LIKE_PROFILE.displayName).click();
    await visible([CODEX_LIKE_PROFILE]);
    await agent(CODEX_LIKE_PROFILE.displayName).click();
    await visible(profiles);
  } finally {
    await browser?.close();
    await fixture.close();
  }
});

mountedIt("reviews current project grants and saves their order with the profile after a concurrent directory change", { timeout: 90_000 }, async () => {
  const profile = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities,
    { key: capabilityNames.workspaceExtraDirs, supported: true as const, options: ["read_only", "read_write"] }] };
  const fixture = await OrchestratorE2eFixture.start({ webDirectory, profiles: [profile] });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const { store, sessionHost } = fixture.application;
    const targetId = fixture.targetId(), project = store.getTarget(targetId);
    await sessionHost.registerTarget({ ...project.descriptor, managed: false }, project.metadata);
    const root = await realpath(fixture.rootDirectory);
    const archive = join(root, "Archive"), companion = join(root, "Other window"), fresh = join(root, "Approved documents");
    for (const dir of [archive, companion, fresh]) await mkdir(dir);
    const grants = sessionHost.extraDirectories;
    await grants.add({ workspaceId: "workspace-main", serverPath: archive, access: "read_only" });
    browser = await chromium.launch({ executablePath: browserPath, headless: true });
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
    await routeFixtureDiscovery(context, fixture.baseUrl);
    const page = await context.newPage();
    await page.goto(fixture.baseUrl);
    await pairMountedNode(page, fixture, "Project editor");
    await page.goto(new URL("/#/projects", fixture.baseUrl).href);
    await page.locator(".project-card").getByRole("button", { name: "Edit", exact: true }).click();
    const modal = page.getByRole("dialog");
    const button = (name: string) => modal.getByRole("button", { name, exact: true });
    const save = button("Save");
    const approve = modal.getByRole("checkbox", { name: "Save this directory order and the listed access levels." });
    await modal.getByText(archive, { exact: true }).waitFor();
    await modal.getByLabel("Project name", { exact: true }).fill("Edited project");
    await modal.getByRole("checkbox", { name: /Mute completion notifications/u }).click();
    await button("Add extra directory").click();
    await modal.getByLabel("Service-node path 2").fill(fresh);
    expect(await save.isDisabled()).toBe(true);
    await approve.click();
    await grants.add({ workspaceId: "workspace-main", serverPath: companion, access: "read_only" });
    await save.click();
    await modal.getByText(/Directory access changed/u).waitFor();
    await modal.getByText(companion, { exact: true }).waitFor();
    expect(store.getTarget(targetId).descriptor.displayName).toBe(project.descriptor.displayName);
    expect(store.projectNotificationsMuted(targetId)).toBe(false);
    expect(grants.projectSnapshot(targetId).records.map(row => row.path)).toEqual([archive, companion]);
    await button("Add extra directory").click();
    await modal.getByLabel("Service-node path 3").fill(fresh);
    await modal.locator(".project-creation__directory").last().getByRole("button", { name: "Move up" }).click();
    expect(await save.isDisabled()).toBe(true);
    await approve.click();
    await save.click();
    await modal.waitFor({ state: "hidden" });
    expect(store.getTarget(targetId).descriptor.displayName).toBe("Edited project");
    expect(store.projectNotificationsMuted(targetId)).toBe(true);
    expect(grants.projectSnapshot(targetId).records.map(({ path, access }) => [path, access]))
      .toEqual([[archive, "read_only"], [fresh, "read_write"], [companion, "read_only"]]);
    const saved = store.listOperations({ kind: "updateTarget" }).filter(row => row.status === "completed");
    expect(saved).toHaveLength(1);
    expect(JSON.stringify(saved[0]!.body)).not.toContain("Approved documents");
  } finally { await browser?.close(); await fixture.close(); }
});

mountedIt("reviews a repository in Projects, cancels and retries a shallow clone on the same connection", { timeout: 120_000 }, async () => {
  const fixture = await OrchestratorE2eFixture.start({ webDirectory, profiles: [PI_LIKE_PROFILE] });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let remote: Awaited<ReturnType<typeof serveProjectGit>> | undefined;
  let hold = true;
  try {
    const root = await realpath(fixture.rootDirectory);
    const parent = join(root, "import");
    await mkdir(parent);
    await mkdir(join(parent, "Review checkout"));
    const origin = remote = await serveProjectGit(root, () => hold);
    const store = fixture.application.store;
    const before = store.listTargets().length;
    browser = await chromium.launch({ executablePath: browserPath, headless: true });
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    await routeFixtureDiscovery(context, fixture.baseUrl);
    const page = await context.newPage();
    await page.goto(fixture.baseUrl);
    await pairMountedNode(page, fixture, "Original project owner");
    await page.goto(new URL("/#/projects", fixture.baseUrl).href);
    await page.locator(".projects-page > .route-header").getByRole("button", { name: "New project" }).click();
    const modal = page.getByRole("dialog");
    const button = (name: string) => modal.getByRole("button", { name, exact: true });
    await button("New folder or Git repository").click();
    await modal.getByRole("combobox", { name: "Project source" }).click();
    await page.getByRole("option", { name: "Clone a repository", exact: true }).click();
    await modal.getByLabel("Repository URL", { exact: true }).fill(origin.url);
    await modal.getByLabel("Parent directory", { exact: true }).fill(parent);
    await modal.getByLabel("Project name", { exact: true }).fill("Review checkout");
    await modal.getByLabel("Emoji or up to two letters or digits").fill("RC");
    await modal.getByRole("checkbox", { name: /Mute completion notifications/u }).click();
    await button("Review project").click();
    await modal.getByText(origin.url, { exact: true }).waitFor();
    await modal.getByText(join(parent, "Review checkout-2"), { exact: true }).waitFor();
    expect(origin.requests).toEqual([]);
    expect(store.listTargets()).toHaveLength(before);
    await button("Clone and create").click();
    await waitFor(async () => origin.requests.length, count => count === 1, "original import to reach Git");
    await modal.getByText("Connecting to repository", { exact: true }).waitFor();
    await button("Continue in background").click();
    const panel = page.locator(".projects-page .project-imports");
    await panel.getByRole("button", { name: "Cancel import" }).click();
    await panel.getByText("Import cancelled", { exact: true }).waitFor();
    expect(store.listTargets()).toHaveLength(before);
    expect(origin.requests).toHaveLength(1);
    hold = false;
    await panel.getByRole("button", { name: "Review and retry" }).click();
    await modal.getByRole("checkbox", { name: /Download the latest revision only/u }).click();
    await button("Review project").click();
    await modal.getByText(origin.url, { exact: true }).waitFor();
    expect(origin.requests).toHaveLength(1);
    await button("Clone and create").click();
    await button("Use project").click();
    await modal.waitFor({ state: "detached" });
    await page.locator(".projects-page .project-card").filter({ hasText: "Review checkout" }).waitFor();
    const records = store.listTargets().filter(row => row.descriptor.displayName === "Review checkout");
    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record).toMatchObject({ descriptor: { trusted: false, managed: false },
      metadata: { projectIcon: "text:RC", projectNotificationsMuted: true } });
    expect(await readFile(join(record.descriptor.workspaceRoot, "version.txt"), "utf8")).toBe("second");
    expect((await readFile(join(record.descriptor.workspaceRoot, ".git", "shallow"), "utf8")).trim()).toMatch(/^[a-f0-9]{40,64}$/u);
    expect(origin.requests.filter(request => request.startsWith("GET "))).toHaveLength(2);
    expect(store.listOperations({ kind: "createReviewedProject" }).map(row => row.status).sort()).toEqual(["completed", "failed"]);
  } finally { await browser?.close(); await remote?.close(); await fixture.close(); }
});

mountedIt("retains the empty project filter after reconnecting and shows the original project on its first task", { timeout: 90_000 }, async () => {
  const fixture = await OrchestratorE2eFixture.start({ webDirectory, profiles: [PI_LIKE_PROFILE] });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const target = fixture.targetId(), project = fixture.application.store.getTarget(target);
    await fixture.application.sessionHost.registerTarget({ ...project.descriptor, managed: false }, project.metadata);
    const owner = await fixture.pair("Empty project inspector");
    browser = await chromium.launch({ executablePath: browserPath, headless: true });
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    await routeFixtureDiscovery(context, fixture.baseUrl);
    const page = await context.newPage();
    await page.goto(fixture.baseUrl);
    await pairMountedNode(page, fixture, "Project browser");
    const header = page.locator('.sidebar-main-view [data-project-header="' + target + '"]');
    const openFilters = async () => {
      await page.locator(".sidebar-list-settings > button[aria-haspopup=menu]").click();
      await page.locator(".sidebar-list-settings__menu").getByRole("menuitem", { name: /^Filters\b/ }).click();
    };
    const hide = page.getByRole("menuitemcheckbox", { name: "Hide empty projects", exact: true });
    await header.waitFor();
    await openFilters();
    expect(await hide.getAttribute("aria-checked")).toBe("false");
    await hide.click();
    await header.waitFor({ state: "detached" });
    await page.reload();
    await reconnectSavedMountedNode(page, fixture.baseUrl);
    await openFilters();
    expect(await hide.getAttribute("aria-checked")).toBe("true");
    expect(await header.count()).toBe(0);
    // Focusing the first task can scroll the sidebar, dismissing the open menu.
    await page.locator(".sidebar-list-settings > button[aria-haspopup=menu]").click();
    await hide.waitFor({ state: "detached" });
    const id = sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
      createSessionMutation({ backendId: PI_LIKE_PROFILE.id, targetId: target, displayName: "First task in project" })));
    await header.waitFor();
    await page.locator('.sidebar-main-view [data-session-id="' + id + '"]').waitFor();
    await openFilters();
    expect(await hide.getAttribute("aria-checked")).toBe("true");
  } finally {
    await browser?.close();
    await fixture.close();
  }
});

mountedIt("replays a paired sidebar Inbox action on its original host after an offline restart", { timeout: 120_000 }, async () => {
  const local = await OrchestratorE2eFixture.start({ webDirectory, serverId: "local-inbox-node" });
  let peer: OrchestratorE2eFixture | undefined, browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    peer = await OrchestratorE2eFixture.start({ serverId: "paired-inbox-node", corsOrigins: [local.baseUrl] });
    const [localClient, peerClient] = await Promise.all([local.pair("Local inbox inspector"), peer.pair("Paired inbox inspector")]);
    const title = "Original inbox work";
    const [localId, peerId] = await Promise.all([local, peer].map(async (node, index) => {
      const owner = index === 0 ? localClient : peerClient;
      return sessionIdFrom(await submit(owner.clients.operation, owner.connectionId,
        createSessionMutation({ backendId: PI_LIKE_PROFILE.id, targetId: node.targetId(), displayName: title })));
    }));
    const localStore = local.application.store, peerStore = peer.application.store;
    const peerUrl = new URL(peer.baseUrl);
    browser = await chromium.launch({ executablePath: browserPath, headless: true });
    const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    await routeFixtureDiscovery(context, local.baseUrl);
    let offline = false;
    await context.route(url => url.origin === peerUrl.origin, route => offline ? route.abort("internetdisconnected") : route.continue());
    await context.routeWebSocket(url => url.host === peerUrl.host && url.pathname === "/_linkspan", socket => {
      if (offline) return socket.close({ code: 4000, reason: "Paired inbox host offline" });
      socket.connectToServer();
    });
    const page = await context.newPage();
    await page.goto(local.baseUrl);
    await pairMountedNode(page, local, "Local inbox browser");
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    await pairMountedNode(page, peer, "Paired inbox browser");
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    await reconnectSavedMountedNode(page, local.baseUrl);
    await page.locator(".sidebar-list-settings > button[aria-haspopup=menu]").click();
    await page.locator(".sidebar-list-settings__menu").getByRole("menuitemradio", { name: "Task Inbox", exact: true }).click();
    const inbox = page.locator(".sidebar-inbox-section").filter({ has: page.getByText("Inbox", { exact: true }) });
    const archived = page.locator(".sidebar-inbox-section").filter({ has: page.getByText("Processed", { exact: true }) });
    const row = (id: string) => page.locator(".sidebar-inbox-section li").filter({ has: page.locator(`[data-session-id="${id}"]`) });
    const remoteRow = row(peerId!);
    const remoteOpen = remoteRow.locator("[data-machine-profile]");
    const action = async (label: string) => {
      await remoteOpen.hover();
      await remoteRow.getByRole("button", { name: label, exact: true }).click();
    };
    const owner = await remoteOpen.getAttribute("data-machine-profile");
    expect(owner).toBeTruthy();
    await action("Snooze");
    await page.getByRole("dialog").getByRole("button", { name: "Until I wake it", exact: true }).click();
    await action("Wake");
    await inbox.locator(`[data-session-id="${peerId}"]`).waitFor();
    offline = true;
    await page.reload({ waitUntil: "domcontentloaded" });
    await reconnectSavedMountedNode(page, local.baseUrl);
    await remoteRow.getByRole("button", { name: /Offline/u }).waitFor();

    await action("Done");
    await archived.locator(`[data-session-id="${peerId}"]`).waitFor();
    await action("Cancel");
    await inbox.locator(`[data-session-id="${peerId}"]`).waitFor();
    await action("Done");
    await remoteRow.getByText("Waiting for the task’s computer", { exact: true }).waitFor();
    const queued = await page.evaluate(id => Object.keys(localStorage).filter(key => key.startsWith("joko.task-inbox.v1:"))
      .flatMap(key => JSON.parse(localStorage.getItem(key)!) as { sessionId: string; operationId: string; sent: boolean }[])
      .filter(entry => entry.sessionId === id), peerId);
    expect(queued).toMatchObject([{ sessionId: peerId, sent: false }]);
    const operationId = queued[0]!.operationId;
    expect(peerStore.findOperation(operationId)).toBeUndefined();
    expect(peerStore.getSession(peerId!).descriptor.archived).toBe(false);
    expect(localStore.getSession(localId!).descriptor.archived).toBe(false);

    await page.reload({ waitUntil: "domcontentloaded" });
    await reconnectSavedMountedNode(page, local.baseUrl);
    await remoteRow.getByText("Waiting for the task’s computer", { exact: true }).waitFor();
    offline = false;
    await page.reload({ waitUntil: "domcontentloaded" });
    await reconnectSavedMountedNode(page, local.baseUrl);
    await expect.poll(() => peerStore.findOperation(operationId)?.status, { timeout: 30_000 }).toBe("completed");
    expect(peerStore.getOperation(operationId)).toMatchObject({ connectionId: owner, kind: "archiveSession", response: { entityId: peerId } });
    expect(peerStore.getSession(peerId!).descriptor.archived).toBe(true);
    expect(localStore.findOperation(operationId)).toBeUndefined();
    expect(localStore.getSession(localId!).descriptor.archived).toBe(false);
    await archived.locator(`[data-session-id="${peerId}"]`).waitFor();
    await remoteRow.getByText("Waiting for the task’s computer", { exact: true }).waitFor({ state: "hidden" });
  } finally {
    await browser?.close();
    await peer?.close();
    await local.close();
  }
});
