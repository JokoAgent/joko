import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserToolBridgeProvider } from "./browser-tool-bridge.js";
import { renderBrowserPreview, type BrowserRenderHost } from "./browser-render.js";
import { chromiumPreviewCapture, boundedCapture } from "./browser-render-chromium.js";
import { localDocumentTaskRoot } from "./document-tool-provider.js";
import type { BridgeToolCallContext } from "./mcp-router.js";

const context: BridgeToolCallContext = {
  localProductScope: true, sessionId: "task", targetId: "project", generation: 1, providerGeneration: 1,
  requestIdentity: "a".repeat(64), effectIdentity: "b".repeat(64), requestBodyHash: "sha256:" + "c".repeat(64)
};
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWP4P4Ph/wwGAA0mAy+pQWBxAAAAAElFTkSuQmCC", "base64");
let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "joko-browser-render-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function sample() {
  const capture = vi.fn<BrowserRenderHost["capture"]>(async (_source, shots) => ({
    blockedRequests: 0, fontsReady: true, images: shots.map(() => ({ buffer: png, width: 2, height: 1 }))
  }));
  return { capture, taskRoot: () => root };
}

function run(args: Record<string, unknown>, host: BrowserRenderHost, scope = context, signal?: AbortSignal) {
  return renderBrowserPreview({ action: "render", ...args }, host, scope, () => {}, signal);
}

