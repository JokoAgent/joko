import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { expect, it, vi } from "vitest";
import { CODEX_LIKE_PROFILE, PI_LIKE_PROFILE } from "@joko/testkit";
import { DeviceKind, OperationMutationSchema, OperationState } from "@joko/contracts";
import { OrchestratorE2eFixture, pairMountedNode, reconnectSavedMountedNode } from "./fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";

const browserPath = process.env.JOKO_BROWSER_EXECUTABLE, webDirectory = process.env.JOKO_MOUNTED_WEB_DIR;
const mountedIt = browserPath && webDirectory ? it : it.skip;
const execute = promisify(execFile);
mountedIt("cold-confirms an admitted input after the original browser lost its response and preserves the subsequent draft", { timeout: 90_000 }, async () => {
  const fixture = await OrchestratorE2eFixture.start({ webDirectory, profiles: [PI_LIKE_PROFILE] });
  const openBrowser = () => chromium.launchPersistentContext(join(fixture.rootDirectory, "sending-browser"), {
    executablePath: browserPath, headless: true, locale: "en-US", viewport: { width: 1440, height: 900 }
  });
  let context: BrowserContext | undefined, release!: () => void;
  let releaseReads: ReturnType<OrchestratorE2eFixture["suspendPublicClientConnection"]> | undefined;
  const hold = new Promise<void>(resolve => { release = resolve; }), admitted: string[] = [];
  try {
    const manager = await fixture.pair("Task creator");
    const id = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: PI_LIKE_PROFILE.id, targetId: fixture.targetId(), providerId: "vision", modelId: "multimodal", displayName: "Original input task"
    })));
    const host = fixture.application.sessionHost, originalMutation = host.mutate.bind(host);
    const intercept: typeof host.mutate = async input => {
      const result = await originalMutation(input);
      if (input.kind === "sendInput") {
        admitted.push(input.operationId);
        if (admitted.length === 1) await hold;
      }
      return result;
    };
    vi.spyOn(host, "mutate").mockImplementation(intercept);
    context = await openBrowser();
    const page = await context.newPage(), taskUrl = `${fixture.baseUrl}/#/tasks/${encodeURIComponent(id)}`;
    await page.goto(taskUrl); await pairMountedNode(page, fixture, "Sending browser");
    const editor = page.locator(".composer-rich-editor__content[contenteditable=true]");
    await editor.fill("Deliver this input once");
    await page.locator(".composer-add-menu__trigger").click();
    const picker = page.waitForEvent("filechooser");
    await page.getByRole("menuitem", { name: /Attach image or file/u }).click();
    await (await picker).setFiles({ name: "original.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZfekAAAAASUVORK5CYII=", "base64") });
    await editor.press("Enter");
    await expect.poll(() => admitted.length).toBe(1);
    await editor.fill("Keep this newer draft");
    await expect.poll(() => inputDraft(page, id)).toMatchObject({ operationId: admitted[0], digest: expect.stringMatching(/^[0-9a-f]{64}$/u),
      original: "Deliver this input once", file: "original.png", current: "Keep this newer draft" });
    await context.close(); release();
    const owner = fixture.application.store.getOperation(admitted[0]!).connectionId;
    if (!owner || owner === manager.connectionId) throw new Error("Missing original browser connection.");
    releaseReads = fixture.suspendPublicClientConnection(owner, "/joko.v1.OperationService/GetOperation");
    const reads = vi.spyOn(fixture.application.store, "getOperation");
    context = await openBrowser();
    const reopened = await context.newPage(); await reopened.goto(taskUrl);
    const saved = reopened.getByRole("button", { name: "Saved nodes", exact: true });
    const savedProfile = reopened.locator(".connection-card .profile-card").filter({ hasText: fixture.baseUrl }).getByRole("button", { name: "Connect", exact: true });
    await saved.or(savedProfile).or(reopened.locator(".sidebar")).first().waitFor();
    if (await saved.isVisible()) await saved.click();
    if (await savedProfile.isVisible()) await savedProfile.click();
    const check = reopened.getByRole("button", { name: "Check delivery", exact: true }), currentEditor = reopened.locator(".composer-rich-editor__content[contenteditable=true]");
    await check.waitFor(); await expect.poll(() => currentEditor.innerText()).toBe("Keep this newer draft");
    await currentEditor.fill("An independent second input"); await currentEditor.press("Enter");
    await expect.poll(() => admitted.length).toBe(2);
    await currentEditor.fill("A later draft after both inputs");
    await expect.poll(() => inputDraft(reopened, id, admitted[0])).toMatchObject({ operationId: admitted[0], file: "original.png", current: "A later draft after both inputs" });
    expect(releaseReads.blockedRequests).toBeGreaterThan(0);
    releaseReads(); await check.click();
    await expect.poll(() => inputDraft(reopened, id), { timeout: 25_000 }).toEqual({ current: "A later draft after both inputs" });
    await expect.poll(() => currentEditor.innerText()).toBe("A later draft after both inputs");
    expect(reads.mock.calls.some(([operationId]) => operationId === admitted[0])).toBe(true);
    expect(fixture.application.store.listQueueItems({ sessionId: id }).map(row => row.operationId)).toEqual(admitted);
    expect(admitted).toHaveLength(2); expect(new Set(admitted).size).toBe(2);
  } finally { releaseReads?.(); release(); await context?.close(); await fixture.close(); }
});

