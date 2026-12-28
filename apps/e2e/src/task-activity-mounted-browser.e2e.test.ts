import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { expect, it, vi } from "vitest";
import { closeCompactNavigationDrawer, OrchestratorE2eFixture, pairMountedNode, reconnectSavedMountedNode, routeFixtureDiscovery, waitForMountedConnection } from "./fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";
import { conditionTimeoutMs } from "./test-deadlines.js";

const browserPath = process.env.JOKO_BROWSER_EXECUTABLE?.trim(), webDirectory = process.env.JOKO_MOUNTED_WEB_DIR?.trim();
const mountedIt = browserPath && webDirectory ? it : it.skip;

mountedIt("recovers the owner feed after a real Chromium document freezes across an idle pulse", { timeout: 75_000 }, async () => {
  if (!browserPath || !webDirectory || !isAbsolute(browserPath) || !isAbsolute(webDirectory)) throw new Error("Absolute production Web and browser paths are required.");
  const fixture = await OrchestratorE2eFixture.start({ webDirectory });
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } });
  const protocol = await page.context().newCDPSession(page);
  const signal = new AbortController();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    const manager = await fixture.pair("Original idle owner observer");
    const createTask = async (displayName: string) => sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
      createSessionMutation({ backendId: fixture.adapter().id, targetId: fixture.targetId(), displayName })));
    const original = await createTask("Original task before Chromium sleeps");
    await page.goto(`${fixture.baseUrl}/#/tasks/${encodeURIComponent(original)}`);
    await pairMountedNode(page, fixture, "Suspended Chromium owner");
    const pane = page.locator(`.session-pane[data-input-session-id="${original}"]`);
    await pane.waitFor();
    const device = fixture.application.store.listDevices().find(row => row.name === "Suspended Chromium owner")!;
    expect(device.state).toBe("active");
    const documentOrigin = await page.evaluate(() => performance.timeOrigin);
    await protocol.send("Page.setWebLifecycleState", { state: "frozen" });
    const scope = { kind: { case: "owner" as const, value: {} } };
    const originalCursor = (await manager.clients.event.getSnapshot({ scope })).snapshot!.resumeCursor!;
    const pulse = manager.clients.event.streamEvents({ scope, afterCursor: originalCursor, idleHeartbeat: true },
      { signal: signal.signal, timeoutMs: 25_000 })[Symbol.asyncIterator]();
    try {
      expect(await pulse.next()).toMatchObject({ done: false, value: { idleHeartbeat: true } });
      expect(await pulse.next()).toMatchObject({ done: false, value: { idleHeartbeat: true } });
      expect(fixture.application.store.health().globalCursor).toBe(originalCursor.sequence);
    } finally { signal.abort(); await pulse.return?.(); }
    const added = await createTask("Only task created while Chromium slept");
    await protocol.send("Page.setWebLifecycleState", { state: "active" });

    const addedRow = page.locator(`.sidebar button[data-session-id="${added}"]`);
    await addedRow.waitFor({ timeout: 20_000 });
    expect(await addedRow.count()).toBe(1);
    expect(await pane.isVisible()).toBe(true);
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentOrigin);
    expect(fixture.application.store.listDevices().filter(row => row.name === device.name).map(row => row.id)).toEqual([device.id]);
    expect(errors).toEqual([]);
  } finally {
    signal.abort();
    await protocol.send("Page.setWebLifecycleState", { state: "active" }).catch(() => undefined);
    try { await browser.close(); } finally { await fixture.close(); }
  }
});

