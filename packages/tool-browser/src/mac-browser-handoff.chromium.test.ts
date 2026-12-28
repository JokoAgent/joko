import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { expect, it, onTestFailed, vi } from "vitest";
import { startMacBrowserHandoff } from "./mac-browser-handoff.js";

it.skipIf(!process.env.JOKO_BROWSER_EXECUTABLE)("attaches to the exact Chromium pipe and leaves managed page navigations and popups on their own profile", async () => {
  const started = Date.now();
  const events: [string, number][] = [];
  const mark = (event: string) => { events.push([event, Date.now() - started]); };
  onTestFailed(() => console.error("Handoff milestones (ms)", events));
  const executable = process.env.JOKO_BROWSER_EXECUTABLE!;
  const profile = await mkdtemp(join(tmpdir(), "joko-browser handoff-"));
  const signal = new AbortController();
  const server = createServer((request, response) => {
    if (request.url && ["/first", "/child", "/after-retirement"].includes(request.url)) mark(request.url);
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
    mark("launch");
    const context = await chromium.launchPersistentContext(profile, { executablePath: executable, headless: true, args: ["--enable-automation"] });
    try {
      const current = context.pages()[0]!;
      const origin = "http://127.0.0.1:" + address.port;
      mark("attach");
      expect(await startMacBrowserHandoff(context, {
        executable, profile, signal: signal.signal, blocked: () => false, allowExternalLinks: true
      }, { appFor: () => "/Applications/Test.app", running: async () => false, open })).toBe(true);
      mark("navigate");
      await current.goto(origin + "/first");
      mark("click");
      const [child] = await Promise.all([current.waitForEvent("popup"), current.getByText("Next").click()]);
      mark("popup");
      await child.waitForURL(origin + "/child");
      expect(await child.title()).toBe("Original");
      expect(open).not.toHaveBeenCalled();
      mark("retire");
      signal.abort();
      await current.goto(origin + "/after-retirement");
      expect(await current.title()).toBe("Original");
    } finally {
      mark("close");
      await context.close();
    }
  } finally {
    mark("cleanup");
    server.close();
    await rm(profile, { recursive: true, force: true });
  }
}, 30_000);