mountedIt("queues ordinary inputs offline and delivers their original operations after closing and reopening Chromium", { timeout: 120_000 }, async () => {
  const fixture = await OrchestratorE2eFixture.start({ webDirectory, profiles: [PI_LIKE_PROFILE] });
  const openBrowser = () => chromium.launchPersistentContext(join(fixture.rootDirectory, "offline-sending-browser"), {
    executablePath: browserPath, headless: true, locale: "en-US", viewport: { width: 1440, height: 900 }
  });
  let context: BrowserContext | undefined;
  let release: (() => void) | undefined;
  try {
    const manager = await fixture.pair("Offline input task creator");
    const sessionId = sessionIdFrom(await submit(manager.clients.operation, manager.connectionId, createSessionMutation({
      backendId: PI_LIKE_PROFILE.id, targetId: fixture.targetId(), providerId: "vision", modelId: "multimodal", displayName: "Offline input task"
    })));
    context = await openBrowser();
    const page = await context.newPage(), origin = fixture.baseUrl;
    await page.goto(`${origin}/#/tasks/${encodeURIComponent(sessionId)}`);
    const browserName = "Offline sending browser";
    await pairMountedNode(page, fixture, browserName);
    const editor = page.locator(".composer-rich-editor__content[contenteditable=true]");
    await editor.fill("Wait for the connected task to be confirmed");
    await expect.poll(() => page.getByRole("button", { name: "Send", exact: true }).isEnabled()).toBe(true);
    const pair = fixture.application.store.listConnections().filter(connection => connection.state === "active" && connection.name === browserName);
    expect(pair).toHaveLength(1);
    await context.setOffline(true);
    release = fixture.suspendPublicClientConnection(pair[0]!.id);
    await page.locator(".offline-banner").waitFor({ timeout: 20_000 });
    const queuedText = ["First message while offline", "Second message while offline"];
    const operations: string[] = [];
    for (const text of queuedText) {
      await editor.fill(text);
      await page.getByRole("button", { name: "Queue for reconnect", exact: true }).click();
      await expect.poll(() => inputDraft(page, sessionId, undefined, text)).toMatchObject({ operationId: expect.any(String), original: text, current: "" });
      operations.push((await inputDraft(page, sessionId, undefined, text)).operationId!);
      await expect.poll(() => editor.textContent()).toBe("");
    }
    expect(new Set(operations).size).toBe(2);
    expect(fixture.application.store.listQueueItems({ sessionId })).toEqual([]);
    await editor.fill("Untouched newer local draft");
    await expect.poll(() => inputDraft(page, sessionId)).toMatchObject({ current: "Untouched newer local draft" });
    await context.close(); context = undefined;

    release(); release = undefined;
    context = await openBrowser();
    const reopened = await context.newPage();
    await reopened.goto(`${origin}/#/settings`);
    const saved = reopened.getByRole("button", { name: "Saved nodes", exact: true });
    const connect = reopened.locator(".connection-card .profile-card").filter({ hasText: origin }).getByRole("button", { name: "Connect", exact: true });
    await saved.or(connect).or(reopened.locator(".sidebar")).first().waitFor();
    if (await saved.isVisible()) await saved.click();
    if (await connect.isVisible()) await connect.click();
    await expect.poll(() => fixture.application.store.listQueueItems({ sessionId }).map(item => [item.operationId, item.body.text]), { timeout: 25_000 })
      .toEqual(queuedText.map((text, index) => [operations[index], text]));
    for (const operationId of operations) {
      const { operation } = await manager.clients.operation.getOperation({ operationId });
      expect(operation?.mutation?.payload).toMatchObject({ case: "sendInput", value: { sessionId, requireOrdinaryTask: true } });
    }
    await expect.poll(() => inputDraft(reopened, sessionId), { timeout: 15_000 }).toEqual({ current: "Untouched newer local draft" });
    expect(await reopened.locator(".composer-rich-editor__content").count()).toBe(0);
  } finally { release?.(); await context?.close(); await fixture.close(); }
});

