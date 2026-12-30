import { create, fromBinary } from "@bufbuild/protobuf";
import { CompletePairingResponseSchema, EntityKind, OperationMutationSchema, OperationState, PermissionMode, PromptRecommendationSettingsPatchSchema, QueueDeliveryMode, RunState, SnapshotScopeSchema,
  SubmitOperationRequestSchema, UpdatePromptRecommendationSettingsMutationSchema, type SubmitOperationRequest } from "@joko/contracts";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { expect, it, vi } from "vitest";

import { closeCompactNavigationDrawer, pairMountedNode, reconnectSavedMountedNode, routeFixtureDiscovery, selectSystemTheme, setBrowserColorScheme, waitFor } from "./fixture.js";
import { cancelQueuedInputMutation, createSessionMutation, deleteSessionMessageMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

const mountedIt = process.env.JOKO_BROWSER_EXECUTABLE?.trim() && process.env.JOKO_MOUNTED_WEB_DIR?.trim() ? it : it.skip;

mountedIt("applies real Pi preferences only after each approval in the original Web document and reads them back after reload", { timeout: 150_000 }, async () => {
  const replies: { ok: boolean; data?: { revision?: string }; errorCode?: string }[] = [];
  const answer = "Your display changes have been checked.";
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
    webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!, providerResponder: ({ request }) => {
      const last = (request.body["messages"] as readonly { role: string; content: string }[]).at(-1);
      if (last?.role === "tool") replies.push(JSON.parse(last.content));
      const tool = (name: string, args: Record<string, unknown>) => ({ kind: "tool" as const, name: "mcp__joko_session_helper__call_tool",
        arguments: { name, args }, callId: "application-" + replies.length });
      switch (replies.length) {
        case 0: case 3: return tool("get_app_settings", { section: "preferences" });
        case 1: case 2: return tool("update_app_settings", { section: "preferences", patch: { theme: "light", messageNavigation: false,
          showIgnoredDirectories: true, homeUsageDashboard: false, worktreeModelNaming: true },
          expectedRevision: replies[0]?.data?.revision });
        case 4: case 6: return tool("get_app_settings", { section: "appearance" });
        case 5: return tool("update_app_settings", { section: "appearance", patch: { uiSize: 16 },
          expectedRevision: replies[4]?.data?.revision });
        default: return { kind: "text", text: answer };
      }
    } });
  let browser: Browser | undefined;
  try {
    const manager = await fixture.pair("Preferences setup");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", displayName: "Original client settings", permissionMode: PermissionMode.BYPASS_PERMISSIONS,
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effortId: "off"
    })));
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: "en-US" });
    await routeFixtureDiscovery(context, fixture.baseUrl);
    const page = await context.newPage();
    const bridge: string[] = [];
    page.on("request", request => {
      if (request.url().includes("RendererSettingsService")) bridge.push("sent " + request.url().split("/").at(-1));
    });
    page.on("response", response => {
      if (response.url().includes("RendererSettingsService")) bridge.push(String(response.status()) + " " + response.url().split("/").at(-1));
    });
    const connected = page.waitForResponse(response => response.url() === fixture.baseUrl + "/joko.v1.ConnectionService/CompletePairing"
      && response.request().method() === "POST");
    await page.goto(fixture.baseUrl + "/#/tasks/" + encodeURIComponent(sessionId));
    await pairMountedNode(page, fixture, "Original client settings");
    const original = fromBinary(CompletePairingResponseSchema, await (await connected).body()).result!.connection!.connectionId;
    await expect.poll(() => fixture.application.rendererSettings?.available(original) || bridge.join(", "), { timeout: 15_000 }).toBe(true);
    expect(fixture.application.rendererSettings?.available(manager.connectionId)).toBe(false);
    const display = () => page.evaluate(() => [document.documentElement.dataset.theme,
      getComputedStyle(document.documentElement).getPropertyValue("--app-ui-font-size").trim()]);
    await expect.poll(display).toEqual(["dark", "14px"]);
    await page.locator(".composer-rich-editor__content[contenteditable=true]").fill("Review theme and navigation, then increase the font.");
    await page.locator(".composer__send").getByRole("button", { name: "Send", exact: true }).click();
    for (const [index, choice] of ["Deny", "Allow once", "Allow once"].entries()) {
      const expected = [1, 2, 5][index]!;
      await expect.poll(() => replies.length === expected || JSON.stringify([bridge, replies.map(r => r.errorCode ?? r.ok)]), { timeout: 25_000 }).toBe(true);
      const options = page.locator(".decision-options .decision-option").filter({ hasText: choice });
      await options.waitFor({ timeout: 15_000 });
      expect(await display()).toEqual([index < 2 ? "dark" : "light", "14px"]);
      await options.click();
    }
    await page.getByText(answer, { exact: true }).first().waitFor({ timeout: 25_000 });
    expect(replies, JSON.stringify([bridge, replies.map(r => r.errorCode ?? r.ok),
      fixture.application.rendererSettings?.available(original)])).toMatchObject([
      { ok: true, data: { scope: "original_client", canReset: false,
        value: { theme: "dark", showIgnoredDirectories: false, homeUsageDashboard: true, worktreeModelNaming: false } } },
      { ok: false, errorCode: "PERMISSION_DENIED" },
      { ok: true, data: { approved: true, revision: replies[3]?.data?.revision } },
      { ok: true, data: { value: { theme: "light", messageNavigation: false, showIgnoredDirectories: true, homeUsageDashboard: false, worktreeModelNaming: true } } },
      { ok: true, data: { value: { uiSize: 14 } } },
      { ok: true, data: { approved: true, revision: replies[6]?.data?.revision } },
      { ok: true, data: { value: { uiSize: 16 } } }
    ]);
    await expect.poll(display).toEqual(["light", "16px"]);
    await page.reload();
    await reconnectSavedMountedNode(page, fixture.baseUrl);
    await expect.poll(display).toEqual(["light", "16px"]);
    expect(replies).toHaveLength(7);
    expect(bridge).toContain("sent ClaimRendererSettings");
    expect(bridge).toContain("200 ReplyRendererSettings");
    expect(bridge).not.toContain("sent WatchRendererSettings");
    await page.evaluate(() => { location.hash = "/settings/personalization"; });
    const controls = page.locator(".personalization-settings");
    const files = controls.getByRole("switch", { name: "Show ignored directories", exact: true });
    const usage = controls.getByRole("switch", { name: "Show usage on Home", exact: true });
    const naming = controls.getByRole("switch", { name: "Name worktree branches with a model", exact: true });
    await files.waitFor();
    expect(await naming.getAttribute("aria-checked")).toBe("true");
    expect(await files.getAttribute("aria-checked")).toBe("true");
    expect(await usage.getAttribute("aria-checked")).toBe("false");
  } finally { await browser?.close(); await fixture.close({ removeRoot: true }); }
});

