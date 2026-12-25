import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BrowserProvider } from "./provider.js";
import { browserScrollReceipt, resolveBrowserScroll } from "./scroll.js";

it("normalizes the signed distance, rounds both axes and rejects ambiguous or empty scrolls", () => {
  expect(resolveBrowserScroll({})).toEqual({ direction: "down", pixels: 600, deltaX: 0, deltaY: 600 });
  expect(resolveBrowserScroll({ direction: "up", pixels: 20_000 })).toMatchObject({ deltaX: 0, deltaY: -20_000 });
  expect(resolveBrowserScroll({ direction: "right", ref: "r1" })).toMatchObject({ deltaX: 600, deltaY: 0, ref: "r1" });
  expect(resolveBrowserScroll({ deltaX: -11.9, deltaY: -12.1 })).toEqual({ direction: "up", pixels: 12, deltaX: -12, deltaY: -12 });
  for (const invalid of [{ deltaX: Infinity }, { deltaY: NaN }, { direction: "north" }, { pixels: 1.1 }, { pixels: -5 },
    { deltaX: 2, pixels: 8 }, { deltaX: 20_001 }, { deltaY: -0.3 }, { selector: "" }, { ref: " " }]) {
    expect(() => resolveBrowserScroll(invalid)).toThrow(/scroll/i);
  }
  expect(browserScrollReceipt(resolveBrowserScroll({}), { target: "untrusted", scroll: { movedX: NaN, movedY: "100", x: Infinity, note: "hidden" } }))
    .toEqual({ direction: "down", deltaX: 0, deltaY: 600 });
});

it.skipIf(!process.env.JOKO_BROWSER_EXECUTABLE)("scrolls the page, referenced panels and shadow regions and reports physical edges in Chromium", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-browser-scroll-"));
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><style>
      body {margin:0} section {width:160px;height:120px;overflow:auto} main {width:720px;height:1000px}
      #reversed {display:flex;flex-direction:column-reverse} #reversed main {flex:none}
    </style>` + (req.url === "/panel"
      ? '<section style="position:fixed;inset:0;margin:auto"><main></main></section>'
      : `<section><main><button>Rows</button></main></section>
         <section id="rtl" dir="rtl"><main></main></section>
         <section id="reversed"><main></main></section>
         <section id="shadow"><template shadowrootmode="open"><div id="child" style="height:600px"></div></template></section>
         <div style="height:4000px"></div>`));
  });
  const provider = new BrowserProvider({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, targetMode: "sidebar",
    profileDirectories: { sidebar: join(root, "sidebar"), external: join(root, "external") }, downloadDirectory: join(root, "downloads"), uploadRoots: [] });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser test address.");
    const url = `http://127.0.0.1:${address.port}`;
    await provider.start();
    const lease = provider.acquireAgentLease("scroll");
    const page = await provider.createPage(lease, url + "/");
    expect(await provider.readPageText(page.id, lease, { selector: "button", offset: 1, maxChars: 2 }))
      .toMatchObject({ ok: true, found: true, text: "ow", length: 4 });
    expect(await provider.extract(page.id, lease, { from: "section", fields: { title: "button" }, multiple: true, limit: 2 }))
      .toMatchObject({ count: 2, records: [{ title: "Rows" }, { title: null }] });
    const snapshot = await provider.snapshot(page.id, lease, { interactive: true });
    expect(snapshot.aria).toContain('button "Rows" [ref=r1]');
    const scroll = (input: Record<string, unknown>) => provider.scrollPage(page.id, lease, input);
    expect(await scroll({ ref: "r1", deltaX: 40, deltaY: 22 })).toMatchObject({ target: "element", scrolled: true,
      scroll: { movedX: 40, movedY: 22, atLeft: false, atTop: false } });
    expect(await scroll({ selector: "#rtl", direction: "left", pixels: 20000 })).toMatchObject({ target: "element", scrolled: true,
      scroll: { atLeft: true, atRight: false } });
    expect(await scroll({ selector: "#rtl", direction: "left" })).toMatchObject({ scrolled: false, scroll: { movedX: 0, atLeft: true } });
    expect(await scroll({ selector: "#reversed", direction: "up", pixels: 20000 })).toMatchObject({ scroll: { atTop: true, atBottom: false } });
    expect(await scroll({ selector: "#child", pixels: 30 })).toMatchObject({ target: "element", scroll: { movedY: 30 } });
    expect(await scroll({})).toMatchObject({ target: "page", scrolled: true, scroll: { y: 600, movedY: 600 } });
    await expect(scroll({ ref: "r99" })).rejects.toThrow(/stale|unknown/);
    await expect(provider.scrollPage(page.id, lease, { selector: "#missing" }, 250)).rejects.toThrow(/timed out|timeout/i);
    const panel = await provider.createPage(lease, url + "/panel");
    expect(await provider.scrollPage(panel.id, lease, {})).toMatchObject({ target: "element", scrolled: true, scroll: { movedY: 600 } });
  } finally {
    await provider.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
