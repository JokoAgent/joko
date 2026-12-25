import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { mkdtemp } from "../test-paths.js";
import { inspectUserBrowserProcesses } from "./user-browser-launcher.js";

it.runIf(process.env.JOKO_VERIFY_BROWSER_PROCESS_QUERY === "1")(
  "distinguishes the installed Chrome main process and an isolated profile using the native process query",
  { timeout: 45_000 }, async () => {
    const executablePath = process.env.JOKO_INSTALLED_CHROME;
    if (!executablePath) throw new Error("Missing the installed Chrome executable.");
    const root = await mkdtemp(join(tmpdir(), "joko-browser-process-"));
    const userDataDir = join(root, "first profile");
    const browser = { executablePath, userDataDir, kind: "chrome" as const };
    try {
      const context = await chromium.launchPersistentContext(userDataDir, {
        executablePath, headless: true, timeout: 20_000
      });
      try {
        expect(context.pages().length).toBeGreaterThan(0);
        const first = await inspectUserBrowserProcesses(browser);
        expect(first.running).toBe(true);
        if (process.platform === "darwin") expect(first.hasVisibleWindow).toBe(false);
        const other = await inspectUserBrowserProcesses({ ...browser, userDataDir: join(root, "other profile") });
        expect(other).toMatchObject({ running: false, customProfileRunning: true });
      } finally { await context.close(); }
    } finally { await rm(root, { force: true, recursive: true, maxRetries: 3 }); }
  }
);