mountedIt.each(["archiveTarget", "deleteTarget"] as const)("sends the retained draft to a dialogue on the original backend after %s", { timeout: 90_000 }, async change => {
  const fixture = await OrchestratorE2eFixture.start({ webDirectory, profiles: [CODEX_LIKE_PROFILE, PI_LIKE_PROFILE], distinctBackendWorkspaceIds: true });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const manager = await fixture.pair("Project manager", DeviceKind.WEB), browserName = "Original draft owner";
    const targetId = fixture.targetId(PI_LIKE_PROFILE.id), store = fixture.application.store;
    const project = store.getTarget(targetId);
    await fixture.application.sessionHost.registerTarget({ ...project.descriptor, managed: false }, project.metadata);
    const readForm = async () => (await manager.clients.composerDraft.getComposerDraft({
      newComposer: { serverId: fixture.application.serverId }, includeDraft: true
    })).state;
    browser = await chromium.launch({ executablePath: browserPath, headless: true });
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 900 } });
    await page.goto(`${fixture.baseUrl}/#/tasks/new?target=${encodeURIComponent(targetId)}`);
    await pairMountedNode(page, fixture, browserName);
    const owner = store.listConnections().find(connection => connection.state === "active" && connection.name === browserName)!;
    const source = `Submit this draft once after ${change}`;
    const pane = page.locator(".new-task-page"), editor = pane.locator(".composer-rich-editor__content[contenteditable=true]");
    const location = pane.locator(".new-task-composer__meta > span").first();
    await expect.poll(() => location.textContent(), { timeout: 15_000 }).toBe(project.descriptor.displayName);
    await editor.fill(source);
    await expect.poll(readForm, { timeout: 15_000 }).toMatchObject({ writerDeviceId: owner.deviceId, draft: {
      spans: [{ value: { case: "text", value: source } }]
    } });
    const retired = await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
      payload: change === "archiveTarget" ? { case: "archiveTarget", value: { targetId, archived: true } }
        : { case: "deleteTarget", value: { targetId, deleteManagedWorkspace: false } }
    }));
    expect(retired.state).toBe(OperationState.SUCCEEDED);
    await expect.poll(() => location.textContent(), { timeout: 15_000 }).toBe("Dialogue (not in a project)");
    expect(await editor.textContent()).toBe(source);
    await pane.getByRole("button", { name: "Send", exact: true }).click();
    const timeline = page.locator(".timeline[data-timeline-session-id]");
    await timeline.waitFor({ state: "visible" });
    const sessionId = (await timeline.getAttribute("data-timeline-session-id"))!;
    expect(new URL(page.url()).hash).toContain(`/tasks/${encodeURIComponent(sessionId)}`);
    await expect.poll(() => store.listQueueItems({ sessionId }).map(item => item.body.text), { timeout: 15_000 }).toEqual([source]);
    const [item] = store.listQueueItems({ sessionId });
    expect(store.getOperation(item!.operationId).connectionId).toBe(owner.id);
    const { session } = await manager.clients.session.getSession({ sessionId });
    const original = store.getSession(sessionId).descriptor;
    // The Store uses the new managed target as the dialogue's navigation owner.
    expect(original.targetId).not.toBe(targetId);
    expect(original.projectId).toBe(original.targetId);
    expect(session?.projectId).toBe(original.targetId);
    expect(session).toMatchObject({ backendId: PI_LIKE_PROFILE.id, targetId: original.targetId, nativeBinding: {
      backendId: PI_LIKE_PROFILE.id, opaqueReference: original.binding.opaqueRef, runtimeGeneration: BigInt(original.binding.generation)
    } });
    expect(store.getTarget(original.targetId).descriptor).toMatchObject({ backendId: PI_LIKE_PROFILE.id, managed: true, trusted: false });
    expect(store.listSessions({ includeArchived: true }).map(row => row.descriptor.id)).toEqual([sessionId]);
  } finally { await browser?.close(); await fixture.close(); }
});