mountedIt("tracks real task panes across shared-owner tabs and revokes only the Device fixed before confirmation", { timeout: 120_000 }, async () => {
  if (!browserPath || !webDirectory || !isAbsolute(browserPath) || !isAbsolute(webDirectory)) throw new Error("Absolute production Web and browser paths are required.");
  const fixture = await OrchestratorE2eFixture.start({ webDirectory });
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const evidence = process.env.RUNNER_TEMP ? join(process.env.RUNNER_TEMP, "joko-web-evidence", "task-activity") : undefined;
  if (evidence) await mkdir(evidence, { recursive: true });
  const errors: string[] = [];
  const observer = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 960 }, reducedMotion: "reduce" });
  const remoteContext = await browser.newContext({ locale: "en-US", viewport: { width: 1280, height: 960 }, reducedMotion: "reduce" });
  const remote = await remoteContext.newPage();
  const third = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 960 }, reducedMotion: "reduce" });
  for (const page of [observer, remote, third]) page.on("pageerror", error => errors.push(error.message));
  const capture = async (name: string, page = observer) => {
    if (evidence) await page.screenshot({ path: join(evidence, `${name}.png`), animations: "disabled", fullPage: false,
      mask: [page.locator("input:visible, textarea:visible"), page.locator(".device-authorization__qr:visible")] });
  };
  const route = async (page: Page, hash: string) => { await page.evaluate(value => { location.hash = value; }, hash); };
  const pair = async (page: Page, name: string) => {
    const deviceIds: string[] = [];
    const connections = fixture.application.connections;
    const completePairing = connections.completePairing.bind(connections);
    const pairingReceipt = vi.spyOn(connections, "completePairing").mockImplementation(input => {
      const receipt = completePairing(input);
      if (input.connectionName === name) deviceIds.push(receipt.connection.deviceId);
      return receipt;
    });
    try {
      await routeFixtureDiscovery(page.context(), fixture.baseUrl);
      await page.bringToFront();
      const challenge = connections.issuePairing(name);
      await page.goto(fixture.baseUrl);
      await page.locator(".connection-tabs > button").nth(2).click();
      await page.locator("details.device-authorization__manual > summary").click();
      await page.getByLabel("Joko node address", { exact: true }).fill(fixture.baseUrl);
      const key = page.locator(".pair-form textarea"); if (await key.count()) await key.fill(fixture.application.linkspanIdentity!.publicKey);
      await page.getByLabel("Pairing code", { exact: true }).fill(challenge.code);
      await page.getByLabel("Device name", { exact: true }).fill(name);
      await page.locator("form.pair-form button[type=submit]").click();
      await page.locator(".app").waitFor({ timeout: 30_000 });
      const device = fixture.application.store.listDevices().find(candidate => candidate.name === name && candidate.state === "active");
      expect(device).toBeDefined();
      expect(deviceIds).toEqual([device?.id]);
    } catch (cause) {
      await capture("pairing-failure", page).catch(() => undefined);
      const persistedDevice = fixture.application.store.listDevices().some(device => device.name === name);
      const alerts = (await page.getByRole("alert").allTextContents().catch(() => [])).slice(0, 4).map(text => text.slice(0, 240));
      const pageErrors = errors.slice(-4).map(text => text.slice(0, 240));
      throw new Error(`The activity fixture could not open the paired browser. ${JSON.stringify({ receipts: deviceIds.length, persistedDevice, alerts, pageErrors })}`, { cause });
    } finally { pairingReceipt.mockRestore(); }
    await route(page, "#/settings/general"); await page.locator(".theme-picker").waitFor();
    return fixture.application.store.listDevices().find(device => device.name === name)!.id;
  };
  const openTask = async (page: Page, id: string) => {
    await route(page, `#/tasks/${encodeURIComponent(id)}`);
    await page.locator(`.session-pane[data-input-session-id='${id}'] .session-composer-layer`).waitFor();
    await closeCompactNavigationDrawer(page);
    const closeDetails = page.locator(".inspector-dock-group[data-edge]").getByRole("button", { name: "Close details", exact: true }).first();
    if (await closeDetails.isVisible()) await closeDetails.click();
  };
  try {
    const manager = await fixture.pair("Activity task manager");
    // Each browser below redeems an owner-issued code through the manual form.
    fixture.application.connections.closePairingWindow();
    const tasks: string[] = [];
    for (const displayName of ["Activity task A", "Activity task B"]) tasks.push(sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
      createSessionMutation({ backendId: fixture.adapter().id, targetId: fixture.targetId(), displayName }))));
    await pair(observer, "Activity observer");
    await observer.locator(".theme-picker").getByRole("radio", { name: "Light", exact: true }).click();
    const remoteName = "Remote Web device with a long display name for narrow task notices";
    const remoteId = await pair(remote, remoteName);
    await expect.poll(() => fixture.application.connections.taskActivity.snapshot().activeDevices).toEqual([]);
    await expect.poll(() => observer.locator(".task-activity").count()).toBe(0);
    await openTask(remote, tasks[0]!);
    await observer.getByText(`${remoteName} is viewing tasks on this node`, { exact: true }).waitFor();
    await capture("global-light-wide");

    // This Document uses the same saved credential and SharedWorker owner feed,
    // but owns another independent task-page stream lease.
    const tab = await remoteContext.newPage(); tab.on("pageerror", error => errors.push(error.message));
    await tab.goto(fixture.baseUrl);
    await tab.getByRole("button", { name: "Saved nodes", exact: true }).click();
    await tab.locator(".connection-card .profile-card").filter({ hasText: fixture.baseUrl }).getByRole("button", { name: "Connect", exact: true }).click();
    await tab.locator(".app").waitFor({ timeout: 30_000 }); await openTask(tab, tasks[1]!);
    const activity = fixture.application.connections.taskActivity;
    await expect.poll(() => tasks.map(id => activity.hasRemoteTaskView(id)), { timeout: conditionTimeoutMs }).toEqual([true, true]);
    expect(activity.snapshot().activeDevices.map(device => device.deviceId)).toEqual([remoteId]);
    await remote.close();
    expect(activity.snapshot().activeDevices.map(device => device.deviceId)).toEqual([remoteId]);
    await expect.poll(() => tasks.map(id => activity.hasRemoteTaskView(id)), { timeout: conditionTimeoutMs }).toEqual([false, true]);
    await route(tab, "#/settings/general"); await tab.locator(".theme-picker").waitFor();
    await expect.poll(() => fixture.application.connections.taskActivity.snapshot().activeDevices).toEqual([]);
    await expect.poll(() => observer.locator(".task-activity").count()).toBe(0);
    await openTask(tab, tasks[1]!); await openTask(observer, tasks[0]!);
    const inline = observer.locator(".task-activity--inline");
    await inline.getByText(`${remoteName} is viewing tasks on this node`, { exact: true }).waitFor();
    expect(await observer.locator(".task-activity--floating").count()).toBe(0);
    await observer.setViewportSize({ width: 320, height: 740 });
    await closeCompactNavigationDrawer(observer);
    expect(await observer.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await capture("inline-light-320");
    await inline.getByRole("button", { name: "Collapse active device notice", exact: true }).click();
    await inline.getByRole("button", { name: `Expand active device notice: ${remoteName} is viewing tasks on this node`, exact: true }).waitFor();
    await openTask(observer, tasks[1]!);
    await inline.getByRole("button", { name: "Collapse active device notice", exact: true }).waitFor();
    await openTask(observer, tasks[0]!);
    await inline.getByRole("button", { name: `Expand active device notice: ${remoteName} is viewing tasks on this node`, exact: true }).click();

    const thirdId = await pair(third, "Another active device");
    expect(thirdId).not.toBe(remoteId);
    await openTask(third, tasks[0]!);
    await inline.getByRole("button", { name: "Manage devices", exact: true }).click();
    await observer.locator(".device-control-settings").waitFor();
    expect(await observer.evaluate(() => location.hash)).toBe("#/settings/connections");
    await observer.setViewportSize({ width: 1280, height: 960 });
    await route(observer, "#/settings/general");
    await observer.locator(".theme-picker").getByRole("radio", { name: "Dark", exact: true }).click();
    await openTask(observer, tasks[0]!); await observer.setViewportSize({ width: 390, height: 844 });
    await closeCompactNavigationDrawer(observer);
    await capture("inline-dark-390-multiple");
    await route(third, "#/settings/general"); await third.locator(".theme-picker").waitFor();
    await inline.getByRole("button", { name: "Revoke access", exact: true }).click();
    const confirmation = observer.getByRole("alertdialog", { name: "Revoke device access?", exact: true });
    await confirmation.getByText(`Revoke ${remoteName}'s access to this node and disconnect its connections. It will need to pair again to reconnect.`, { exact: true }).waitFor();
    await openTask(third, tasks[1]!);
    await inline.getByRole("button", { name: "Manage devices", exact: true }).waitFor();
    await confirmation.getByRole("button", { name: "Revoke access", exact: true }).click();
    await expect.poll(() => fixture.application.store.getDevice(remoteId).state).toBe("revoked");
    expect(fixture.application.store.getDevice(thirdId).state).toBe("active");
    await inline.getByText("Another active device is viewing tasks on this node", { exact: true }).waitFor();
    await capture("original-device-revoked"); expect(errors).toEqual([]);
  } catch (error) { await capture("failure").catch(() => undefined); throw error; }
  finally {
    try {
      await Promise.all(browser.contexts().map(context => context.unrouteAll({ behavior: "wait" })));
    } finally {
      try { await browser.close(); } finally { await fixture.close(); }
    }
  }
});

