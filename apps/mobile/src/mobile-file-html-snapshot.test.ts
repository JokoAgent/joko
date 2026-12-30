import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { ExtensionCardServicePollShortcutPreviewResponseSchema, ExtensionCardServiceReadShortcutResourceResponseSchema,
  shortcutPreviewIndex, shortcutPreviewLimits } from "@joko/contracts";
import { openShortcutDocument } from "./mobile-task-shortcut-document";
import { chromium } from "playwright-core";
import { beforeEach, expect, it, vi } from "vitest";
import { snapshotDocumentAddress, startWorkspaceHtmlSnapshot, type WorkspaceHtmlSnapshotSource } from "./mobile-file-html-snapshot";
import { mobileTextDocument } from "./mobile-text-pages";

type Event = { token: string; id: string; path: string };
type Result = { filename: string; mime: string; status: number };
const native = vi.hoisted(() => {
  const listeners = new Map<string, (event: Event) => void>();
  const results = new Map<string, (result: Result) => void>();
  const files = new Map<string, Uint8Array[]>();
  return {
    listeners, results, files, paths: { cache: "file:///private/our%20cache", availableDiskSpace: 1e9 },
    startOnDemand: vi.fn(async (_root: string, _entry: string, token: string, _csp: string) => "http://127.0.0.1:55320/__joko/" + token),
    resolveRequest: vi.fn(async (_token: string, id: string, filename: string, mime: string, status: number) => {
      results.get(id)?.({ filename, mime, status }); results.delete(id); return true;
    }),
    addListener: (name: string, callback: (event: Event) => void) => {
      listeners.set(name, callback);
      return { remove() { listeners.delete(name); } };
    },
    stop: vi.fn(async (_token: string) => {}), remove: vi.fn()
  };
});

vi.mock("../modules/joko-mcp-app-surface/src/JokoMcpAppSurfaceModule", () => ({ default: native }));
vi.mock("expo-crypto", () => ({ getRandomBytes: (length: number) => new Uint8Array(length).fill(254) }));
vi.mock("expo-file-system", () => ({
  Paths: native.paths, FileMode: { WriteOnly: "write" },
  Directory: class {
    exists = true;
    uri: string;
    constructor(parent: string | { uri: string }, readonly name: string) {
      this.uri = (typeof parent === "string" ? parent : parent.uri) + "/" + name;
    }
    create() {}
    delete() { native.remove(this.name); }
    list() { return []; }
  },
  File: class {
    constructor(_parent: unknown, readonly name: string) { expect(name).toMatch(/^\d+$/u); }
    create() { native.files.set(this.name, []); }
    open() { return { writeBytes: (chunk: Uint8Array) => native.files.get(this.name)!.push(chunk), close() {} }; }
    get size() { return native.files.get(this.name)!.reduce((sum, chunk) => sum + chunk.byteLength, 0); }
    get exists() { return native.files.has(this.name); }
    delete() { native.files.delete(this.name); }
  }
}));

const token = "fe".repeat(24), origin = "http://127.0.0.1:55320", bootstrap = origin + "/__joko/" + token;
const body = "<!--" + "x".repeat(2_100_000) + '--><p>last page 😀</p><a href="./examples/">Details</a>'
  + '<script src="assets/app.js"></script><img src="https://blocked.invalid/pixel">';
const child = "<!--" + "y".repeat(2_110_000) + '--><h1>details</h1><script>document.title="child"</script>';
const script = 'fetch("data.json").then(r=>r.json()).then(data=>document.title=data.title);fetch("https://blocked.invalid/data").catch(()=>{});';
const metadata = (bytes: Uint8Array, mediaType: string) => ({
  byteSize: BigInt(bytes.length), sha256Hex: createHash("sha256").update(bytes).digest("hex"), mediaType
});
const asset = (text: string, mediaType: string) => {
  const bytes = new TextEncoder().encode(text);
  return { ...metadata(bytes, mediaType), download: vi.fn(async (_signal: AbortSignal) => bytes) };
};
async function fixture() {
  const controller = new AbortController();
  const bytes = new TextEncoder().encode(body);
  const { pages } = await mobileTextDocument(bytes, controller.signal);
  const app = asset(script, "text/javascript");
  const resources = new Map([["assets/app.js", app], ["examples/index.html", asset(child, "text/html")],
    ["data.json", asset('{"title":"resource loaded"}', "application/json")]]);
  const resolve = vi.fn<WorkspaceHtmlSnapshotSource["resolve"]>(async path => {
    const result = resources.get(path);
    if (!result) throw new Error("Missing");
    return result;
  });
  const revalidate = vi.fn(async (signal: AbortSignal) => signal.throwIfAborted());
  const source: WorkspaceHtmlSnapshotSource = {
    entry: { name: "index.html", ...metadata(bytes, "text/html"), content: pages! },
    assertCurrent: signal => signal.throwIfAborted(), revalidate, resolve
  };
  const fail = vi.fn();
  let next = 0;
  const request = (path: string) => new Promise<Result>(done => {
    const id = String(++next);
    native.results.set(id, done);
    native.listeners.get("resourceRequest")!({ token, path, id });
  });
  const start = () => startWorkspaceHtmlSnapshot(source, controller.signal, fail);
  return { start, source, app, fail, resources, revalidate, resolve, controller, request };
}
beforeEach(() => {
  vi.clearAllMocks(); native.files.clear(); native.listeners.clear(); native.results.clear();
  native.paths.availableDiskSpace = 1e9;
});

