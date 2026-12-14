import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { expect, it, vi } from "vitest";
import { PI_LIKE_PROFILE } from "@joko/testkit";
import { OrchestratorE2eFixture, pairMountedNode } from "./fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";

const browserPath = process.env.JOKO_BROWSER_EXECUTABLE, webDirectory = process.env.JOKO_MOUNTED_WEB_DIR;
const mountedIt = browserPath && webDirectory ? it : it.skip;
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
    await editor.waitFor();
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
    await expect.poll(() => inputDraft(reopened, sessionId), { timeout: 15_000 }).toEqual({ current: "Untouched newer local draft" });
    expect(await reopened.locator(".composer-rich-editor__content").count()).toBe(0);
  } finally { release?.(); await context?.close(); await fixture.close(); }
});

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