describe("isolated render snapshots", () => {
  it("uses the current trusted worktree and returns every inline image through call_tool even in extension mode", async () => {
    const host = sample();
    const store = {
      getSession: () => ({ descriptor: {
        id: "task", targetId: "project", backendId: "pi", binding: { generation: 1 }, archived: false,
        worktree: { path: root, state: "active" }
      } }) as never,
      getTarget: () => ({ descriptor: { id: "project", backendId: "pi", trusted: true, workspaceRoot: tmpdir() } }) as never,
      findSetting: () => undefined, findSession: () => undefined
    };
    await mkdir(join(root, "draft"));
    await writeFile(join(root, "draft", "style.css"), "body{background:url(tile.png)}");
    await writeFile(join(root, "draft", "tile.png"), png);
    await writeFile(join(root, "draft", "index.htm"), '<link rel="stylesheet" href="style.css"><script>document.title="Draft"</script>');
    const start = vi.fn();
    const bridge = new BrowserToolBridgeProvider({
      renderer: { ...host, taskRoot: scope => localDocumentTaskRoot(store, scope) },
      browser: { id: "local", generation: 1, start } as never,
      state: { assertSessionAuthority: vi.fn() } as never, artifacts: {} as never, transfers: {} as never,
      activeMode: () => "user-browser"
    });
    const result = await bridge.callTool("call_tool", { name: "browser", args: {
      action: "render", htmlPath: "draft/index.htm", colorScheme: "dark", timeoutMs: 120_000,
      shots: [{ name: "first", outPath: "proof/a.png" }, { colorScheme: "light", selector: "main", outPath: "proof/b.png" }]
    } }, undefined, context);
    expect(result.isError).toBe(false);
    expect(result.content).toHaveLength(3);
    const receipt = JSON.parse((result.content[0] as { text: string }).text);
    expect(receipt).toMatchObject({ ok: true, action: "render", data: {
      shots: [{ index: 0, name: "first", saved: { path: join("proof", "a.png"), relativePath: join("proof", "a.png"), bytes: png.length } }, { index: 1 }]
    } });
    expect(JSON.stringify(receipt)).not.toContain(JSON.stringify(root).slice(1, -1));
    expect(result.content.slice(1)).toEqual([0, 1].map(() => ({ type: "image", data: png.toString("base64"), mimeType: "image/png" })));
    expect(host.capture.mock.calls[0]!.slice(0, 3)).toMatchObject([{ html: expect.stringContaining("data:text/css;base64,") }, [
      { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, colorScheme: "dark" },
      { colorScheme: "light", selector: "main" }
    ], 60_000]);
    expect(await readFile(join(root, "proof/b.png"))).toEqual(png);
    expect(start).not.toHaveBeenCalled();
    expect(() => localDocumentTaskRoot(store, { ...context, generation: 2 })).toThrow(/stale/);
    expect(() => localDocumentTaskRoot({ ...store, getTarget: () => ({ descriptor: {
      id: "project", backendId: "pi", trusted: true, workspaceRoot: root, remoteWorkspace: { hostId: "other" }
    } }) as never }, context)).toThrow(/unavailable/);
  });

  it("rejects misplaced, conflicting or over-budget shots, non-loopback sources and unsafe resources before capture", async () => {
    const host = sample();
    for (const input of [
      {}, { url: "file:///tmp/index.html" }, { url: "https://example.test/" }, { url: "http://127.0.0.1.example.test" },
      { url: "http://alias:secret@localhost" }, { url: "http://127.1" }, { html: "a", htmlPath: "a.html" },
      { html: "a", shots: [{}, {}, {}, {}] }, { html: "a", shots: [], outPath: "a.png" },
      { html: "a", outPath: "a.png", shots: [{}] }, { html: "a", shots: [{ type: "png", outPath: "a.jpeg" }] },
      { html: "a", selector: "body", shots: [{ fullPage: true }] }, { html: "a", waitMs: 10_001 },
      { html: "a", shots: [{ viewport: { width: 3840, height: 2400 }, deviceScaleFactor: 3 }] },
      { html: "a", shots: [{ viewport: { width: 99, height: 100 } }] }, { html: "a", scrollY: 100_001 },
      { html: "a", shots: [{ outPath: "./t.png" }, { outPath: "other/../t.png" }] },
      { html: "a", shots: [{ outPath: "out.png" }, { outPath: "out.png/inner.png" }] },
      { html: "a", outPath: "../other.png" }, { htmlPath: "../index.html" }, { html: '<img src="file:///tmp/other.png">' },
      { html: '<SCRIPT TYPE="module" SRC="lib.js"></script>' }, { html: '<script src="https://example.test"></script>' }
    ]) expect((await run(input, host)).ok, JSON.stringify(input)).toBe(false);
    const { localProductScope: _local, ...remote } = context;
    expect(await run({ html: "a" }, host, remote)).toMatchObject({ ok: false, data: { errorCode: "NO_SESSION_CONTEXT" } });
    expect(host.capture).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  });

  it("rejects links, preflights later collisions, and preserves another writer's changes even with overwrite", async () => {
    const host = sample();
    const path = join(root, "later.png");
    await writeFile(path, "first");
    await symlink(root, join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
    expect((await run({ html: "a", outPath: "alias/file.png" }, host)).ok).toBe(false);
    const args = { html: "a", shots: [{ outPath: "first.png" }, { outPath: "later.png" }] };
    expect(await run(args, host)).toMatchObject({ ok: false, data: { errorCode: "FILE_EXISTS" } });
    expect(host.capture).not.toHaveBeenCalled();
    expect(await readFile(join(root, "first.png")).catch(() => undefined)).toBeUndefined();
    host.capture.mockImplementationOnce(async () => {
      await writeFile(path, "changed during capture");
      return { fontsReady: true, blockedRequests: 0, images: [0, 1].map(() => ({ buffer: png, width: 2, height: 1 })) };
    });
    expect(await run({ ...args, overwrite: true }, host)).toMatchObject({ ok: false, data: {
      errorCode: "PATH_NOT_ALLOWED", savedShots: [{ index: 0, saved: { relativePath: "first.png", bytes: png.length } }]
    } });
    expect(await readFile(path, "utf8")).toBe("changed during capture");
    expect(await run({ html: "a", outPath: "later.png", overwrite: true }, host)).toMatchObject({
      ok: true, data: { shots: [{ saved: { relativePath: "later.png", existingTarget: true } }] }
    });
    expect(await readFile(path)).toEqual(png);
  });

  it("does not commit a partial invalid set, a stale task, or a cancelled render", async () => {
    const host = sample();
    const args = { html: "<b>hello</b>", shots: [{ outPath: "first.png" }, {}] };
    const pair = { blockedRequests: 0, fontsReady: true, images: [0, 1].map(() => ({ buffer: png, width: 2, height: 1 })) };
    host.capture.mockResolvedValueOnce({ ...pair, images: [pair.images[0]!, { buffer: png.subarray(0, 9), width: 1, height: 1 }] });
    expect(await run(args, host)).toMatchObject({ ok: false, data: { errorCode: "BROWSER_SCREENSHOT_INVALID" } });
    let current = root;
    host.capture.mockImplementationOnce(async () => { current = tmpdir(); return pair; });
    expect(await run(args, { ...host, taskRoot: () => current })).toMatchObject({ ok: false, data: { errorCode: "STALE_SCOPE" } });
    const controller = new AbortController();
    host.capture.mockImplementationOnce(async () => { controller.abort(new Error("cancelled")); return pair; });
    await expect(run(args, host, context, controller.signal)).rejects.toThrow("cancelled");
    expect(await readdir(root)).toEqual([]);
  });

  it("keeps all source and output permissions live until publication and never reuses a grant", async () => {
    const host = sample();
    const directory = join(root, "project");
    await mkdir(directory);
    const htmlPath = join(root, "source.xhtml"), resource = join(root, "a.png"), outPath = join(root, "result.png");
    await writeFile(htmlPath, '<img src="a.png">');
    await writeFile(resource, png);
    const seen: string[] = [];
    let revoked = false;
    const scope: BridgeToolCallContext = { ...context, authorizeTaskPath: async request => {
      seen.push(request.path);
      return () => { if (revoked && request.path === resource) throw new Error("Permission withdrawn"); };
    } };
    host.capture.mockImplementationOnce(async () => {
      revoked = true;
      return { fontsReady: true, blockedRequests: 0, images: [{ buffer: png, width: 2, height: 1 }] };
    });
    const isolated = { ...host, taskRoot: () => directory };
    expect((await run({ htmlPath, outPath }, isolated, scope)).ok).toBe(false);
    expect(seen).toEqual([outPath, htmlPath, resource]);
    await expect(readFile(outPath)).rejects.toMatchObject({ code: "ENOENT" });
    revoked = false;
    expect((await run({ htmlPath, outPath }, isolated)).ok).toBe(false);
    expect(await run({ htmlPath, outPath }, isolated, scope)).toMatchObject({
      ok: true, data: { shots: [{ saved: { path: "result.png", outsideTask: true } }] }
    });
    expect(seen).toEqual([outPath, htmlPath, resource, outPath, htmlPath, resource]);
    expect(await readFile(outPath)).toEqual(png);
  });

  it("fits three screenshots in the inline envelope without shrinking the published original", async () => {
    const source = await sharp(randomBytes(210 * 210 * 3), { raw: { width: 210, height: 210, channels: 3 } }).png().toBuffer();
    expect(source.length).toBeLessThan(140_000);
    expect(source.length).toBeGreaterThan(131_072);
    const host = sample();
    host.capture.mockResolvedValueOnce({
      fontsReady: true, blockedRequests: 0,
      images: [0, 1, 2].map(() => ({ buffer: source, width: 210, height: 210 }))
    });
    const result = await run({ html: "a", shots: [{ outPath: "a.png" }, {}, {}] }, host);
    if (!result.ok) throw new Error(result.data.message);
    const content = [{ type: "text", text: JSON.stringify(result.data) }, ...result.images];
    expect(content).toHaveLength(4);
    expect(Buffer.byteLength(JSON.stringify({ content, isError: false }))).toBeLessThanOrEqual(512 * 1024);
    expect((await readFile(join(root, "a.png"))).equals(source)).toBe(true);
    for (const [index, image] of result.images.entries()) expect(result.data.shots[index]).toMatchObject({
      mimeType: image.mimeType, bytes: Buffer.byteLength(image.data, "base64"), originalBytes: source.length
    });
  });

  it("budgets fractional scales on both axes including the first viewport and tall pages", () => {
    for (const scale of [1, 1.1, 1.75, 2.75, 3]) {
      const { clip, truncated } = boundedCapture({ x: -1, y: 1, width: 80_000, height: 40_000 }, scale, 1200);
      expect(truncated).toBe(true);
      expect(clip.x).toBe(0);
      expect(clip.height).toBeGreaterThanOrEqual(1200);
      expect(Math.ceil(clip.width * scale) * Math.ceil(clip.height * scale)).toBeLessThanOrEqual(32_000_000);
    }
    expect(boundedCapture({ x: 0, y: 0, width: 160, height: 19_000 }, 1, 800).clip.height).toBe(16_000);
  });
});

const executable = process.env.JOKO_BROWSER_EXECUTABLE;
const realHost = (): BrowserRenderHost => ({ taskRoot: () => root, capture: chromiumPreviewCapture(executable!) });

async function pixel(bytes: Buffer) {
  const values = await sharp(bytes).removeAlpha().extract({ left: 10, top: 10, width: 1, height: 1 }).raw().toBuffer();
  return [...values];
}
async function listen(server: ReturnType<typeof createServer>) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("Missing test listener.");
  return "http://127.0.0.1:" + bound.port;
}