mountedIt.each(["project", "dialogue", "linked worktree"] as const)("creates independent queued %s tasks and submits their first messages after reconnecting outside the editor", { timeout: 120_000 }, async kind => {
  const profile = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "input.file", supported: true }] };
  const fixture = await OrchestratorE2eFixture.start({ webDirectory, profiles: [profile] });
  const openBrowser = () => chromium.launchPersistentContext(join(fixture.rootDirectory, "offline-creation-browser"), {
    executablePath: browserPath, headless: true, locale: "en-US", viewport: { width: 1440, height: 900 }
  });
  let context: BrowserContext | undefined, release: (() => void) | undefined;
  try {
    const manager = await fixture.pair("Offline creation inspector"), browserName = "Offline task creator";
    const targetId = fixture.targetId(), route = kind === "dialogue" ? `#/tasks/new?dialogue=${encodeURIComponent(profile.id)}`
      : `#/tasks/new?target=${encodeURIComponent(targetId)}`;
    const linkedBranch = "feature/retained-original", linkedPath = join(fixture.rootDirectory, "existing-worktree");
    if (kind === "linked worktree") {
      const project = fixture.application.store.getTarget(targetId).descriptor;
      await fixture.application.sessionHost.registerTarget({ ...project, managed: false }, { workspaceId: "workspace-main" });
      const git = (...args: string[]) => execute("git", args, { cwd: fixture.workspaceDirectory, windowsHide: true });
      await git("init", "-b", "main");
      await writeFile(join(fixture.workspaceDirectory, "tracked.txt"), "original tracked file\n");
      await git("add", "tracked.txt");
      await git("-c", "user.name=Worktree owner", "-c", "user.email=owner@example.test", "commit", "-m", "original checkout");
      await git("worktree", "add", "-b", linkedBranch, linkedPath);
    }
    context = await openBrowser();
    const page = await context.newPage();
    await page.goto(`${fixture.baseUrl}/${route}`);
    await pairMountedNode(page, fixture, browserName);
    const pane = page.locator(".new-task-page"), editor = pane.locator(".composer-rich-editor__content[contenteditable=true]");
    await editor.waitFor();
    if (kind === "linked worktree") {
      await pane.locator(".new-task-worktree-capsule__trigger").click();
      await page.getByRole("listbox", { name: "Existing worktrees", exact: true }).getByRole("button", { name: /feature\/retained-original/u }).click();
      await pane.locator('[data-worktree-mode="existing"]').waitFor();
    }
    const paired = fixture.application.store.listConnections().filter(connection => connection.state === "active" && connection.name === browserName);
    expect(paired).toHaveLength(1);
    await context.setOffline(true);
    release = fixture.suspendPublicClientConnection(paired[0]!.id);
    await page.locator(".offline-banner").waitFor({ timeout: 20_000 });
    const queue = page.getByRole("button", { name: "Create task on reconnect", exact: true });
    const outbox = page.getByRole("region", { name: "Queued tasks", exact: true });
    const messages = ["First deferred task with an attachment", "Second deferred task", "Cancel this deferred task"];
    for (const [index, message] of messages.entries()) {
      await editor.fill(message);
      if (index === 0) {
        await pane.locator(".composer-add-menu__trigger").click();
        const picker = page.waitForEvent("filechooser");
        await page.getByRole("menuitem", { name: /Attach image or file/u }).click();
        await (await picker).setFiles({ name: "offline-note.txt", mimeType: "text/plain", buffer: Buffer.from("original offline note") });
      }
      await queue.click();
      await outbox.getByText(message, { exact: true }).waitFor();
      await expect.poll(() => editor.textContent()).toBe("");
    }
    await outbox.getByRole("listitem").filter({ hasText: messages[2] }).getByRole("button", { name: "Cancel", exact: true }).click();
    await outbox.getByText("Creation stopped. The first message is available as a draft.", { exact: true }).waitFor();
    const retained = await retainedCreations(page);
    expect(retained.map(item => item.text)).toEqual(messages);
    expect(retained[0]?.file).toBe("offline-note.txt");
    if (kind === "linked worktree") expect(retained.map(item => item.linked)).toEqual(messages.map(() => linkedBranch));
    expect(new Set(retained.flatMap(item => [item.createId, item.firstInputId])).size).toBe(6);
    expect(retained.every(item => !fixture.application.store.findOperation(item.createId)
      && (!item.dialogueTargetId || !fixture.application.store.findOperation(item.dialogueTargetId)))).toBe(true);
    await context.close(); context = undefined;

    release(); release = undefined;
    const host = fixture.application.sessionHost, mutate = host.mutate.bind(host);
    let withheld = 0;
    const observer = vi.spyOn(host, "mutate").mockImplementation(async mutation => {
      const result = await mutate(mutation);
      if (mutation.kind === "createSession" && mutation.operationId === retained[0]!.createId && withheld++ === 0) {
        throw new ConnectError("The original creation response was interrupted.", Code.Unavailable);
      }
      return result;
    });
    context = await openBrowser();
    const reopened = await context.newPage();
    await reopened.goto(`${fixture.baseUrl}/#/settings`);
    await reconnectSavedMountedNode(reopened, fixture.baseUrl);
    for (const row of retained.slice(0, 2)) {
      const readOperation = async () => (await manager.clients.operation.getOperation({ operationId: row.createId }).catch(() => undefined))?.operation;
      await expect.poll(async () => (await readOperation())?.state, { timeout: 25_000 }).toBe(OperationState.SUCCEEDED);
      const operation = (await readOperation())!;
      expect(operation.connectionId).toBe(paired[0]!.id);
      const id = sessionIdFrom(operation);
      const taskTarget = fixture.application.store.getSession(id).descriptor.targetId;
      if (kind === "dialogue") {
        expect(row.dialogueTargetId).toBeDefined();
        expect(fixture.application.store.getTarget(taskTarget).descriptor).toMatchObject({ managed: true, trusted: false });
        expect(fixture.application.store.getOperation(row.dialogueTargetId!)).toMatchObject({ kind: "createTarget", connectionId: paired[0]!.id,
          status: "completed", response: { resultCase: "target", entityId: taskTarget } });
      } else if (kind === "linked worktree") {
        expect(taskTarget).not.toBe(targetId);
        const checkout = fixture.application.store.getTarget(taskTarget).descriptor;
        expect(await realpath(checkout.workspaceRoot)).toBe(await realpath(linkedPath));
        expect((await execute("git", ["branch", "--show-current"], { cwd: checkout.workspaceRoot })).stdout.trim()).toBe(linkedBranch);
      } else expect(taskTarget).toBe(targetId);
      await expect.poll(() => fixture.application.store.listQueueItems({ sessionId: id }).map(item => [item.operationId, item.body.text]), { timeout: 25_000 })
        .toEqual([[row.firstInputId, row.text]]);
      if (row.file) {
        const { operation: input } = await manager.clients.operation.getOperation({ operationId: row.firstInputId });
        const payload = input?.mutation?.payload;
        expect(payload?.case === "sendInput" && payload.value.input?.parts.flatMap(({ content }) =>
          content.case === "file" ? [content.value.sha256Hex] : [])).toEqual([createHash("sha256").update("original offline note").digest("hex")]);
      }
    }
    expect(withheld).toBe(1);
    expect(observer.mock.calls.filter(([mutation]) => mutation.kind === "createSession" && mutation.operationId === retained[0]!.createId)).toHaveLength(1);
    expect(new URL(reopened.url()).hash).toContain("/settings");
    expect(fixture.application.store.findOperation(retained[2]!.createId)).toBeUndefined();
    await reopened.evaluate(value => { location.hash = value; }, route);
    const restore = reopened.getByRole("button", { name: "Restore to draft", exact: true });
    await restore.click();
    await restore.waitFor({ state: "detached" });
    const restoredDraft = () => reopened.evaluate(({ serverId, profileId }) => new Promise<{ text?: string; branch?: string }>((resolve, reject) => {
      const request = indexedDB.open("joko-ui");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result, tx = db.transaction("drafts");
        const read = tx.objectStore("drafts").get(["new-session", serverId, profileId].join("\u0000"));
        tx.oncomplete = () => { db.close(); resolve({ text: read.result?.text, branch: read.result?.worktree?.linked?.branch }); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    }), { serverId: fixture.application.serverId, profileId: paired[0]!.id });
    const expectedDraft = { text: messages[2], ...(kind === "linked worktree" && { branch: linkedBranch }) };
    expect(await restoredDraft()).toMatchObject(expectedDraft);
    await expect.poll(() => reopened.locator(".new-task-page [contenteditable=true]").textContent()).toBe(messages[2]);
    expect(await retainedCreations(reopened)).toEqual([]);
    // Reload the committed form, so an editor-only copy or a delayed blank
    // save behind the restore transaction cannot satisfy the first assertion.
    await reopened.reload();
    await reconnectSavedMountedNode(reopened, fixture.baseUrl);
    await reopened.evaluate(() => { location.hash = "#/tasks/new"; });
    await reopened.locator(".new-task-page .composer-rich-editor__content[contenteditable=true]").waitFor();
    await expect.poll(() => reopened.locator(".new-task-page [contenteditable=true]").textContent()).toBe(messages[2]);
    expect(await restoredDraft()).toMatchObject(expectedDraft);
    expect(await retainedCreations(reopened)).toEqual([]);
    expect(fixture.application.store.findOperation(retained[2]!.createId)).toBeUndefined();
    expect(fixture.application.store.findOperation(retained[2]!.firstInputId)).toBeUndefined();
  } finally { release?.(); await context?.close(); await fixture.close(); }
});