mountedIt("names the new Git worktree once on submit and sends the untouched first message through Pi", { timeout: 145_000 }, async () => {
  const targetId = "workspace-real-pi", text = "Repair sync when the network reconnects.";
  const answer = "I will check sync on reconnect.";
  const names: Readonly<Record<string, unknown>>[] = [];
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
    webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!, providerResponder: ({ request }) => {
      if (request.body["stream"] === false && JSON.stringify(request.body["messages"]).includes("<task>")) {
        names.push(request.body);
        return { kind: "text", text: "Repair Sync" };
      }
      return { kind: "text", text: answer };
    } });
  let browser: Browser | undefined;
  try {
    const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", args, { cwd, windowsHide: true })).stdout.trim();
    const repo = fixture.workspaceDirectory, { store } = fixture.application;
    await git(repo, "init", "-b", "main");
    await writeFile(join(repo, "notes.txt"), "Keep this source checkout.\n");
    await git(repo, "add", "notes.txt");
    await git(repo, "-c", "user.name=Task owner", "-c", "user.email=owner@example.test", "commit", "-m", "starting point");
    const manager = await fixture.pair("Worktree naming setup");
    const route = (await manager.clients.settings.getSettings({})).settings!.auxiliaryText!;
    expect((await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
      payload: { case: "updateAuxiliaryTextSettings", value: { expectedRevision: route.revision,
        models: [{ backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID }] } }
    }))).state).toBe(OperationState.SUCCEEDED);
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: "en-US" });
    await routeFixtureDiscovery(context, fixture.baseUrl);
    const page = await context.newPage(), errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const newTask = "/tasks/new?target=" + targetId;
    await page.goto(fixture.baseUrl + "/#" + newTask);
    await pairMountedNode(page, fixture, "Worktree naming Web");
    await page.evaluate(() => { location.hash = "/settings/personalization"; });
    const useNames = page.getByRole("switch", { name: "Name worktree branches with a model", exact: true });
    await useNames.waitFor();
    expect(await useNames.getAttribute("aria-checked")).toBe("false");
    await useNames.click();
    await expect.poll(() => useNames.getAttribute("aria-checked")).toBe("true");
    await page.evaluate(hash => { location.hash = hash; }, newTask);
    const pane = page.locator(".new-task-page"), picker = pane.locator(".new-task-worktree-capsule__trigger");
    await picker.click();
    const toggle = page.getByRole("checkbox", { name: "Isolate in new worktree", exact: true });
    if (!await toggle.isChecked()) await toggle.click();
    await pane.locator('[data-worktree-mode="new"]').waitFor();
    // The computer can default to an isolated snapshot with no working
    // directory yet. This case verifies the named branch in a live checkout.
    if (await picker.getAttribute("aria-expanded") !== "true") await picker.click();
    const immediate = page.getByRole("radiogroup", { name: "Checkout timing", exact: true })
      .getByRole("radio", { name: "Immediately", exact: true });
    await immediate.click();
    await expect.poll(() => immediate.isChecked()).toBe(true);
    if (await picker.getAttribute("aria-expanded") === "true") await page.keyboard.press("Escape");
    await pane.locator(".composer-rich-editor__content[contenteditable=true]").fill(text);
    await expect.poll(() => pane.locator(".send-button").isEnabled()).toBe(true);
    expect(names).toHaveLength(0);
    await pane.locator(".send-button").click();
    await page.getByText(answer, { exact: true }).first().waitFor({ timeout: 45_000 });
    expect(names).toMatchObject([{ model: REAL_PI_MODEL_ID, max_tokens: 64, stream: false,
      messages: [{ role: "system" }, { role: "user", content: "<task>\n" + text + "\n</task>" }] }]);
    const sent = store.listSessions({ targetId }).filter(({ descriptor }) =>
      store.listQueueItems({ sessionId: descriptor.id }).some(item => item.body.text === text));
    expect(sent).toHaveLength(1);
    const lease = store.findSessionWorktree(sent[0]!.descriptor.id)!;
    expect(lease).toMatchObject({ state: "active", leaseId: sent[0]!.descriptor.worktree!.leaseId });
    expect(lease.checkoutPending).toBeFalsy();
    expect(lease.path).not.toBe(repo);
    expect(lease.branch).toMatch(/^joko\/ephemeral\/repair-sync-[a-f0-9]{12}-[a-f0-9]{8}$/u);
    expect(await git(lease.path, "branch", "--show-current")).toBe(lease.branch);
    expect(await git(repo, "branch", "--show-current")).toBe("main");
    expect(errors).toEqual([]);
  } finally { await browser?.close(); await fixture.close({ removeRoot: true }); }
});

mountedIt("opens the right same-title memory from the final Pi reply and rechecks its receipt after reload", { timeout: 150_000 }, async () => {
  const reads: { scope: string; entry_id: string }[] = [];
  const answer = "Finished checking the two release notes.";
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true,
    webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!, providerResponder: ({ requestNumber }) => {
      const input = reads[requestNumber - 1];
      return input ? { kind: "tool", name: "mcp__joko_memory__memory_read", arguments: input, callId: "read-note-" + requestNumber }
        : { kind: "text", text: answer };
    } });
  let browser: Browser | undefined;
  try {
    const manager = await fixture.pair("Memory browser setup");
    const { makerMemory, store } = fixture.application;
    const targetId = "workspace-real-pi";
    const fields = { title: "Release notes", description: "Release note index", name: "release" };
    const personal = makerMemory!.personal.write({ ...fields, kind: "user", body: "Personal release detail." });
    const project = makerMemory!.write(targetId, { ...fields, kind: "project", body: "Project release detail." });
    reads.push({ scope: "user", entry_id: personal.id }, { scope: "project", entry_id: project.id },
      { scope: "user", entry_id: personal.id });
    expect((await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
      payload: { case: "updatePromptRecommendationSettings", value: create(UpdatePromptRecommendationSettingsMutationSchema, {
        patch: create(PromptRecommendationSettingsPatchSchema, { enabled: false })
      }) }
    }))).state).toBe(OperationState.SUCCEEDED);
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: "pi", targetId, displayName: "Confirmed Pi memory reads", permissionMode: PermissionMode.BYPASS_PERMISSIONS,
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effortId: "off"
    })));
    const generation = store.getSession(sessionId).descriptor.binding.generation;
    const runId = queueRunIdFrom(await submit(manager.clients.operation, manager.connectionId,
      sendInputMutation(sessionId, BigInt(generation), "Check the release notes.")));
    await waitFor(() => manager.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED,
      "the real Pi memory reads to settle", 45_000);
    const provider = fixture.providerRequests.map(request => JSON.stringify(request.body));
    expect(provider[0]).toContain(personal.id);
    expect(provider[0]).not.toContain(personal.body);
    expect(provider.at(-1)).toContain(personal.body);
    expect(provider.at(-1)).toContain(project.body);
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: "en-US" });
    await routeFixtureDiscovery(context, fixture.baseUrl);
    const page = await context.newPage();
    await page.goto(fixture.baseUrl + "/#/tasks/" + encodeURIComponent(sessionId));
    await pairMountedNode(page, fixture, "Private memory browser");
    const timeline = page.locator('.timeline[data-timeline-session-id="' + sessionId + '"]');
    const row = timeline.locator("[data-timeline-item-ids]").filter({ hasText: answer });
    const footer = row.locator(".memory-reads");
    const open = async (count: number, scope: string, expected: string, excluded: string) => {
      await footer.getByRole("button", { name: count === 1 ? "Read 1 memory" : "Read 2 memories", exact: true }).click();
      expect(await timeline.locator(".memory-reads").count()).toBe(1);
      expect(await footer.locator("li").count()).toBe(count);
      await footer.locator("li").filter({ hasText: scope }).getByRole("button").click();
      const detail = page.getByRole("dialog").locator(".partner-memory__body");
      await detail.getByText(expected, { exact: true }).waitFor();
      expect(await timeline.getByRole("dialog").count()).toBe(0);
      expect(await detail.textContent()).not.toContain(excluded);
    };
    await open(2, "Project", project.body, personal.body);
    await page.reload();
    await reconnectSavedMountedNode(page, fixture.baseUrl);
    await open(2, "Personal", personal.body, project.body);
    expect(makerMemory!.personal.delete(personal.id)).toBe(true);
    await page.reload();
    await reconnectSavedMountedNode(page, fixture.baseUrl);
    await open(1, "Project", project.body, personal.body);
    const updated = "Revised before switching pages.";
    let changes = 0;
    page.on("request", request => {
      if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/ChangeSavedMemory")) changes++;
    });
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Edit", exact: true }).click();
    await dialog.locator("textarea").fill(updated);
    await page.evaluate(() => { location.hash = "#/settings/general"; });
    await dialog.locator("textarea").waitFor({ state: "detached" });
    await waitFor(async () => makerMemory!.read(targetId, project.id), entry => entry.body === updated,
      "the original project edit to finish after leaving the reply", 10_000);
    await page.evaluate(id => { location.hash = "#/tasks/" + encodeURIComponent(id); }, sessionId);
    await open(1, "Project", updated, personal.body);
    expect(makerMemory!.read(targetId, project.id).revision).toBeGreaterThan(project.revision);
    expect(changes).toBe(1);
    expect(fixture.providerRequests).toHaveLength(provider.length);
  } finally { await browser?.close(); await fixture.close({ removeRoot: true }); }
});

