import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { expect, it, vi } from "vitest";
import { startMacBrowserHandoff } from "./mac-browser-handoff.js";

it.skipIf(!process.env.JOKO_BROWSER_EXECUTABLE)("attaches to the exact Chromium pipe and leaves managed page navigations and popups on their own profile", async () => {
  const executable = process.env.JOKO_BROWSER_EXECUTABLE!;
  const profile = await mkdtemp(join(tmpdir(), "joko-browser handoff-"));
  const signal = new AbortController();
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end('<title>Original</title><a target="_blank" rel="opener" href="/child">Next</a>');
  });
  const open = vi.fn(async () => {});
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser test address");
    const context = await chromium.launchPersistentContext(profile, { executablePath: executable, headless: true, args: ["--enable-automation"] });
    try {
      const current = context.pages()[0]!;
      const origin = "http://127.0.0.1:" + address.port;
      expect(await startMacBrowserHandoff(context, {
        executable, profile, signal: signal.signal, blocked: () => false, allowExternalLinks: true
      }, { appFor: () => "/Applications/Test.app", running: async () => false, open })).toBe(true);
      await current.goto(origin + "/first");
      const [child] = await Promise.all([current.waitForEvent("popup"), current.getByText("Next").click()]);
      await child.waitForURL(origin + "/child");
      expect(await child.title()).toBe("Original");
      expect(open).not.toHaveBeenCalled();
      signal.abort();
      await current.goto(origin + "/after-retirement");
      expect(await current.title()).toBe("Original");
    } finally { await context.close(); }
  } finally {
    server.close();
    await rm(profile, { recursive: true, force: true });
  }
}, 30_000);