describe.runIf(Boolean(executable))("real isolated Chromium render", () => {
  it("measures element and scrolling pixels, switches emulation, and clips long pages in the original document", async () => {
    await writeFile(join(root, "colors.css"), [
      "body{margin:0;height:17000px;background:rgb(10,55,99)}",
      "main{height:80px;width:50vw;background:rgb(190,20,30)}",
      "@media(prefers-color-scheme:dark){main{background:rgb(20,30,190)}}"
    ].join(""));
    await writeFile(join(root, "demo.html"), '<!doctype html><link rel="stylesheet" href="colors.css">' +
      '<main></main><main></main><script>window.addEventListener("resize",()=>{document.body.dataset.resized="yes"})</script>');
    const result = await run({
      htmlPath: "demo.html", viewport: { width: 240, height: 180 }, colorScheme: "light",
      shots: [
        { name: "dark", selector: "main", colorScheme: "dark", deviceScaleFactor: 2, outPath: "original.png" },
        { name: "scroll", scrollY: 400, type: "jpeg", waitMs: 50, outPath: "below.jpeg" },
        { name: "long", viewport: { width: 150, height: 110 }, fullPage: true }
      ]
    }, realHost());
    expect(result).toMatchObject({ ok: true, data: { fontsReady: true, shots: [
      { index: 0, name: "dark", width: 240, height: 160, deviceScaleFactor: 2 },
      { index: 1, name: "scroll", width: 240, height: 180, mimeType: "image/jpeg" },
      { index: 2, name: "long", width: 150, height: 16_000, truncated: true, contentSize: { height: 17_000 } }
    ], warning: expect.stringContaining("scrollY") } });
    if (!result.ok) throw new Error(result.data.message);
    const images = result.images.map(image => Buffer.from(image.data, "base64"));
    expect(await pixel(images[0]!)).toEqual([20, 30, 190]);
    const scrolled = await pixel(images[1]!);
    expect(scrolled.every((component, index) => Math.abs(component - [10, 55, 99][index]!) <= 3)).toBe(true);
    expect(await pixel(images[2]!)).toEqual([190, 20, 30]);
    expect(await readFile(join(root, "original.png"))).toEqual(images[0]);
    expect(await readFile(join(root, "below.jpeg"))).toEqual(images[1]);
  }, 45_000);

  it("runs inline and same-origin scripts but never loads other origins, redirects, cookies or new windows", async () => {
    let foreign = 0;
    const foreignServer = createServer((_request, reply) => { foreign++; reply.end("not a preview"); });
    const outside = await listen(foreignServer);
    const requests: string[] = [];
    const cookies: string[] = [];
    const server = createServer((request, reply) => {
      requests.push(request.url!);
      if (request.headers.cookie) cookies.push(request.headers.cookie);
      if (request.url === "/redirect") { reply.writeHead(302, { Location: outside + "/redirected" }); reply.end(); return; }
      if (request.url === "/draft.js") {
        reply.writeHead(200, { "Content-Type": "application/javascript" });
        reply.end('document.body.style.background="rgb(31,81,151)";window.open("/popup")');
        return;
      }
      reply.writeHead(200, { "Content-Type": "text/html" });
      reply.end('<body style="margin:0"><script src="/draft.js"></script><img style="position:absolute;top:80px" src="/redirect"><img style="position:absolute;top:80px" src="' + outside + '/foreign">');
    });
    try {
      const url = await listen(server);
      const html = '<link rel="icon" href="data:,"><body style="margin:0"><script>document.body.style.background="rgb(114,52,18)"</script><img style="position:absolute;top:80px" src="' + url + '/inline">';
      const offline = await run({ html }, realHost());
      expect(offline).toMatchObject({ ok: true, data: { blockedRequests: 1 } });
      if (!offline.ok) throw new Error(offline.data.message);
      expect(await pixel(Buffer.from(offline.images[0]!.data, "base64"))).toEqual([114, 52, 18]);
      expect(requests).toEqual([]);
      const online = await run({ url: url + "/draft", waitMs: 100 }, realHost());
      expect(online).toMatchObject({ ok: true, data: { blockedRequests: expect.any(Number) } });
      if (!online.ok) throw new Error(online.data.message);
      expect(online.data.blockedRequests).toBeGreaterThanOrEqual(2);
      expect(await pixel(Buffer.from(online.images[0]!.data, "base64"))).toEqual([31, 81, 151]);
      expect(requests).toEqual(expect.arrayContaining(["/draft", "/draft.js", "/redirect"]));
      expect(requests).not.toContain("/popup");
      expect(cookies).toEqual([]);
      expect(foreign).toBe(0);
    } finally { server.closeAllConnections(); foreignServer.closeAllConnections(); server.close(); foreignServer.close(); }
  }, 75_000);

  it("stops a timed-out sequence without publishing, then starts clean after a missing selector", async () => {
    const host = realHost();
    const timeout = await run({ html: "<h1>Draft</h1>", waitMs: 8000, timeoutMs: 1000, outPath: "late.png" }, host);
    expect(timeout).toMatchObject({ ok: false, data: { errorCode: "BROWSER_RENDER_TIMEOUT" } });
    const missing = await run({ html: "<h1>Visible</h1>", shots: [{ outPath: "first.png" }, { selector: ".absent" }] }, host);
    expect(missing).toMatchObject({ ok: false, data: { errorCode: "BROWSER_RENDER_FAILED" } });
    expect(await readdir(root)).toEqual([]);
    const current = await run({ html: "<h1>Fresh</h1>", selector: "h1" }, host);
    expect(current.ok).toBe(true);
  }, 75_000);
});