mountedIt("measures and edits a database warning through the paired Web settings and the original computer", { timeout: 90_000 }, async () => {
  if (!browserPath || !webDirectory || !isAbsolute(browserPath) || !isAbsolute(webDirectory)) throw new Error("Absolute production Web and browser paths are required.");
  const fixture = await OrchestratorE2eFixture.start({ webDirectory });
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  const errors: string[] = [], stop = new AbortController();
  page.on("pageerror", error => errors.push(error.message));
  try {
    const peer = await fixture.pair("Second storage owner");
    const api = peer.clients.taskActivity;
    const activity = api.watchTaskActivity({}, { signal: stop.signal })[Symbol.asyncIterator]();
    const initial = (await activity.next()).value!.state!;
    stop.abort();
    const generation = initial.generation;
    expect(initial.databaseWarning?.settings).toMatchObject({ thresholdGib: 10, disabled: false });
    expect(initial.databaseWarning?.databaseBytes).toBeGreaterThan(0n);
    const read = async () => (await api.measureDatabaseWarning({ generation })).state!;
    await routeFixtureDiscovery(page.context(), fixture.baseUrl);
    await page.goto(`${fixture.baseUrl}/#/settings/general`);
    await pairMountedNode(page, fixture, "Desktop storage owner");
    await waitForMountedConnection(page);
    await page.evaluate(() => { location.hash = "#/settings/about?search=about.databaseWarning"; });
    const section = page.getByRole("region", { name: "Database size warning", exact: true });
    const threshold = section.getByRole("spinbutton", { name: "Warning threshold (GiB)", exact: true });
    const disable = section.getByRole("switch", { name: "Disable database size warning", exact: true });
    await section.getByText(/^Current database size is /u).waitFor();
    expect(await threshold.inputValue()).toBe("10");
    await threshold.fill("0.8"); await threshold.press("Enter");
    await section.getByRole("alert").waitFor();
    expect((await read()).revision).toBe(0n);
    await threshold.fill("2.5"); await threshold.press("Enter");
    await expect.poll(async () => (await read()).settings?.thresholdGib).toBe(2.5);
    await disable.click();
    await expect.poll(async () => (await read()).settings?.disabled).toBe(true);
    const saved = await read();
    expect(saved.settings?.thresholdGib).toBe(2.5);
    await page.evaluate(() => { location.hash = "#/settings/general"; });
    await page.locator(".theme-picker").waitFor();
    await page.reload({ waitUntil: "domcontentloaded" });
    await reconnectSavedMountedNode(page, fixture.baseUrl);
    await page.evaluate(() => { location.hash = "#/settings/about"; });
    await section.waitFor();
    expect(await threshold.inputValue()).toBe("2.5"); expect(await disable.getAttribute("aria-checked")).toBe("true");
    const latest = await api.controlDatabaseWarning({ generation, requestId: "other-window-warning", expectedRevision: saved.revision,
      action: { case: "update", value: { thresholdGib: 3.75 } } });
    await expect.poll(() => threshold.inputValue()).toBe("3.75");
    await section.getByRole("button", { name: "Reset to defaults", exact: true }).click();
    await expect.poll(async () => (await read()).revision).toBeGreaterThan(latest.committedRevision);
    expect((await read()).settings).toMatchObject({ thresholdGib: 10, disabled: false });
    await expect.poll(() => threshold.inputValue()).toBe("10");
    await expect.poll(() => disable.getAttribute("aria-checked")).toBe("false");
    expect(errors).toEqual([]);
  } finally {
    stop.abort();
    try { await browser.close(); } finally { await fixture.close(); }
  }
});

