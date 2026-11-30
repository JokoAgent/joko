import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { PI_LIKE_PROFILE } from "@joko/testkit";
import { OrchestratorE2eFixture } from "./fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";

const browserPath = process.env.JOKO_BROWSER_EXECUTABLE, webDirectory = process.env.JOKO_MOUNTED_WEB_DIR;
const mountedIt = browserPath && webDirectory ? it : it.skip;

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