mountedIt("confirms dialogue-only rewind of a retained real Pi row without altering the Web draft or files", { timeout: 150_000 }, async () => {
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, webDirectory: process.env.JOKO_MOUNTED_WEB_DIR! });
  let browser: Browser | undefined;
  try {
    const manager = await fixture.pair("Dialogue rewind browser setup");
    expect((await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
      payload: { case: "updatePromptRecommendationSettings", value: create(UpdatePromptRecommendationSettingsMutationSchema, {
        patch: create(PromptRecommendationSettingsPatchSchema, { enabled: false })
      }) }
    }))).state).toBe(OperationState.SUCCEEDED);
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", displayName: "Retained real Pi message",
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effortId: "off"
    })));
    const { store, sessionHost } = fixture.application;
    const binding = () => store.getSession(sessionId).descriptor.binding;
    const send = async (text: string) => {
      const sent = await submit(manager.clients.operation, manager.connectionId,
        sendInputMutation(sessionId, BigInt(binding().generation), text));
      const runId = queueRunIdFrom(sent);
      await waitFor(() => manager.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED,
        "the original Pi input to settle: " + text, 30_000);
      await sessionHost.currentQueueDrain(sessionId);
      const source = store.findVisibleSessionMessageOrigin({ sessionId, role: "user", includeRetainedContext: false });
      if (!source) throw new Error("Missing original user anchor.");
      return source;
    };
    const original = binding();
    const keep = await send("Keep this earlier message.");
    const cut = await send("Retire the selected message.");
    const temporary = await send("A temporary message to retire through native deletion.");
    expect((await submit(manager.clients.operation, manager.connectionId,
      deleteSessionMessageMutation(sessionId, temporary.eventId, BigInt(binding().generation)))).state).toBe(OperationState.SUCCEEDED);
    await send("Retire this newer context too.");
    const before = binding();
    expect(before.generation).toBeGreaterThan(original.generation);
    expect((await manager.clients.session.getSession({ sessionId })).session?.historyRewindAllowed).toBe(true);
    const historical = (row: typeof cut, generation = before.generation) => manager.clients.session.getSession({
      sessionId, historyForkAnchor: { messageId: row.messageId, eventId: row.eventId, expectedGeneration: BigInt(generation) }
    });
    const firstModel = { backendId: "pi", model: { model: { providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID },
      effortId: "off", fastMode: false, ultrafastMode: false } };
    expect(await historical(cut)).toMatchObject({ historyForkAnchor: { ...cut, expectedGeneration: BigInt(before.generation) },
      historyForkSource: firstModel });
    for (const result of [await historical(temporary), await historical(cut, original.generation),
      await historical({ ...keep, messageId: cut.messageId }), await manager.clients.session.getSession({ sessionId })]) {
      expect(result.historyForkAnchor).toBeUndefined();
      expect(result.historyForkSource).toBeUndefined();
    }
    const marker = join(fixture.workspaceDirectory, "retain-file.txt");
    await writeFile(marker, "Original file state\n");
    const originalRequestCount = fixture.providerRequests.length;

    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: "en-US" });
    await routeFixtureDiscovery(context, fixture.baseUrl);
    const page = await context.newPage();
    const submitted: SubmitOperationRequest[] = [];
    page.on("request", request => {
      if (request.url() !== fixture.baseUrl + "/joko.v1.OperationService/SubmitOperation") return;
      const body = request.postDataBuffer();
      if (body) submitted.push(fromBinary(SubmitOperationRequestSchema, body));
    });
    const paired = page.waitForResponse(response => response.url() === fixture.baseUrl + "/joko.v1.ConnectionService/CompletePairing"
      && response.request().method() === "POST");
    await page.goto(fixture.baseUrl + "/#/tasks/" + encodeURIComponent(sessionId));
    await pairMountedNode(page, fixture, "Dialogue rewind browser");
    const auth = fromBinary(CompletePairingResponseSchema, await (await paired).body()).result!;
    const pane = page.locator('.session-pane[data-input-session-id="' + sessionId + '"]');
    const editor = pane.locator(".composer-rich-editor__content[contenteditable=true]");
    await editor.fill("Independent unsent Web draft");
    const selected = pane.locator('[data-user-msg-id="' + cut.messageId + '"]');
    await selected.hover();
    await selected.locator(".message-action-menu > summary").click();
    await selected.getByRole("menuitem", { name: "Rewind from here", exact: true }).click();
    const confirmation = page.locator('[data-message-rewind-preview="true"]');
    await confirmation.getByText("Workspace files stay unchanged. No message will be sent again.", { exact: true }).waitFor();
    expect(await confirmation.getByRole("button", { name: "Restore files only", exact: true }).count()).toBe(0);
    expect(submitted.filter(item => item.mutation?.payload.case === "navigateSessionBranch")).toHaveLength(0);
    await confirmation.getByRole("button", { name: "Rewind dialogue only", exact: true }).click();
    try { await confirmation.waitFor({ state: "hidden", timeout: 30_000 }); }
    catch (error) {
      const requests = submitted.filter(item => item.mutation?.payload.case === "navigateSessionBranch");
      const request = requests[0];
      const receipt = request && await fixture.clients(auth.authKey).operation.getOperation({ operationId: request.operationId })
        .then(value => value.operation, () => undefined);
      const alert = await confirmation.getByRole("alert").allTextContents();
      throw new Error("The confirmed dialogue rewind did not close. " + JSON.stringify({
        requests: requests.length, state: receipt?.state, code: receipt?.error?.code,
        idleCheck: receipt?.error?.code === "SESSION_MESSAGE_DELETE_NOT_IDLE"
          ? receipt.error.message.startsWith("The native task") ? "native" : "service"
          : undefined,
        replacement: binding().generation !== before.generation, alert: alert.length > 0,
        stale: alert.some(text => text.includes("no longer idle")),
        checkOnly: await confirmation.getByRole("button", { name: /check/iu }).count() > 0
      }), { cause: error });
    }
    await selected.waitFor({ state: "hidden" });
    await pane.locator('[data-user-msg-id="' + keep.messageId + '"]').waitFor({ state: "visible" });
    await expect.poll(() => editor.innerText()).toBe("Independent unsent Web draft");
    const [rewind, ...duplicates] = submitted.filter(item => item.mutation?.payload.case === "navigateSessionBranch");
    expect(duplicates).toHaveLength(0);
    expect(rewind?.mutation?.preconditions[0]?.expectedGeneration).toBe(BigInt(before.generation));
    const payload = rewind?.mutation?.payload;
    expect(payload).toMatchObject({ case: "navigateSessionBranch", value: { sessionId, rebuildFromHistory: true,
      sourceMessageId: cut.messageId, sourceEventId: cut.eventId } });
    if (payload?.case !== "navigateSessionBranch" || !rewind) throw new Error("Missing original dialogue rewind RPC.");
    expect(payload.value.target).toBeUndefined();
    expect(submitted.some(item => item.mutation?.payload.case === "sendInput" || item.mutation?.payload.case === "executeWorkspaceRewind")).toBe(false);
    expect((await fixture.clients(auth.authKey).operation.getOperation({ operationId: rewind.operationId })).operation).toMatchObject({
      state: OperationState.SUCCEEDED, connectionId: auth.connection?.connectionId
    });
    expect(fixture.providerRequests).toHaveLength(originalRequestCount);
    expect((await historical(cut, binding().generation)).historyForkSource).toBeUndefined();
    expect((await historical(keep, binding().generation)).historyForkSource).toMatchObject(firstModel);
    expect(await readFile(marker, "utf8")).toBe("Original file state\n");
  } finally { await browser?.close(); await fixture.close({ removeRoot: true }); }
});

mountedIt("lists the captured paths in a narrow real Pi message preview before restoring only those files", { timeout: 150_000 },
  () => verifyFileRewind(false));

mountedIt("restores only the captured files of a retained real Pi prompt after native replacement", { timeout: 150_000 },
  () => verifyFileRewind(true));

mountedIt("rewinds a retained real Pi dialogue and all later captured files with one confirmation", { timeout: 180_000 },
  () => verifyFileRewind(true, true));