mountedIt.each(["before commit", "after commit"] as const)("recovers creation started online and interrupted %s with its durable first input", { timeout: 120_000 }, async cut => {
  const profile = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "input.file", supported: true }] };
  const fixture = await OrchestratorE2eFixture.start({ webDirectory, profiles: [profile] });
  const openBrowser = () => chromium.launchPersistentContext(join(fixture.rootDirectory, "interrupted-creation-browser"), {
    executablePath: browserPath, headless: true, locale: "en-US", viewport: { width: 1440, height: 900 }
  });
  let context: BrowserContext | undefined, releaseConnection: (() => void) | undefined, releaseReply!: () => void;
  const blockedReply = new Promise<void>(resolve => { releaseReply = resolve; });
  try {
    const manager = await fixture.pair("Interrupted creation observer", DeviceKind.WEB), browserName = "Interrupted task creator";
    const origin = fixture.baseUrl, targetId = fixture.targetId(), route = `#/tasks/new?target=${encodeURIComponent(targetId)}`;
    const formScope = { newComposer: { serverId: fixture.application.serverId } };
    const readPairedForm = async () => (await manager.clients.composerDraft.getComposerDraft({ ...formScope, includeDraft: true })).state;
    const host = fixture.application.sessionHost, mutate = host.mutate.bind(host);
    let interruptedOperation: string | undefined;
    const submitted: string[] = [];
    vi.spyOn(host, "mutate").mockImplementation(async mutation => {
      if (mutation.kind !== "createSession") return mutate(mutation);
      submitted.push(mutation.operationId);
      if (interruptedOperation) return mutate(mutation);
      if (cut === "after commit") await mutate(mutation);
      interruptedOperation = mutation.operationId;
      await blockedReply;
      throw new ConnectError("The original creation request was interrupted.", Code.Unavailable);
    });
    context = await openBrowser();
    const page = await context.newPage();
    await page.goto(`${origin}/${route}`);
    await pairMountedNode(page, fixture, browserName);
    const owner = fixture.application.store.listConnections().find(connection => connection.state === "active" && connection.name === browserName)!;
    const source = "Send this attachment with the original new task", bytes = "original bytes from the online form";
    const pane = page.locator(".new-task-page"), editor = pane.locator(".composer-rich-editor__content[contenteditable=true]");
    await editor.fill(source);
    await pane.locator(".composer-add-menu__trigger").click();
    const picker = page.waitForEvent("filechooser");
    await page.getByRole("menuitem", { name: /Attach image or file/u }).click();
    await (await picker).setFiles({ name: "online-note.txt", mimeType: "text/plain", buffer: Buffer.from(bytes) });
    await expect.poll(readPairedForm, { timeout: 15_000 }).toMatchObject({ writerDeviceId: owner.deviceId, draft: {
      spans: [{ value: { case: "text", value: source } }], files: [{ name: "online-note.txt" }]
    } });
    const published = (await readPairedForm())!;
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect.poll(() => interruptedOperation).toEqual(expect.any(String));
    const [retained] = await retainedCreations(page);
    expect(retained).toMatchObject({ createId: interruptedOperation, firstInputId: expect.any(String), file: "online-note.txt", text: source });
    const queued = retained!;
    expect(queued.firstInputId).not.toBe(queued.createId);
    const before = fixture.application.store.findOperation(queued.createId);
    if (cut === "after commit") expect(before).toMatchObject({ status: "completed", connectionId: owner.id });
    else expect(before).toBeUndefined();
    expect(fixture.application.store.findOperation(queued.firstInputId)).toBeUndefined();
    await context.setOffline(true);
    releaseConnection = fixture.suspendPublicClientConnection(owner.id);
    await page.locator(".offline-banner").waitFor({ timeout: 20_000 });
    await expect.poll(() => editor.textContent()).toBe("");
    const newer = cut === "after commit" ? (await manager.clients.composerDraft.writeComposerDraft({ ...formScope,
      expectedRevision: published.revision, change: { case: "save", value: { spans: [{ value: { case: "text", value: "A newer paired draft" } }] } }
    })).state : undefined;
    await context.close(); context = undefined;
    releaseReply(); releaseConnection(); releaseConnection = undefined;

    context = await openBrowser();
    const reopened = await context.newPage();
    await reopened.goto(`${origin}/#/settings`);
    let reconciledDraft = false;
    reopened.on("response", response => {
      if (response.ok() && response.url().endsWith("/joko.v1.ComposerDraftService/GetComposerDraft")) reconciledDraft = true;
    });
    await reconnectSavedMountedNode(reopened, origin);
    const readCreate = async () => (await manager.clients.operation.getOperation({ operationId: queued.createId }).catch(() => undefined))?.operation;
    await expect.poll(async () => (await readCreate())?.state, { timeout: 25_000 }).toBe(OperationState.SUCCEEDED);
    const created = (await readCreate())!, id = sessionIdFrom(created);
    expect(created.connectionId).toBe(owner.id);
    expect(fixture.application.store.getSession(id).descriptor.targetId).toBe(targetId);
    await expect.poll(() => fixture.application.store.listQueueItems({ sessionId: id }).map(item => [item.operationId, item.body.text]), { timeout: 25_000 })
      .toEqual([[queued.firstInputId, source]]);
    const input = (await manager.clients.operation.getOperation({ operationId: queued.firstInputId })).operation;
    const payload = input?.mutation?.payload;
    expect(input?.connectionId).toBe(owner.id);
    expect(payload?.case === "sendInput" && payload.value.input?.parts.flatMap(({ content }) =>
      content.case === "file" ? [content.value.sha256Hex] : [])).toEqual([createHash("sha256").update(bytes).digest("hex")]);
    expect(submitted).toEqual(cut === "after commit" ? [queued.createId] : [queued.createId, queued.createId]);
    expect(new URL(reopened.url()).hash).toContain("/settings");
    await expect.poll(() => retainedCreations(reopened)).toEqual([]);
    await expect.poll(() => reconciledDraft, { timeout: 15_000 }).toBe(true);
    await expect.poll(() => pendingComposerClear(reopened)).toBe(false);
    if (newer) expect(await readPairedForm()).toMatchObject({ digest: newer.digest, revision: newer.revision, writerDeviceId: newer.writerDeviceId });
    else await expect.poll(readPairedForm).toMatchObject({ digest: "", revision: published.revision + 1n, writerDeviceId: owner.deviceId });

    // The same connected path still opens a task when its initiating form stays active.
    if (cut === "before commit") {
      await reopened.evaluate(value => { location.hash = value; }, route);
      await reopened.locator(".new-task-page .composer-rich-editor__content[contenteditable=true]").fill("Open this connected task");
      await reopened.getByRole("button", { name: "Send", exact: true }).click();
      await expect.poll(() => submitted.length).toBe(3);
      const current = async () => (await manager.clients.operation.getOperation({ operationId: submitted[2]! }).catch(() => undefined))?.operation;
      await expect.poll(async () => (await current())?.state).toBe(OperationState.SUCCEEDED);
      const next = sessionIdFrom((await current())!);
      await expect.poll(() => new URL(reopened.url()).hash).toContain(`/tasks/${encodeURIComponent(next)}`);
      await expect.poll(() => fixture.application.store.listQueueItems({ sessionId: next }).map(item => item.body.text)).toEqual(["Open this connected task"]);
    }
  } finally { releaseReply(); releaseConnection?.(); await context?.close(); await fixture.close(); }
});

