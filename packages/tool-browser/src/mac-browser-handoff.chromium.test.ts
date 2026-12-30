import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext } from "playwright-core";
import { expect, it, onTestFailed, vi } from "vitest";
import { startMacBrowserHandoff } from "./mac-browser-handoff.js";

it.skipIf(!process.env.JOKO_BROWSER_EXECUTABLE)("delivers a fresh external link to a second isolated Chromium profile without loading it in the managed one", async () => {
  const executable = process.env.JOKO_BROWSER_EXECUTABLE!;
  const root = await mkdtemp(join(tmpdir(), "joko-browser external-"));
  const profile = join(root, "managed");
  const signal = new AbortController();
  const deliveries: string[] = [];
  const server = createServer((request, response) => {
    if (request.url === "/destination") deliveries.push(request.headers.cookie ?? "");
    response.setHeader("Content-Type", "text/html");
    response.end("<title>Original link</title><p id='section'>External destination</p>");
  });
  const contexts: BrowserContext[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser test address");
    const origin = "http://127.0.0.1:" + address.port;
    const destination = origin + "/destination#section";
    const launch = async (directory: string, marker: string) => {
      const context = await chromium.launchPersistentContext(directory, { executablePath: executable, headless: true, args: ["--enable-automation"] });
      contexts.push(context);
      await context.addCookies([{ name: "profile", value: marker, url: origin }]);
      return context;
    };
    const managed = await launch(profile, "managed");
    const recipient = await launch(join(root, "recipient"), "recipient");
    const original = managed.pages()[0]!;
    const other = recipient.pages()[0]!;
    let controlled = false;
    await original.goto(origin + "/task");
    const app = "/Applications/Test.app";
    const open = vi.fn(async (_app: string, url?: string) => {
      if (url !== destination) throw new Error("Unexpected destination");
      await other.goto(url);
    });
    expect(await startMacBrowserHandoff(managed, {
      executable, profile, signal: signal.signal, blocked: () => controlled, allowExternalLinks: true
    }, { appFor: () => app, running: async () => false, open })).toBe(true);
    const pipe = await managed.browser()!.newBrowserCDPSession();
    const { targetId } = await pipe.send("Target.createTarget", { url: destination });
    await expect.poll(() => deliveries, { timeout: 8_000 }).toEqual(["profile=recipient"]);
    await expect.poll(async () => (await pipe.send("Target.getTargets")).targetInfos.some(info => info.targetId === targetId),
      { timeout: 5_000 }).toBe(false);
    expect(open).toHaveBeenCalledExactlyOnceWith(app, destination);
    expect(other.url()).toBe(destination);
    expect(await other.title()).toBe("Original link");
    expect(original.url()).toBe(origin + "/task");
    expect(deliveries).toEqual(["profile=recipient"]);

    controlled = true;
    const [page] = await Promise.all([
      managed.waitForEvent("page", { timeout: 5_000 }),
      pipe.send("Target.createTarget", { url: destination })
    ]);
    await page.waitForURL(destination, { timeout: 5_000 });
    expect(await page.title()).toBe("Original link");
    expect(deliveries).toEqual(["profile=recipient", "profile=managed"]);
    expect(open).toHaveBeenCalledOnce();
    await pipe.detach();
  } finally {
    signal.abort();
    await Promise.all(contexts.map(context => context.close()));
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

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