async function verifyFileRewind(retained: boolean, combined = false): Promise<void> {
  const paths = ["first/report.txt", "second/report.txt", "second/" + "long-name-".repeat(7) + "草稿.txt"];
  const laterPath = "first/only-later.txt";
  let writeChanges: (() => Promise<void>) | undefined;
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!,
    providerResponder: async () => {
      await writeChanges?.();
      return { kind: "text", text: "Captured the requested round." };
    } });
  let browser: Browser | undefined;
  try {
    const manager = await fixture.pair("File rewind manager");
    const workspaceId = "workspace-real-pi";
    for (const dir of ["first", "second"]) await mkdir(join(fixture.workspaceDirectory, dir), { recursive: true });
    const write = async (version: string) => {
      for (const path of paths) await writeFile(join(fixture.workspaceDirectory, path), version + ":" + path);
    };
    const read = () => Promise.all(paths.map(path => readFile(join(fixture.workspaceDirectory, path), "utf8")));
    await write("before");
    expect((await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
      payload: { case: "updatePromptRecommendationSettings", value: create(UpdatePromptRecommendationSettingsMutationSchema, {
        patch: create(PromptRecommendationSettingsPatchSchema, { enabled: false })
      }) }
    }))).state).toBe(OperationState.SUCCEEDED);
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: "pi", targetId: workspaceId, displayName: "Preview captured files",
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effortId: "off"
    })));
    const { store, sessionHost } = fixture.application;
    const binding = store.getSession(sessionId).descriptor.binding;
    const send = async (text: string) => {
      const runId = queueRunIdFrom(await submit(manager.clients.operation, manager.connectionId,
        sendInputMutation(sessionId, BigInt(store.getSession(sessionId).descriptor.binding.generation), text)));
      await waitFor(() => manager.clients.run.getRun({ runId }), result => result.run?.state === RunState.SUCCEEDED, text, 30_000);
      await sessionHost.currentQueueDrain(sessionId);
      const result = await waitFor(() => manager.clients.workspace.listWorkspaceChangeSets({ workspaceId, sessionId }),
        result => result.changeSets.some(row => row.runId === runId && row.completeBaseline), "the run's durable capture");
      return result.changeSets.find(row => row.runId === runId)!;
    };
    await send("Keep this earlier round.");
    const keep = store.findVisibleSessionMessageOrigin({ sessionId, role: "user", includeRetainedContext: false })!;
    writeChanges = () => write("after");
    const captured = await send("Review the original paths.");
    writeChanges = undefined;
    expect(captured.changes.map(change => change.relativePath).sort()).toEqual([...paths].sort());
    const source = store.findVisibleSessionMessageOrigin({ sessionId, role: "user", includeRetainedContext: false })!;
    if (retained) {
      await send("Remove this later message to replace the native session.");
      const temporary = store.findVisibleSessionMessageOrigin({ sessionId, role: "user", includeRetainedContext: false })!;
      expect(temporary.eventId).not.toBe(source.eventId);
      expect((await submit(manager.clients.operation, manager.connectionId,
        deleteSessionMessageMutation(sessionId, temporary.eventId, BigInt(binding.generation)))).state).toBe(OperationState.SUCCEEDED);
      if (combined) writeChanges = async () => {
        await write("latest");
        await writeFile(join(fixture.workspaceDirectory, laterPath), "later only");
      };
      await send(combined ? "Update these files again and create a fourth file." : "Continue in the replacement session without editing files.");
      writeChanges = undefined;
      expect((await manager.clients.session.getSession({ sessionId })).session?.historyRewindAllowed).toBe(true);
    }
    const beforeRestore = store.getSession(sessionId).descriptor.binding;
    if (retained) expect(beforeRestore.generation).toBeGreaterThan(binding.generation);
    else expect(beforeRestore).toEqual(binding);
    if (retained) {
      const current = (await manager.clients.event.getSnapshot({ scope: { kind: { case: "session", value: { sessionId, recentTimelineItems: 200 } } } })).snapshot!;
      expect(current.timeline.find(event => event.eventId === source.eventId)).toMatchObject({
        identity: { sessionId, backendId: "pi", targetId: workspaceId, generation: BigInt(binding.generation), runId: captured.runId },
        payload: { kind: { case: "messageStarted", value: { userInputAccepted: true, turnId: captured.runId } } }
      });
    }
    const providerCalls = fixture.providerRequests.length;
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: "en-US" });
    await routeFixtureDiscovery(context, fixture.baseUrl);
    const page = await context.newPage();
    const submissions: SubmitOperationRequest[] = [];
    page.on("request", request => {
      if (request.url() !== fixture.baseUrl + "/joko.v1.OperationService/SubmitOperation") return;
      const bytes = request.postDataBuffer();
      if (bytes) submissions.push(fromBinary(SubmitOperationRequestSchema, bytes));
    });
    const paired = page.waitForResponse(response => response.url() === fixture.baseUrl + "/joko.v1.ConnectionService/CompletePairing"
      && response.request().method() === "POST");
    await page.goto(fixture.baseUrl + "/#/tasks/" + encodeURIComponent(sessionId));
    await pairMountedNode(page, fixture, "File rewind browser");
    const auth = fromBinary(CompletePairingResponseSchema, await (await paired).body()).result!;
    const pane = page.locator('.session-pane[data-input-session-id="' + sessionId + '"]');
    const editor = pane.locator(".composer-rich-editor__content[contenteditable=true]");
    await editor.fill("Keep the unsent draft");
    const row = pane.locator('[data-user-msg-id="' + source.messageId + '"]');
    const preview = page.locator('[data-message-rewind-preview="true"]');
    const files = preview.getByRole("list", { name: "Captured workspace changes", exact: true });
    const allFiles = preview.getByRole("list", { name: "Files from this message and later turns", exact: true });
    const open = async () => {
      await row.hover();
      await row.locator(".message-action-menu > summary").click();
      await row.getByRole("menuitem", { name: "Rewind from here", exact: true }).click();
      await files.waitFor();
      expect((await files.getByRole("listitem").allTextContents()).sort()).toEqual([...paths].sort());
      expect(await files.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
      if (combined) {
        expect((await allFiles.getByRole("listitem").allTextContents()).sort()).toEqual([...paths, laterPath].sort());
        expect(await allFiles.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
        expect(await preview.getByRole("button", { name: "Restore files only", exact: true }).isDisabled()).toBe(true);
        expect(await preview.getByRole("button", { name: "Rewind dialogue and files", exact: true }).isEnabled()).toBe(true);
      }
    };
    await open();
    await preview.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(submissions.some(item => item.mutation?.payload.case === "executeWorkspaceRewind")).toBe(false);
    expect(submissions.some(item => item.mutation?.payload.case === "navigateSessionBranch")).toBe(false);
    expect(await read()).toEqual(paths.map(path => (combined ? "latest:" : "after:") + path));
    if (combined) expect(await readFile(join(fixture.workspaceDirectory, laterPath), "utf8")).toBe("later only");
    await page.setViewportSize({ width: 390, height: 900 });
    await closeCompactNavigationDrawer(page);
    const closeDetails = page.locator(".inspector-dock-group[data-edge]")
      .getByRole("button", { name: "Close details", exact: true }).first();
    if (await closeDetails.isVisible()) await closeDetails.click();
    await closeDetails.waitFor({ state: "hidden" });
    await open();
    await files.focus();
    expect(await files.evaluate(el => el === document.activeElement)).toBe(true);
    if (process.env.RUNNER_TEMP) {
      const directory = join(process.env.RUNNER_TEMP, "joko-web-evidence", "message-navigation");
      await mkdir(directory, { recursive: true });
      await page.screenshot({ path: join(directory, combined ? "rewind-combined-paths-narrow.png"
        : retained ? "rewind-retained-paths-narrow.png" : "rewind-captured-paths-narrow.png") });
    }
    if (combined) {
      await preview.getByRole("button", { name: "Rewind dialogue and files", exact: true }).click();
      const rewinds = () => submissions.filter(item => item.mutation?.payload.case === "navigateSessionBranch");
      const operation = await waitFor(async () => {
        const request = rewinds()[0];
        return request && store.findOperation(request.operationId);
      }, record => record?.status === "completed" || record?.status === "failed", "the combined rewind receipt", 75_000);
      expect(operation).toMatchObject({ status: "completed" });
      await preview.waitFor({ state: "hidden", timeout: 15_000 });
      await row.waitFor({ state: "hidden" });
      await pane.locator('[data-user-msg-id="' + keep.messageId + '"]').waitFor({ state: "visible" });
      await expect.poll(() => editor.innerText()).toBe("Keep the unsent draft");
      expect(rewinds()).toHaveLength(1);
      const request = rewinds()[0]!, payload = request.mutation!.payload;
      expect(request.mutation!.preconditions[0]?.expectedGeneration).toBe(BigInt(beforeRestore.generation));
      expect(payload).toMatchObject({ case: "navigateSessionBranch", value: { sessionId, sourceMessageId: source.messageId,
        sourceEventId: source.eventId, historyFileRestore: { workspaceId, changeSetId: captured.changeSetId, previewId: expect.stringMatching(/.+/) } } });
      if (payload.case !== "navigateSessionBranch") throw new Error("Missing combined rewind RPC.");
      expect(payload.value.target).toBeUndefined();
      expect(payload.value.rebuildFromHistory).toBeUndefined();
      expect((await fixture.clients(auth.authKey).operation.getOperation({ operationId: request.operationId })).operation).toMatchObject({
        state: OperationState.SUCCEEDED, connectionId: auth.connection?.connectionId
      });
      expect(store.getSession(sessionId).descriptor.binding.generation).toBeGreaterThan(beforeRestore.generation);
      expect(store.findVisibleSessionMessageOrigin({ sessionId, role: "user" })?.eventId).toBe(keep.eventId);
      expect(submissions.some(item => item.mutation?.payload.case === "executeWorkspaceRewind" || item.mutation?.payload.case === "sendInput")).toBe(false);
      expect(await read()).toEqual(paths.map(path => "before:" + path));
      await expect(readFile(join(fixture.workspaceDirectory, laterPath))).rejects.toMatchObject({ code: "ENOENT" });
      expect(fixture.providerRequests).toHaveLength(providerCalls);
      return;
    }
    await preview.getByRole("button", { name: "Restore files only", exact: true }).click();
    const restores = () => submissions.filter(item => item.mutation?.payload.case === "executeWorkspaceRewind");
    try {
      // The service durably journals each verified file before the browser can close the preview.
      const operation = await waitFor(async () => {
        const request = restores()[0];
        return request === undefined ? undefined : store.findOperation(request.operationId);
      }, record => record?.status === "completed" || record?.status === "failed", "the original three-file rewind receipt", 75_000);
      expect(operation).toMatchObject({ status: "completed", response: { workspaceRewind: {
        workspaceId, changeSetId: captured.changeSetId, restoredPaths: expect.arrayContaining(paths), dialogueRewound: false, filesRewound: true
      } } });
      await preview.waitFor({ state: "hidden", timeout: 15_000 });
    }
    catch (error) {
      const operations = await Promise.all(restores().map(async item => {
        const payload = item.mutation?.payload;
        if (payload?.case !== "executeWorkspaceRewind") return undefined;
        const record = store.findOperation(item.operationId);
        const journalFile = createHash("sha256").update(payload.value.previewId).digest("hex") + ".json";
        const journal = await readFile(join(fixture.application.config.dataDirectory, "workspace-snapshots", "rewind-journals", journalFile), "utf8")
          .then(text => JSON.parse(text) as { status: string; updatedAt: number; entries: Array<{ state: string }> }).catch(() => undefined);
        return { status: record?.status, error: record?.error, operationAgeMs: record && Date.now() - record.createdAt,
          journalStatus: journal?.status, journalAgeMs: journal && Date.now() - journal.updatedAt, files: journal?.entries.map(entry => entry.state) };
      }));
      console.info("Narrow file rewind settlement", JSON.stringify({ operations: operations.filter(Boolean),
        preview: await preview.textContent({ timeout: 1_000 }).catch(() => undefined) }));
      throw error;
    }
    expect(await read()).toEqual(paths.map(path => "before:" + path));
    expect(restores().map(item => item.mutation?.payload.value))
      .toMatchObject([{ workspaceId, changeSetId: captured.changeSetId, confirmFileRestore: true, allowDialogueOnly: false }]);
    expect(submissions.some(item => item.mutation?.payload.case === "navigateSessionBranch" || item.mutation?.payload.case === "sendInput")).toBe(false);
    expect(store.getSession(sessionId).descriptor.binding).toEqual(beforeRestore);
    expect(await row.isVisible()).toBe(true);
    expect(await editor.innerText()).toBe("Keep the unsent draft");
    expect(fixture.providerRequests).toHaveLength(providerCalls);
  } finally { await browser?.close(); await fixture.close({ removeRoot: true }); }
}