it("keeps the active loopback origin and only admits HTML document and directory navigation", () => {
  expect(snapshotDocumentAddress(origin + "/docs/Caf%C3%A9.xhtml?q=1#test", bootstrap)).toBe("docs/Café.xhtml?q=1#test");
  expect(snapshotDocumentAddress(origin + "/docs/", bootstrap)).toBe("docs/index.html");
  expect(snapshotDocumentAddress(origin + "/details.html#overview", bootstrap)).toBe("details.html#overview");
  expect(snapshotDocumentAddress(origin + "/examples/", bootstrap)).toBe("examples/index.html");
  expect(snapshotDocumentAddress(new URL("../Caf%C3%A9.html", origin + "/examples/index.html").href, bootstrap)).toBe("Café.html");
  for (const link of ["#overview", "../other.html", "/docs/details.html", origin + "/draft.txt", origin + "/.private.html"]) {
    expect(snapshotDocumentAddress(link, bootstrap)).toBeUndefined();
  }
  for (const url of [bootstrap, "file:///secret.html", "https://example.invalid/", "http://127.0.0.1:55321/index.html",
    "http://u@127.0.0.1:55320/index.html", origin + "/%2Ehidden/a.html", origin + "/a%2fb.html", origin + "/a.svg",
    origin + "/bad%3Aname.html", origin + "/../escape.html", origin + "/%2e%2e/escape.html",
    origin + "/%zz.htm"]) expect(snapshotDocumentAddress(url, bootstrap)).toBeUndefined();
});

it("publishes complete guarded pages, fetches only requested resources, revalidates reuse and retires the private snapshot", async () => {
  const f = await fixture();
  expect((await f.start()).uri).toBe(bootstrap);
  expect(native.startOnDemand).toHaveBeenCalledWith("/private/our cache/joko-workspace-html/" + token, "index.html", token,
    expect.stringContaining("worker-src 'none'"));
  const loaded = await f.request("index.html");
  expect(loaded).toMatchObject({ filename: "0", status: 200, mime: "text/html" });
  expect(Buffer.concat(native.files.get("0")!).toString().endsWith(body)).toBe(true);
  expect(f.resolve).not.toHaveBeenCalled();
  native.listeners.get("resourceRequest")!({ token: "other", path: "assets/app.js", id: "foreign" });
  for (const path of ["../app.js", "/app.js", ".env", ".private/app.js", "odd\\app.js", "file:app.js", "account.key"]) {
    expect((await f.request(path)).status).toBe(404);
  }
  expect(f.resolve).not.toHaveBeenCalled();
  const responses = await Promise.all([f.request("assets/app.js"), f.request("assets/app.js")]);
  expect(responses[0]).toEqual(responses[1]);
  expect(f.app.download).toHaveBeenCalledOnce();
  expect(f.resolve).toHaveBeenCalledTimes(2);
  f.resources.set("assets/app.js", asset("/* replacement */", "text/javascript"));
  const changed = await f.request("assets/app.js");
  expect(changed.filename).not.toBe(responses[0]!.filename);
  expect(Buffer.concat(native.files.get(changed.filename)!).toString()).toBe("/* replacement */");
  const details = await f.request("examples/index.html");
  const html = Buffer.concat(native.files.get(details.filename)!).toString();
  expect(html.endsWith(child)).toBe(true);
  expect(html.indexOf("RTCPeerConnection")).toBeLessThan(html.indexOf("document.title="));
  f.controller.abort();
  await vi.waitFor(() => expect(native.remove).toHaveBeenCalledWith(token));
  expect(native.listeners.size).toBe(0);
  expect(native.stop).toHaveBeenCalledExactlyOnceWith(token);
});