mountedIt("previews and undoes idle task archiving while a second paired owner protects open tasks and drafts", { timeout: 125_000 }, async () => {
  if (!browserPath || !webDirectory || !isAbsolute(browserPath) || !isAbsolute(webDirectory)) throw new Error("Absolute production Web and browser paths are required.");
  const fixture = await OrchestratorE2eFixture.start({ webDirectory, idleTaskArchive: true });
  const browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const evidence = process.env.RUNNER_TEMP && join(process.env.RUNNER_TEMP, "joko-web-evidence", "task-archive");
  const capture = async (label: string) => {
    if (!evidence) return;
    await mkdir(evidence, { recursive: true });
    await page.screenshot({ path: join(evidence, label + ".png"), animations: "disabled",
      mask: [page.locator(".device-authorization__qr:visible, .pair-form:visible")] });
  };
  const signal = new AbortController();
  try {
    const { store, taskArchive } = fixture.application;
    const peer = await fixture.pair("Partner device");
    const at = Date.now() - 8 * 86_400_000;
    for (const id of ["idle", "viewed", "with-draft", "pinned"]) {
      store.createSession({ id, title: id, backendId: fixture.adapter().id, targetId: fixture.targetId(), binding: { opaqueRef: `native/${id}`, generation: 1 },
        createdAt: at, updatedAt: at, archived: false, pinned: id === "pinned", fastMode: false, permissionMode: "ask", planMode: false });
    }
    // Keep the second real client subscribed through the 30s warm-up and
    // undo. The fixture's normal 10s unary deadline ends a stream too.
    const second = peer.clients.taskActivity.watchTaskActivity({ viewedSessionIds: ["viewed"],
      archiveProtection: { ready: true, draftSessionIds: ["with-draft"] } }, { signal: signal.signal, timeoutMs: 125_000 })[Symbol.asyncIterator]();
    const verifyPeer = () => {
      const protection = fixture.application.connections.taskActivity.archiveProtection();
      expect(protection.ready).toBe(true);
      expect(protection.drafts.has("with-draft")).toBe(true);
      expect(protection.viewed.has("viewed")).toBe(true);
    };
    const first = (await second.next()).value!.state!;
    expect(first.taskArchive?.settings).toMatchObject({ enabled: true, days: 7 });
    expect(JSON.stringify(first.activeDevices)).not.toContain("with-draft");
    // Prevent any timer from firing while Chromium is pairing. The UI must explicitly enable the feature.
    await peer.clients.taskActivity.controlTaskArchive({ generation: first.generation, requestId: "before-pairing", expectedRevision: 0n,
      action: { case: "update", value: { enabled: false, days: 7 } } });
    // A disconnected /settings/about is deliberately the standalone version
    // page. Enter through the node chooser before visiting owner settings.
    await routeFixtureDiscovery(page.context(), fixture.baseUrl);
    await page.goto(`${fixture.baseUrl}/#/settings/general`);
    await pairMountedNode(page, fixture, "Desktop archive owner");
    await waitForMountedConnection(page);
    const originalDevice = store.listDevices().find(row => row.name === "Desktop archive owner")!;
    expect(originalDevice.state).toBe("active");
    await page.evaluate(() => { location.hash = "#/settings/about"; });
    const section = page.getByTestId("task-archive-settings");
    await section.waitFor({ timeout: 20_000 });
    await section.getByText("Automatic archiving is off", { exact: true }).waitFor();
    await section.getByRole("combobox", { name: "Days idle" }).click();
    await page.getByRole("option", { name: "Custom", exact: true }).click();
    const custom = section.getByRole("textbox", { name: "Custom days" });
    await custom.fill("366");
    expect(await section.getByRole("button", { name: "Save", exact: true }).isDisabled()).toBe(true);
    expect(await section.getByRole("switch").isDisabled()).toBe(true);
    await custom.fill("12");
    await section.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => taskArchive?.state().settings?.days).toBe(12);
    await section.getByRole("switch").click();
    await section.getByText(/^0 eligible · \d+ kept$/u).waitFor();
    await capture("protected-remote");
    // A real reload obtains the original setting and starts a fresh readiness interval.
    await page.evaluate(() => { location.hash = "#/settings/general"; });
    await page.locator(".theme-picker").waitFor();
    await page.reload({ waitUntil: "domcontentloaded" });
    await reconnectSavedMountedNode(page, fixture.baseUrl);
    await page.evaluate(() => { location.hash = "#/settings/about"; });
    await section.waitFor({ timeout: 20_000 });
    expect(store.listDevices().filter(row => row.name === originalDevice.name).map(row => row.id)).toEqual([originalDevice.id]);
    expect(await custom.inputValue()).toBe("12");
    await section.getByText(/^0 eligible · \d+ kept$/u).waitFor();
    // Preview the default while 12 days is still committed. Saving it may
    // start a real scan immediately if the warmup elapsed on a slow runner.
    await custom.fill("7");
    await section.getByText(/^1 eligible · \d+ kept$/u).waitFor({ timeout: 10_000 });
    expect(taskArchive?.state().settings?.days).toBe(12);
    verifyPeer();
    await capture("one-eligible");
    await section.getByRole("button", { name: "Reset to defaults", exact: true }).click();
    await expect.poll(() => taskArchive?.state().settings?.days).toBe(7);
    await page.getByText("Archived 1 idle task", { exact: true }).waitFor({ timeout: 50_000 });
    verifyPeer();
    expect(store.getSession("idle").descriptor.archived).toBe(true);
    for (const id of ["viewed", "with-draft", "pinned"]) expect(store.getSession(id).descriptor.archived).toBe(false);
    const notice = taskArchive!.state().notice!;
    expect(notice.count).toBe(1);
    await capture("archive-notice");
    await page.locator(".task-archive-notice").getByRole("button", { name: "Undo" }).click();
    await expect.poll(() => store.getSession("idle").descriptor.archived).toBe(false);
    await page.locator(".task-archive-notice").waitFor({ state: "hidden" });
    expect(store.taskArchiveGuard("idle").restoredAt).toBeGreaterThan(at);
    const duplicate = await peer.clients.taskActivity.controlTaskArchive({ requestId: "late-peer", generation: first.generation,
      action: { case: "undoBatchId", value: notice.batchId } });
    expect(duplicate.restored).toBe(0);
    expect(duplicate.state?.notice).toBeUndefined();
    verifyPeer();
    expect((await peer.clients.taskActivity.getTaskArchivePreview({ generation: first.generation, days: 7 })).candidateCount).toBe(0);
    expect(errors).toEqual([]);
  } catch (error) {
    await capture("failure").catch(() => undefined);
    throw error;
  } finally {
    signal.abort();
    try { await browser.close(); } finally { await fixture.close(); }
  }
});