mountedIt("uses the saved running-message preference with published Pi and preserves a reopened draft's own delivery mode", { timeout: 150_000 }, async () => {
  const fixture = await RealPiSystemFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!, holdProviderResponses: true });
  let browser: Browser | undefined;
  try {
    const manager = await fixture.pair("Delivery preferences manager");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", displayName: "Delivery defaults", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, effortId: "off"
    })));
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const context = await browser.newContext({ viewport: { width: 1760, height: 1000 }, locale: "en-US" });
    await routeFixtureDiscovery(context, fixture.baseUrl);
    const page = await context.newPage(), requests: { id: string; mode: QueueDeliveryMode }[] = [];
    page.on("request", r => {
      if (r.url() !== fixture.baseUrl + "/joko.v1.OperationService/SubmitOperation") return;
      const body = r.postDataBuffer();
      if (!body) return;
      const operation = fromBinary(SubmitOperationRequestSchema, body), payload = operation.mutation?.payload;
      if (payload?.case === "sendInput" && payload.value.sessionId === sessionId) requests.push({ id: operation.operationId, mode: payload.value.deliveryMode });
    });
    const connected = page.waitForResponse(resp => resp.url() === fixture.baseUrl + "/joko.v1.ConnectionService/CompletePairing" && resp.request().method() === "POST");
    await page.goto(fixture.baseUrl + "/#/tasks"); await pairMountedNode(page, fixture, "Delivery settings browser");
    const pairing = fromBinary(CompletePairingResponseSchema, await (await connected).body()).result!;
    const sender = fixture.clients(pairing.authKey);
    const draftKey = JSON.stringify([fixture.application.serverId, pairing.connection!.connectionId, sessionId, "application"]);
    const draftText = "Keep this draft's explicit mode";
    const changeRoute = (hash: string) => page.evaluate(next => { location.hash = next; }, hash);
    const sendModifier = process.platform === "darwin" ? "Meta" : "Control";
    await changeRoute("#/settings/general");
    const preference = page.getByRole("combobox", { name: "Messages sent during a run", exact: true });
    await preference.click(); await page.getByRole("option", { name: "Steer current run", exact: true }).click();
    await expect.poll(() => preference.innerText()).toContain("Steer current run");
    await changeRoute("#/tasks/" + sessionId);
    const editor = page.locator(".composer-rich-editor__content[contenteditable=true]");
    await editor.fill("Start the held native run");
    await page.locator(".composer__send").getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => requests.map(row => row.mode)).toEqual([QueueDeliveryMode.PROMPT]);
    await expect.poll(() => fixture.providerRequests.length, { timeout: 20_000 }).toBeGreaterThan(0);
    const steer = page.locator(".composer__send .send-button").and(page.getByRole("button", { name: "Steer current run", exact: true }));
    await editor.fill("Queue after the held run");
    await steer.waitFor(); await editor.press(`${sendModifier}+Enter`);
    await expect.poll(() => requests.map(row => row.mode)).toEqual([QueueDeliveryMode.PROMPT, QueueDeliveryMode.FOLLOW_UP]);
    await editor.fill(draftText);
    const details = page.locator(".inspector-dock-group[data-edge]");
    await details.getByRole("button", { name: "Close details", exact: true }).click();
    await details.waitFor({ state: "hidden" });
    await page.setViewportSize({ width: 430, height: 900 });
    await closeCompactNavigationDrawer(page);
    const modePicker = page.locator(".composer__mobile-delivery").getByRole("combobox");
    await modePicker.waitFor();
    await steer.hover();
    const sendChoices = page.getByRole("dialog", { name: "Messages sent during a run", exact: true });
    await sendChoices.waitFor();
    await expect.poll(async () => {
      const card = await sendChoices.boundingBox(), picker = await modePicker.boundingBox();
      return card !== null && picker !== null && card.y >= 0 && card.y + card.height <= picker.y;
    }).toBe(true);
    await modePicker.click();
    await page.getByRole("option", { name: "Follow up after completion", exact: true }).click();
    await page.setViewportSize({ width: 1760, height: 1000 });
    const savedDraft = () => page.evaluate(async key => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("joko-ui"); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      try {
        return await new Promise<unknown>((resolve, reject) => {
          const request = db.transaction("drafts").objectStore("drafts").get(key);
          request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
        });
      } finally { db.close(); }
    }, draftKey);
    const expectedDraft = { draft: { text: draftText, deliveryMode: "followUp", editorDocument: {
      type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: draftText }] }]
    } } };
    await expect.poll(savedDraft).toMatchObject(expectedDraft);
    await expect.poll(() => page.locator(".composer__send").ariaSnapshot()).toContain('button "Follow up after completion"');
    await page.reload();
    await expect.poll(savedDraft).toMatchObject(expectedDraft);
    await page.locator(".connection-card .profile-card").filter({ hasText: fixture.baseUrl }).getByRole("button", { name: "Connect", exact: true }).click();
    await expect.poll(() => editor.innerText()).toBe(draftText);
    const queue = page.locator(".composer__send .send-button").and(page.getByRole("button", { name: "Follow up after completion", exact: true }));
    await expect.poll(() => page.locator(".composer__send").ariaSnapshot(), { timeout: 10_000 }).toContain('button "Follow up after completion"');
    await queue.hover();
    const choices = page.getByRole("dialog", { name: "Messages sent during a run", exact: true });
    await choices.getByRole("button", { name: "Use queue as the default", exact: true }).click();
    await choices.getByRole("button", { name: "Use steer as the default", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await queue.click({ modifiers: [sendModifier] });
    await expect.poll(() => requests.map(row => row.mode)).toEqual([QueueDeliveryMode.PROMPT, QueueDeliveryMode.FOLLOW_UP, QueueDeliveryMode.STEER]);
    const expected = requests.map(row => row.mode);
    await expect.poll(async () => (await manager.clients.queue.listQueueItems({ sessionId })).queueItems.map(row => row.deliveryMode)).toEqual(expected);
    for (const { id, mode } of requests) expect((await sender.operation.getOperation({ operationId: id })).operation).toMatchObject({
      state: OperationState.SUCCEEDED, mutation: { payload: { case: "sendInput", value: { sessionId, deliveryMode: mode } } } });
    await changeRoute("#/settings/general");
    await expect.poll(() => preference.innerText()).toContain("Follow up after completion");
  } finally { fixture.releaseProviderResponses(); await browser?.close(); await fixture.close({ removeRoot: true }); }
});