it.each(["revoked", "replaced", "aborted"])("starts both game metadata reads on one click and withholds the guide when %s", async fault => {
  const local = new AbortController();
  const html = "<p>Play</p>", entrySha256 = createHash("sha256").update(html).digest("hex");
  const data = new TextEncoder().encode('{"title":"Local"}');
  const resources = ["game.json", "locales/en.json"].map(path => ({ path, byteLength: data.length, sha256: metadata(data, "").sha256Hex }));
  const revision = createHash("sha256").update(shortcutPreviewIndex(entrySha256, true, true, resources)).digest("hex");
  const response = create(ExtensionCardServicePollShortcutPreviewResponseSchema, {
    active: true, revision, html, entrySha256, resources, immersive: true, play: true
  });
  let active = true;
  let resume!: () => void;
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  const resource = vi.fn(async (value: string, path: string, sha256: string, offset: number) => {
    if (path === "game.json") await blocked;
    return create(ExtensionCardServiceReadShortcutResourceResponseSchema, {
      revision: path === "locales/en.json" && fault === "replaced" ? "another" : value, sha256, offset, data
    });
  });
  const owner = { sessionId: "task", clickId: "one", current: () => active, close: vi.fn(), resource, poll: vi.fn() };
  const page = openShortcutDocument(owner, response, "en", "", local.signal, vi.fn());
  const started = resource.mock.calls.map(([id, path]) => [id, path]);
  if (fault === "revoked") active = false;
  if (fault === "aborted") local.abort();
  resume();
  await expect(page).rejects.toThrow();
  expect(started).toEqual([[revision, "game.json"], [revision, "locales/en.json"]]);
  expect(owner.poll).not.toHaveBeenCalled();
  expect(native.startOnDemand).not.toHaveBeenCalled();
});

it.each(["complete", "wrong offset", "short part", "retired"])(
  "bounds reads to three after the first private preview chunk and checks every reply (%s)", async fault => {
    const f = await fixture();
    const html = "<p>Example</p>", entrySha256 = createHash("sha256").update(html).digest("hex");
    const path = "level.bin.wasm", stride = shortcutPreviewLimits.chunkBytes;
    const bytes = new Uint8Array(4 * stride + 7);
    for (let index = 0; index < 5; index++) bytes.fill(index + 1, index * stride, (index + 1) * stride);
    const resources = [{ path, byteLength: bytes.length, sha256: metadata(bytes, "").sha256Hex }];
    const revision = createHash("sha256").update(shortcutPreviewIndex(entrySha256, true, false, resources)).digest("hex");
    const response = create(ExtensionCardServicePollShortcutPreviewResponseSchema, {
      active: true, revision, html, entrySha256, resources, immersive: true
    });
    let active = true;
    const offsets: number[] = [];
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const inFlight = new Promise<void>(resolve => { started = resolve; });
    const resource = async (value: string, name: string, sha256: string, offset: number, signal: AbortSignal) => {
      expect([value, name, sha256]).toEqual([revision, path, resources[0]!.sha256]);
      offsets.push(offset);
      if (offset === stride) { started(); await gate; }
      signal.throwIfAborted();
      const broken = offset === 2 * stride;
      return create(ExtensionCardServiceReadShortcutResourceResponseSchema, {
        revision, sha256, offset: broken && fault === "wrong offset" ? stride : offset,
        data: bytes.slice(offset, offset + stride - (broken && fault === "short part" ? 1 : 0))
      });
    };
    const poll = vi.fn(async () => create(ExtensionCardServicePollShortcutPreviewResponseSchema, { active: true, revision }));
    const owner = { sessionId: "task", clickId: "one", current: () => active, close: vi.fn(), resource, poll };
    try {
      await openShortcutDocument(owner, response, "en", "", f.controller.signal, f.fail);
      const file = f.request(path);
      await inFlight;
      const waiting = offsets.slice();
      if (fault === "retired") active = false;
      release();
      const result = await file;
      expect(waiting).toEqual([0, stride, 2 * stride, 3 * stride]);
      if (fault === "complete") {
        expect(result.status).toBe(200);
        expect(offsets).toEqual([...waiting, 4 * stride]);
        expect(Buffer.concat(native.files.get(result.filename)!).equals(bytes)).toBe(true);
        expect(f.fail).not.toHaveBeenCalled();
      } else {
        expect(result.status).toBe(404);
        expect(offsets).toEqual(waiting);
        expect(f.fail).toHaveBeenCalledOnce();
      }
    } finally { release(); f.controller.abort(); }
  });