function pendingComposerClear(page: Page) {
  return page.evaluate(() => new Promise<boolean>((resolve, reject) => {
    const open = indexedDB.open("joko-ui");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result, transaction = database.transaction("drafts"), request = transaction.objectStore("drafts").getAllKeys();
      transaction.onerror = () => { database.close(); reject(transaction.error); };
      transaction.oncomplete = () => { database.close(); resolve(request.result.some(key => typeof key === "string" && key.endsWith("\u0000paired-clear"))); };
    };
  }));
}

function retainedCreations(page: Page) {
  type RetainedCreation = { createId: string; firstInputId: string; text: string; file?: string; dialogueTargetId?: string; linked?: string };
  return page.evaluate(() => new Promise<readonly RetainedCreation[]>((resolve, reject) => {
    const opening = indexedDB.open("joko-ui");
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result, tx = db.transaction("drafts"), cursor = tx.objectStore("drafts").openCursor();
      const rows: (RetainedCreation & { enqueued: number })[] = [];
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row) return;
        if (String(row.key).startsWith("task-creation-outbox-v1:")) rows.push({ createId: row.value.record.operationId,
          firstInputId: row.value.record.firstInputOperationId, enqueued: row.value.record.enqueuedAt, text: row.value.form.text,
          file: row.value.form.attachments[0]?.name, dialogueTargetId: row.value.record.dialogueTargetOperationId, linked: row.value.record.linkedWorktree?.branch });
        row.continue();
      };
      tx.oncomplete = () => { db.close(); resolve(rows.sort((a, b) => a.enqueued - b.enqueued)); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
  }));
}