mountedIt("rewinds and edits original real Pi rows, rejects stale edits and stops only the active input selected for editing", { timeout: 180_000 }, async () => {
  let fixture: RealPiSystemFixture | undefined, browser: Browser | undefined, page: Page | undefined;
  let releaseNavigation: (() => void) | undefined;
  let releaseProviderResponse: (() => void) | undefined;
  let releaseStop: (() => void) | undefined;
  let holdNextResponse = false;
  const browserErrors: string[] = [];
  const evidenceDirectory = process.env.RUNNER_TEMP === undefined ? undefined
    : join(process.env.RUNNER_TEMP, "joko-web-evidence", "message-navigation");
  const capture = async (name: string) => {
    if (evidenceDirectory === undefined || page === undefined) return;
    await mkdir(evidenceDirectory, { recursive: true });
    await page.screenshot({ path: join(evidenceDirectory, name), fullPage: true, timeout: 5_000 });
  };
  try {
    fixture = await RealPiSystemFixture.start({ webDirectory: process.env.JOKO_MOUNTED_WEB_DIR!,
      providerResponder: async ({ requestNumber }) => {
        if (holdNextResponse) {
          holdNextResponse = false;
          await new Promise<void>(resolve => { releaseProviderResponse = resolve; });
        }
        return { kind: "text", text: `Message navigation answer ${requestNumber}` };
      } });
    const manager = await fixture.pair("Message navigation manager");
    const preferences = await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
      payload: { case: "updatePromptRecommendationSettings", value: create(UpdatePromptRecommendationSettingsMutationSchema, {
        patch: create(PromptRecommendationSettingsPatchSchema, { enabled: false })
      }) }
    }));
    expect(preferences.state).toBe(OperationState.SUCCEEDED);
    expect(fixture.application.promptPrediction?.state().enabled).toBe(false);
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", displayName: "Original message navigation", providerId: REAL_PI_PROVIDER_ID,
      modelId: REAL_PI_MODEL_ID, effortId: "off"
    })));
    const store = fixture.application.store, host = fixture.application.sessionHost;
    const binding = store.getSession(sessionId).descriptor.binding;
    const send = async (text: string) => {
      const operation = await submit(manager.clients.operation, manager.connectionId,
        sendInputMutation(sessionId, BigInt(binding.generation), text));
      const runId = queueRunIdFrom(operation);
      await waitFor(() => manager.clients.run.getRun({ runId }), response => response.run?.state === RunState.SUCCEEDED,
        `the controlled Pi turn: ${text}`, 30_000);
      const origin = store.findVisibleSessionMessageOrigin({ sessionId, role: "user", includeRetainedContext: false });
      if (origin === undefined) throw new Error("The real Pi turn has no visible original user source.");
      return origin;
    };
    await send("Retain this earlier round.");
    const editedSource = await send("Edit this loaded original input.");
    const owner = await manager.clients.event.getSnapshot({ scope: create(SnapshotScopeSchema, { kind: { case: "owner", value: {} } }) });
    expect(owner.snapshot?.timeline).toEqual([]);

    const deviceName = "Message navigation browser";
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 960 } });
    page.on("pageerror", error => browserErrors.push(error.message));
    page.on("requestfailed", request => {
      if (request.resourceType() === "script") browserErrors.push(new URL(request.url()).pathname + " " + request.failure()?.errorText);
    });
    page.on("response", response => {
      if (response.request().resourceType() === "script" && !response.ok()) browserErrors.push(new URL(response.url()).pathname + " " + response.status());
    });
    const initial = await page.goto(`${fixture.baseUrl}/#/tasks/${encodeURIComponent(sessionId)}`, { waitUntil: "load" });
    expect(initial?.status()).toBe(200);
    const chooser = page.getByRole("region", { name: "Connection method", exact: true });
    const add = chooser.getByRole("button", { name: "Add Joko node", exact: true });
    await add.click();
    expect(await add.getAttribute("aria-pressed")).toBe("true");
    await chooser.getByLabel("Manual configuration", { exact: true }).click();
    const form = chooser.locator("form.pair-form");
    const challenge = (await fixture.anonymous.connection.beginPairing({ deviceDisplayName: deviceName })).challenge!;
    await form.getByLabel("Joko node address").fill(fixture.baseUrl);
    await form.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challengeId));
    await form.getByLabel("Device name").fill(deviceName);
    await form.locator("button[type=submit]").click();
    const pane = page.locator(`.session-pane[data-input-session-id='${sessionId}']`);
    await pane.waitFor({ state: "visible", timeout: 30_000 });
    await selectSystemTheme(page);
    const reload = async () => {
      const loaded = await page!.reload({ waitUntil: "load" });
      expect(loaded?.status()).toBe(200);
      const expires = Date.now() + 30_000;
      const timeLeft = () => Math.max(1, expires - Date.now());
      const saved = chooser.getByRole("button", { name: "Saved nodes", exact: true });
      await saved.click({ timeout: timeLeft() });
      expect(await saved.getAttribute("aria-pressed")).toBe("true");
      const profile = chooser.getByRole("article").filter({ has: page!.getByText(fixture!.baseUrl, { exact: true }) });
      await profile.getByRole("button", { name: "Connect", exact: true }).click({ timeout: timeLeft() });
      await pane.waitFor({ state: "visible", timeout: timeLeft() });
    };
    await reload();
    await setBrowserColorScheme(page, "light", "no-preference");
    const originalNavigate = host.navigateTree.bind(host);
    let holdNextNavigation = false;
    const gate = new Promise<void>(resolve => { releaseNavigation = resolve; });
    const navigation = vi.spyOn(host, "navigateTree").mockImplementation(async (...args) => {
      if (holdNextNavigation) { holdNextNavigation = false; await gate; }
      return originalNavigate(...args);
    });
    const row = (messageId: string) => pane.locator(`[data-user-msg-id='${messageId}']`);
    const composer = pane.locator("[data-composer-editor='true'] .composer-rich-editor__content");
    const editedRow = row(editedSource.messageId);
    await editedRow.hover();
    await editedRow.getByRole("button", { name: "Edit message", exact: true }).click();
    await editedRow.locator("textarea").fill("My revised loaded input.");
    const requestCountBeforeEdit = fixture.providerRequests.length;
    const submitRoute = "**/joko.v1.OperationService/SubmitOperation";
    const receiptRoute = "**/joko.v1.OperationService/GetOperation";
    const submittedEditOperations: string[] = [];
    await page.route(receiptRoute, route => route.abort("failed"));
    await page.route(submitRoute, async route => {
      const bytes = route.request().postDataBuffer();
      if (bytes === null) return route.continue();
      const operation = fromBinary(SubmitOperationRequestSchema, bytes);
      if (operation.mutation?.payload.case !== "sendInput" || operation.mutation.payload.value.messageEdit === undefined) return route.continue();
      submittedEditOperations.push(operation.operationId);
      await route.fetch();
      await route.abort("failed");
    });
    await editedRow.getByRole("button", { name: "Send edited message", exact: true }).click();
    await waitFor(() => Promise.resolve(navigation.mock.calls.length), count => count === 1, "the mounted confirmation's native rewind");
    expect(navigation).toHaveBeenCalledOnce();
    expect(navigation.mock.calls[0]![5].sourceMessage).toEqual({ ...editedSource, requireLatestUser: true });
    const resendOperationId = navigation.mock.calls[0]![5].operationId;
    try { await navigation.mock.results[0]!.value; }
    catch (cause) {
      const diagnostics = store.listDiagnostics({ limit: 12 }).filter(item => item.component.startsWith("native_navigation_") || item.component === "sendInput")
        .map(({ component, code, message }) => ({ component, code, message }));
      throw new Error(`The original native edit did not reach queue admission. ${JSON.stringify(diagnostics)}`, { cause });
    }
    const { item: resend } = await waitFor(async () => {
      const item = store.listQueueItems({ sessionId }).find(item => item.operationId === resendOperationId);
      const control = store.getQueueControl(sessionId);
      return { item, paused: control.paused, interactionLocked: control.interactionLocked,
        providerCallsSinceEdit: fixture!.providerRequests.length - requestCountBeforeEdit };
    }, value => value.item?.state === "completed" || value.item?.state === "failed" || value.item?.state === "cancelled",
      "the edit's original queue item to settle through native Pi", 30_000);
    expect(resend?.state).toBe("completed");
    expect(resend?.body.text).toBe("My revised loaded input.");
    expect(store.getOperation(resendOperationId)).toMatchObject({ kind: "sendInput", status: "completed" });
    expect(store.findVisibleSessionMessageOrigin({ sessionId, eventId: editedSource.eventId })).toBeUndefined();
    expect(store.getSession(sessionId).descriptor.binding).toEqual(binding);
    expect(fixture.providerRequests).toHaveLength(requestCountBeforeEdit + 1);
    expect(JSON.stringify(fixture.providerRequests.at(-1)?.body)).toContain("My revised loaded input.");
    const checkEdit = pane.getByRole("button", { name: "Check edit result", exact: true });
    await checkEdit.waitFor({ state: "visible", timeout: 30_000 });
    await reload();
    await checkEdit.waitFor({ state: "visible", timeout: 30_000 });
    await page.unroute(receiptRoute);
    await checkEdit.click();
    await checkEdit.waitFor({ state: "hidden", timeout: 30_000 });
    expect(submittedEditOperations).toEqual([resendOperationId]);
    expect(fixture.providerRequests).toHaveLength(requestCountBeforeEdit + 1);
    await page.unroute(submitRoute);
    expect(await composer.innerText()).not.toContain("My revised loaded input.");
    await pane.getByText("My revised loaded input.", { exact: true }).waitFor({ state: "visible" });
    await capture("reloaded-row-edited-light.png");

    const rewindSource = await send("Rewind this loaded original input.");
    await reload();
    await setBrowserColorScheme(page, "dark");
    await page.setViewportSize({ width: 430, height: 900 });
    await closeCompactNavigationDrawer(page);
    const closeDetails = page.locator(".inspector-dock-group[data-edge]")
      .getByRole("button", { name: "Close details", exact: true }).first();
    if (await closeDetails.isVisible()) await closeDetails.click();
    await closeDetails.waitFor({ state: "hidden" });
    const rewindRow = row(rewindSource.messageId);
    await rewindRow.hover(); await rewindRow.locator(".message-action-menu > summary").click();
    await rewindRow.getByRole("menuitem", { name: "Rewind from here", exact: true }).click();
    const preview = page.locator('[data-message-rewind-preview="true"]');
    await preview.waitFor({ state: "visible" }); await capture("reloaded-row-rewind-preview-dark-narrow.png");
    await preview.getByRole("button", { name: "Rewind dialogue only", exact: true }).click();
    await preview.waitFor({ state: "hidden", timeout: 30_000 });
    expect(navigation).toHaveBeenCalledTimes(2);
    expect(navigation.mock.calls[1]![5].sourceMessage).toEqual({ ...rewindSource, requireLatestUser: false });
    expect(store.findVisibleSessionMessageOrigin({ sessionId, eventId: rewindSource.eventId })).toBeUndefined();
    await capture("reloaded-row-rewound-dark-narrow.png");

    const delayedText = "Keep this original row if the edit becomes stale.";
    const editedText = "Preserve this attempted edit.";
    const newerText = "New input from the other paired client.";
    const delayedSource = await send(delayedText);
    await page.setViewportSize({ width: 1440, height: 960 }); await setBrowserColorScheme(page, "light");
    await reload();
    const delayedRow = row(delayedSource.messageId);
    await delayedRow.hover(); await delayedRow.getByRole("button", { name: "Edit message", exact: true }).click();
    await delayedRow.locator("textarea").fill(editedText);
    holdNextNavigation = true;
    await delayedRow.getByRole("button", { name: "Send edited message", exact: true }).click();
    await waitFor(() => Promise.resolve(navigation.mock.calls.length), count => count === 3, "the delayed original edit request");
    expect(navigation.mock.calls[2]![5].sourceMessage).toEqual({ ...delayedSource, requireLatestUser: true });
    const staleOperationId = navigation.mock.calls[2]![5].operationId;
    const revisionBeforeNewInput = store.getSession(sessionId).revision;
    const requestsBeforeNewTurn = fixture.providerRequests.length;
    const newerSource = await send(newerText);
    expect(store.getSession(sessionId).descriptor.binding).toEqual(binding);
    const historyMarkers = () => store.listEvents({ sessionId }).filter(event => event.payload.type === "native_session_changed").map(event => event.id);
    const markersAfterNewTurn = historyMarkers(), requestsAfterNewTurn = fixture.providerRequests.length;
    expect(requestsAfterNewTurn - requestsBeforeNewTurn).toBe(1);
    await row(newerSource.messageId).waitFor({ state: "visible", timeout: 30_000 });
    expect(await delayedRow.locator("textarea").isDisabled()).toBe(true);
    const requestsBeforeRelease = fixture.providerRequests.length;
    releaseNavigation!();
    await delayedRow.getByRole("alert").waitFor({ state: "visible", timeout: 30_000 });
    expect(await delayedRow.locator("textarea").inputValue()).toBe(editedText);
    expect(await delayedRow.locator("textarea").isEnabled()).toBe(true);
    for (const source of [delayedSource, newerSource]) {
      expect(store.findVisibleSessionMessageOrigin({ sessionId, eventId: source.eventId })).toEqual(source);
    }
    expect(historyMarkers()).toEqual(markersAfterNewTurn);
    expect(navigation).toHaveBeenCalledTimes(3);
    expect(store.getOperation(staleOperationId).status).toBe("failed");
    expect(store.listQueueItems({ sessionId }).some(item => item.operationId === staleOperationId)).toBe(false);
    const newerTurnBodies = fixture.providerRequests.slice(requestsBeforeNewTurn, requestsAfterNewTurn).map(({ body }) => JSON.stringify(body));
    const extraRequests = fixture.providerRequests.slice(requestsAfterNewTurn).map(({ method, url, body }, index) => {
      const messages: readonly unknown[] = Array.isArray(body["messages"]) ? body["messages"] : [];
      const serialized = JSON.stringify(body);
      return {
        method, url, model: body["model"], beforeEditReleased: requestsAfterNewTurn + index < requestsBeforeRelease,
        roles: messages.map(message => message && typeof message === "object" && "role" in message ? String(message.role) : ""),
        matchesNewerTurnBody: newerTurnBodies.includes(serialized),
        containsDelayedText: serialized.includes(delayedText), containsEditedText: serialized.includes(editedText),
        containsNewerText: serialized.includes(newerText)
      };
    });
    expect(extraRequests, "Provider requests observed after the newer input settled").toEqual([]);
    await capture("delayed-edit-rejected-original-and-new-input-preserved.png");

    holdNextResponse = true;
    const runningSend = await submit(manager.clients.operation, manager.connectionId,
      sendInputMutation(sessionId, BigInt(binding.generation), "Stop this running input so I can edit it."));
    const runningRunId = queueRunIdFrom(runningSend);
    const runningSource = await waitFor(() => Promise.resolve(store.findVisibleSessionMessageOrigin({ sessionId, role: "user", includeRetainedContext: false })),
      origin => {
        const event = origin === undefined ? undefined : store.findEvent(origin.eventId);
        return event !== undefined && event.runId === runningRunId && event.payload.type === "message_complete"
          && event.payload.nativeHistory?.identity?.rewindBefore?.kind === "native_entry";
      }, "the running Pi user message with its native rewind boundary");
    if (runningSource === undefined) throw new Error("The running Pi input has no durable user message.");
    const activeAttemptId = store.getRun(runningRunId).descriptor.activeAttemptId;
    expect(activeAttemptId).toBeDefined();
    const rejected = await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
      payload: { case: "abortRun", value: { runId: runningRunId, messageEdit: {
        sourceMessageId: runningSource.messageId, sourceEventId: runningSource.eventId, attemptId: "retired-attempt"
      } } },
      preconditions: [{ entity: { kind: EntityKind.SESSION, id: sessionId }, expectedGeneration: BigInt(binding.generation) }]
    }));
    expect(rejected.state).toBe(OperationState.FAILED);
    expect(store.getRun(runningRunId).descriptor.state).toBe("running");
    const runningRow = row(runningSource.messageId);
    await runningRow.hover();
    const stopAndEdit = runningRow.getByRole("button", { name: "Stop and edit message" });
    const sendEdit = runningRow.getByRole("button", { name: "Send edited message", exact: true });
    const cancelEdit = runningRow.getByRole("button", { name: "Cancel", exact: true });
    const originalAbort = host.abort.bind(host);
    const stopGate = new Promise<void>(resolve => { releaseStop = resolve; });
    const abort = vi.spyOn(host, "abort").mockImplementationOnce(async (...args) => {
      await stopGate;
      return originalAbort(...args);
    });
    await stopAndEdit.click();
    await runningRow.locator("textarea").fill("An edit during the original stop.");
    expect(await sendEdit.isDisabled()).toBe(true);
    await waitFor(() => Promise.resolve(abort.mock.calls.length), count => count === 1, "the first stop for editing");
    const pendingSend = await submit(manager.clients.operation, manager.connectionId,
      sendInputMutation(sessionId, BigInt(binding.generation), "This independently queued input stays pending."));
    const pendingRunId = queueRunIdFrom(pendingSend);
    const pendingItem = store.findQueueItemByRunId(sessionId, pendingRunId)!;
    expect(pendingItem.state).toBe("accepted");
    releaseStop!();
    await expect(abort.mock.results[0]!.value).rejects.toThrow("Finish or remove pending input");
    expect(store.getRun(runningRunId).descriptor.state).toBe("running");
    expect(store.getQueueItem(pendingItem.id).state).toBe("accepted");
    expect(await runningRow.locator("textarea").inputValue()).toBe("An edit during the original stop.");
    await cancelEdit.click();
    const pendingResult = pendingSend.result?.payload;
    if (pendingResult?.case !== "queueItem") throw new Error("The pending Pi input has no queue receipt.");
    const cancelled = await submit(manager.clients.operation, manager.connectionId, cancelQueuedInputMutation(pendingResult.value));
    expect(cancelled.state).toBe(OperationState.SUCCEEDED);

    const finalStopGate = new Promise<void>(resolve => { releaseStop = resolve; });
    abort.mockImplementationOnce(async (...args) => {
      await finalStopGate;
      return originalAbort(...args);
    });
    await runningRow.hover();
    await stopAndEdit.click();
    const finalEdit = "This draft stays through native history synchronization.";
    await runningRow.locator("textarea").fill(finalEdit);
    expect(await sendEdit.isDisabled()).toBe(true);
    await waitFor(() => Promise.resolve(abort.mock.calls.length), count => count === 2, "the second stop for editing");
    releaseStop!();
    await waitFor(() => manager.clients.run.getRun({ runId: runningRunId }), response => response.run?.state === RunState.ABORTED,
      "the original Run stopped for editing", 15_000);
    expect(abort).toHaveBeenCalledTimes(2);
    expect(abort.mock.calls[1]).toEqual([sessionId, runningRunId, expect.any(Function), expect.objectContaining({
      messageEdit: { ...runningSource, attemptId: activeAttemptId }
    })]);
    const settledEditSource = store.findVisibleSessionMessageOrigin({ sessionId, role: "user", includeRetainedContext: false });
    if (evidenceDirectory !== undefined) await writeFile(join(evidenceDirectory, "stop-editor-sources.json"),
      JSON.stringify({ runningSource, settledEditSource, runningRunId, activeAttemptId }));
    expect(settledEditSource?.messageId).toBe(runningSource.messageId);
    await waitFor(async () => await sendEdit.count() === 1 && await sendEdit.isEnabled(), enabled => enabled,
      "the edit can be confirmed after the original Run stops");
    expect(await runningRow.locator("textarea").inputValue()).toBe(finalEdit);
    await capture("running-input-stopped-for-edit.png");
    const requestsAfterStop = fixture.providerRequests.length;
    await cancelEdit.click();
    expect(navigation).toHaveBeenCalledTimes(3);
    expect(fixture.providerRequests).toHaveLength(requestsAfterStop);
    expect(store.findVisibleSessionMessageOrigin({ sessionId, role: "user", includeRetainedContext: false })?.messageId).toBe(runningSource.messageId);
    abort.mockRestore();
    if (evidenceDirectory !== undefined) await writeFile(join(evidenceDirectory, "message-navigation.json"), JSON.stringify({
      sessionId, editedSource, rewindSource, delayedSource, newerSource, generation: binding.generation,
      resendOperationId, resendRunId: resend?.runId, resendQueueId: resend?.id, resendProviderCalls: 1,
      resendSubmitCalls: submittedEditOperations.length, lostEditReceiptReconciledAfterReload: true,
      revisionBeforeNewInput: revisionBeforeNewInput.toString(), revisionAfterNewInput: store.getSession(sessionId).revision.toString(),
      nativeBranchUnchangedAfterRejection: true, nativeNavigationRequests: navigation.mock.calls.length,
      editOperationId: navigation.mock.calls[2]![5].operationId,
      editOperationState: store.getOperation(navigation.mock.calls[2]![5].operationId).status,
      runningSource, settledEditSource, runningRunId, activeAttemptId, pendingRunId, rejectedAttemptOperationId: rejected.operationId,
      confirmDisabledDuringStop: true, pendingInputPreserved: true, originalRunStopped: true
    }, null, 2));
    navigation.mockRestore();
  } catch (error) {
    if (page !== undefined) console.error("Message navigation browser state", browserErrors, (await page.locator("body").innerText()).slice(0, 6_000));
    await capture("failed.png").catch(() => undefined);
    throw error;
  } finally {
    releaseStop?.(); releaseProviderResponse?.(); releaseNavigation?.();
    await browser?.close(); await fixture?.close({ removeRoot: true });
  }
});
