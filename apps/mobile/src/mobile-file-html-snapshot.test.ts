import { createHash } from "node:crypto";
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
  expect(await f.start()).toBe(bootstrap);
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