it("serves a private game snapshot, validates localized resources in chunks and rejects changed bytes", async () => {
  const f = await fixture();
  const data = new Map([
    ["game.json", JSON.stringify({ title: "Original", desc: "Description", poster: "cover.png", author: "Team" })],
    ["locales/zh-CN.json", JSON.stringify({ _meta: { title: "示例", howto: ["点按", "松开"], tags: ["演示"] } })],
    ["assets/main.js", " ".repeat(shortcutPreviewLimits.chunkBytes) + "document.title='ready'"],
    ["details/index.html", "<p>Example</p>"], ["changed.css", "body{}"]
  ].map(([path, text]) => [path!, new TextEncoder().encode(text!)]));
  data.set("cover.png", Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2ioAAAAASUVORK5CYII=", "base64")));
  const resources = Array.from(data, ([path, bytes]) => ({ path, byteLength: bytes.length, sha256: metadata(bytes, "").sha256Hex }));
  const html = '<script src="assets/main.js"></script>';
  const entrySha256 = createHash("sha256").update(html).digest("hex");
  const revision = createHash("sha256").update(shortcutPreviewIndex(entrySha256, true, true, resources)).digest("hex");
  const response = create(ExtensionCardServicePollShortcutPreviewResponseSchema, {
    active: true, revision, html, entrySha256, resources, immersive: true, play: true
  });
  const resource = vi.fn(async (value: string, path: string, sha256: string, offset: number) => {
    const bytes = data.get(path)!;
    return create(ExtensionCardServiceReadShortcutResourceResponseSchema, { revision: value, sha256, offset,
      data: bytes.slice(offset, offset + shortcutPreviewLimits.chunkBytes) });
  });
  const poll = vi.fn(async () => create(ExtensionCardServicePollShortcutPreviewResponseSchema, { active: true, revision }));
  const owner = { sessionId: "a", clickId: "one", current: () => true, close: vi.fn(), resource, poll };
  const missing = vi.fn();
  const open = () => openShortcutDocument(owner, response, "zh-CN", "<script>window.pause=1</script>", f.controller.signal, f.fail, { missing });
  response.resources[0]!.path = "../game.json";
  await expect(open()).rejects.toThrow("unavailable");
  response.resources[0]!.path = "game.json";
  expect(resource).not.toHaveBeenCalled();
  const page = await open();
  expect(page.source).toEqual({ uri: bootstrap });
  expect(page.game).toMatchObject({ title: "示例", author: "Team", instructions: "点按\n松开", tags: "演示",
    description: "Description", poster: expect.stringMatching(/^data:image\/png;base64,/u) });
  expect(resource).toHaveBeenCalledTimes(3);
  for (const path of ["assets/unlisted.js", "viewer/runtime.mjs", "a/" + "b".repeat(98) + ".wasm", "images/option.png", "../bad.js"]) {
    expect((await f.request(path)).status).toBe(404);
  }
  expect(missing.mock.calls).toEqual([["unlisted.js"], ["runtime.mjs"], ["b".repeat(96)]]);
  expect(f.fail).not.toHaveBeenCalled();
  expect(resource).toHaveBeenCalledTimes(3);
  for (const path of ["index.html", "details/index.html"]) {
    const file = await f.request(path);
    expect(file.mime).toBe("text/html");
    const text = Buffer.concat(native.files.get(file.filename)!).toString();
    expect(text.indexOf("RTCPeerConnection")).toBeLessThan(text.indexOf("window.pause"));
    expect(text).toContain("window.pause");
  }
  const script = await f.request("assets/main.js");
  expect(script).toMatchObject({ mime: "text/javascript", status: 200 });
  expect(Buffer.concat(native.files.get(script.filename)!).toString()).toContain("document.title='ready'");
  expect(resource.mock.calls.slice(-2).map(([revision, path, , offset]) => [revision, path, offset]))
    .toEqual([[revision, "assets/main.js", 0], [revision, "assets/main.js", shortcutPreviewLimits.chunkBytes]]);
  const before = resource.mock.calls.length;
  expect(await f.request("assets/main.js")).toEqual(script);
  expect(resource).toHaveBeenCalledTimes(before);
  data.get("changed.css")![0] = 97;
  expect((await f.request("changed.css")).status).toBe(404);
  expect(f.fail).toHaveBeenCalledOnce();
  poll.mockResolvedValueOnce(create(ExtensionCardServicePollShortcutPreviewResponseSchema, { active: false }));
  expect((await f.request("assets/main.js")).status).toBe(502);
  f.controller.abort();
  await vi.waitFor(() => expect(native.remove).toHaveBeenCalledWith(token));
});

it("discards disconnected reads and rejects changed bytes or a revoked source before publication", async () => {
  const f = await fixture();
  await f.start();
  let finish!: (value: Uint8Array<ArrayBuffer>) => void;
  f.app.download.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  void f.request("assets/app.js");
  await vi.waitFor(() => expect(f.app.download).toHaveBeenCalledOnce());
  native.listeners.get("resourceClosed")!({ token, id: "1", path: "assets/app.js" });
  expect(f.app.download.mock.calls[0]![0].aborted).toBe(true);
  finish(new TextEncoder().encode(script));
  f.app.download.mockResolvedValueOnce(new Uint8Array(script.length));
  expect((await f.request("assets/app.js")).status).toBe(404);
  expect(native.resolveRequest).toHaveBeenCalledOnce();
  expect(native.files.size).toBe(1);
  f.revalidate.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Revoked"));
  expect((await f.request("assets/app.js")).status).toBe(502);
  expect(f.fail).toHaveBeenCalledOnce();
  f.controller.abort();
});

it("does not start a foreign origin, publish an altered entry or write beyond available storage", async () => {
  const f = await fixture();
  native.paths.availableDiskSpace = 256 * 1024 * 1024;
  await expect(f.start()).rejects.toThrow();
  native.paths.availableDiskSpace = 1e9;
  await expect(startWorkspaceHtmlSnapshot({ ...f.source, entry: { ...f.source.entry, sha256Hex: "0".repeat(64) } },
    f.controller.signal, f.fail)).rejects.toThrow();
  expect(native.startOnDemand).not.toHaveBeenCalled();
  native.startOnDemand.mockResolvedValueOnce("https://example.invalid");
  await expect(f.start()).rejects.toThrow("endpoint");
  expect(native.stop).toHaveBeenCalledExactlyOnceWith(token);
  expect(native.listeners.size).toBe(0);
});

it("joins explicit closure and lease cancellation until the native listener and private cache are gone", async () => {
  const f = await fixture();
  const stopping = Promise.withResolvers<void>();
  native.stop.mockImplementationOnce(() => stopping.promise);
  const snapshot = await f.start();
  f.controller.abort();
  const closed = snapshot.close();
  expect(snapshot.close()).toBe(closed);
  expect(native.listeners.size).toBe(0);
  expect(native.remove).not.toHaveBeenCalled();
  stopping.resolve();
  await closed;
  expect(native.stop).toHaveBeenCalledExactlyOnceWith(token);
  expect(native.remove).toHaveBeenCalledExactlyOnceWith(token);
});

it("closes a pending native startup when its original page is released", async () => {
  const f = await fixture();
  let finish!: (url: string) => void;
  native.startOnDemand.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const late = expect(f.start()).rejects.toThrow();
  await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
  f.controller.abort();
  expect(native.listeners.size).toBe(0);
  expect(native.stop).toHaveBeenCalledExactlyOnceWith(token);
  finish(bootstrap);
  await late;
  expect(native.stop.mock.calls).toEqual([[token], [token]]);
  expect(native.remove).toHaveBeenCalledWith(token);
});

it.skipIf(!process.env["JOKO_BROWSER_EXECUTABLE"])("loads a paged script, same-origin data and a linked large document without external requests",
  { timeout: 40_000 }, async () => {
    const f = await fixture();
    const browser = await chromium.launch({ executablePath: process.env["JOKO_BROWSER_EXECUTABLE"], headless: true });
    try {
      await f.start();
      const policy = native.startOnDemand.mock.calls[0]![3], external: string[] = [];
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) { external.push(url.href); return route.abort(); }
        const { filename, status, mime } = await f.request(url.pathname.slice(1).replace(/\/$/u, "/index.html"));
        return route.fulfill({ status, body: status === 200 ? Buffer.concat(native.files.get(filename)!) : "",
          headers: { "content-security-policy": policy, "content-type": mime, "x-content-type-options": "nosniff" } });
      });
      await page.goto(origin + "/index.html");
      await page.waitForFunction(() => document.title === "resource loaded");
      expect(await page.locator("p").innerText()).toBe("last page 😀");
      expect(await page.evaluate(() => [typeof RTCPeerConnection, typeof navigator.mediaDevices])).toEqual(["undefined", "undefined"]);
      await page.getByText("Details").click();
      expect(await page.locator("h1").innerText()).toBe("details");
      expect(await page.title()).toBe("child");
      expect(external).toEqual([]);
      expect(f.fail).not.toHaveBeenCalled();
    } finally { f.controller.abort(); await browser.close(); }
  });
