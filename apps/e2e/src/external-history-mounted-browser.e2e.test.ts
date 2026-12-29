import { resolve } from "node:path";

import { chromium } from "playwright-core";
import { it } from "vitest";

import { withExternalHistoryProductFixture } from "./external-history-product-fixture.js";
import { verifyPartnerImport } from "./partner-import-product.js";
import { pairMountedNode } from "./fixture.js";

const mounted = process.env.JOKO_BROWSER_EXECUTABLE?.trim() && process.env.JOKO_MOUNTED_WEB_DIR?.trim() ? it : it.skip;

mounted("opens the original partner with the chosen portrait, a private review file and a paused routine", { timeout: 120_000 }, async () => {
  const browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
  try {
    await verifyPartnerImport(resolve(process.env.JOKO_MOUNTED_WEB_DIR!), async fixture => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: "en-US" });
      await page.goto(fixture.baseUrl, { waitUntil: "domcontentloaded" });
      await pairMountedNode(page, fixture, "Partner import workstation");
      return page;
    });
  } finally {
    await browser.close();
  }
});

mounted("imports recent histories from an empty Home and limits the project batch to its original directory", { timeout: 120_000 }, async () => {
  await withExternalHistoryProductFixture(resolve(process.env.JOKO_MOUNTED_WEB_DIR!), async (fixture, verifyImports) => {
    const browser = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
      await page.goto(`${fixture.baseUrl}/#/tasks/new?dialogue=pi`, { waitUntil: "domcontentloaded" });
      await pairMountedNode(page, fixture, "Import workstation");
      await verifyImports(page);
    } finally {
      await browser.close();
    }
  });
});