function inputDraft(page: Page, id: string, operationId?: string, originalText?: string) {
  return page.evaluate(({ task, operationId, originalText }) => new Promise<{ current?: string; operationId?: string; digest?: string; original?: string; file?: string }>((resolve, reject) => {
    const opening = indexedDB.open("joko-ui");
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result, tx = db.transaction("drafts"), cursor = tx.objectStore("drafts").openCursor();
      const state: { current?: string; operationId?: string; digest?: string; original?: string; file?: string } = {};
      cursor.onsuccess = () => {
        const row = cursor.result; if (!row) return;
        const key = String(row.key);
        if (key.startsWith("input-admission-v1:") && row.value.record?.sessionId === task && (!operationId || row.value.record.operationId === operationId)
          && (originalText === undefined || row.value.draft.text === originalText)) {
          state.operationId = row.value.record.operationId; state.digest = row.value.record.mutationDigest;
          state.original = row.value.draft.text; state.file = row.value.draft.attachments[0]?.name;
        }
        if (row.value?.draft && key.startsWith("[") && JSON.parse(key)[2] === task) state.current = row.value.draft.text;
        row.continue();
      };
      tx.oncomplete = () => { db.close(); resolve(state); }; tx.onerror = () => { db.close(); reject(tx.error); };
    };
  }), { task: id, operationId, originalText });
}
