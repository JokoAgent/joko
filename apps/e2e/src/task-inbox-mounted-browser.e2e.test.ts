import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { expect, it, vi } from "vitest";
import { PI_LIKE_PROFILE } from "@joko/testkit";
import { OrchestratorE2eFixture, pairMountedNode } from "./fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";

const browserPath = process.env.JOKO_BROWSER_EXECUTABLE, webDirectory = process.env.JOKO_MOUNTED_WEB_DIR;
const mountedIt = browserPath && webDirectory ? it : it.skip;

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
        if (key.startsWith("[") && JSON.parse(key)[2] === task && row.value?.draft) {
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
