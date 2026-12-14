import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { chromium, type Browser } from "playwright-core";
import { expect, it } from "vitest";

import { RealPiSystemFixture } from "./real-pi-fixture.js";

const mounted = process.env.JOKO_BROWSER_EXECUTABLE?.trim() && process.env.JOKO_MOUNTED_WEB_DIR?.trim() ? it : it.skip;

mounted("imports the three newest eligible histories from an empty Home and opens the exact completed batch", { timeout: 120_000 }, async () => {
  const root = await realpath(await mkdtemp(join(homedir(), "joko-history-home-e2e-")));
  let fixture: RealPiSystemFixture | undefined;
  let browser: Browser | undefined;
  try {
    fixture = await RealPiSystemFixture.start({ rootDirectory: root, webDirectory: resolve(process.env.JOKO_MOUNTED_WEB_DIR!),
      workspaceTrusted: true, agentImportSources: { home: root, environment: {} } });
    const sources = join(root, ".pi", "agent", "sessions");
    await mkdir(sources, { recursive: true });
    const bytesByPath = new Map<string, string>();
    for (const index of [1, 2, 3, 4]) {
      const id = `home-${index}`;
      const modified = new Date(Date.UTC(2026, 11, 12, 12, index));
      const timestamp = modified.toISOString();
      const bytes = [JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: fixture.workspaceDirectory }),
        JSON.stringify({ type: "message", id: "original-user", parentId: null, timestamp, message: {
          role: "user", content: `History from project task ${index}`, timestamp: modified.getTime()
        } })].join("\n") + "\n";
      const path = join(sources, `${id}.jsonl`);
      await writeFile(path, bytes);
      await utimes(path, modified, modified);
      bytesByPath.set(path, bytes);
    }
    const challenge = (await fixture.anonymous.connection.beginPairing({ deviceDisplayName: "Import workstation" })).challenge!;
    browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
    await page.goto(`${fixture.baseUrl}/#/tasks/new?dialogue=pi`, { waitUntil: "domcontentloaded" });
    await page.locator(".connection-tabs > button").nth(2).click();
    await page.locator("details.device-authorization__manual > summary").click();
    await page.getByLabel("Joko node address").fill(fixture.baseUrl);
    await page.getByLabel("Pairing code").fill(fixture.pairingCode(challenge.challengeId));
    await page.getByLabel("Device name").fill("Import workstation");
    await page.locator("form.pair-form button[type=submit]").click();

    const card = page.getByRole("region", { name: "Import existing tasks" });
    await card.getByRole("button", { name: "Import 3 recent tasks", exact: true }).waitFor();
    expect(await card.locator("li strong").allTextContents()).toEqual([4, 3, 2].map(index => `History from project task ${index}`));
    expect(fixture.application.store.listSessions()).toHaveLength(0);
    await card.getByRole("button", { name: "Import 3 recent tasks", exact: true }).click();
    await page.waitForURL(/#\/settings\/import\?job=[a-z0-9-]+/u);
    const panel = page.getByTestId("external-import-job");
    await panel.getByText("Import finished: 3 ready · 0 need folder · 0 failed", { exact: true }).waitFor();
    const imported = panel.getByTestId("external-import-item-pi:home-4");
    await imported.getByRole("button", { name: "Open task", exact: true }).click();
    await page.getByText("History from project task 4", { exact: true }).last().waitFor();
    expect(fixture.application.store.listSessions()).toHaveLength(3);
    expect(fixture.providerRequests).toHaveLength(0);
    for (const [path, original] of bytesByPath) expect(await readFile(path, "utf8")).toBe(original);
  } finally {
    try { await browser?.close(); }
    finally {
      try { await fixture?.close(); }
      finally { await rm(root, { recursive: true, force: true }); }
    }
  }
});
