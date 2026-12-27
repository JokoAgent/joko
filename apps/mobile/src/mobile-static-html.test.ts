import { chromium } from "playwright-core";
import { beforeEach, expect, it, vi } from "vitest";
import { startStaticHtml, staticHtmlInline } from "./mobile-static-html";
import { mobileTextDocument } from "./mobile-text-pages";

const storage = vi.hoisted(() => ({
  start: vi.fn(async (_root: string, _entry: string, token: string, _policy: string, _files: string[][]) => "http://127.0.0.1:55320/__joko/" + token),
  stop: vi.fn(async (_token: string) => {}), remove: vi.fn(), close: vi.fn(), data: [] as Uint8Array[],
  paths: { cache: "file:///private/our%20cache", availableDiskSpace: 1e9 }
}));
vi.mock("../modules/joko-mcp-app-surface/src/JokoMcpAppSurfaceModule", () => ({ default: storage }));
vi.mock("expo-crypto", () => ({ getRandomBytes: (length: number) => new Uint8Array(length).fill(254) }));
vi.mock("expo-file-system", () => ({
  Paths: storage.paths, FileMode: { WriteOnly: "write" },
  Directory: class {
    exists = true;
    uri: string;
    constructor(parent: string | { uri: string }, readonly name: string) {
      this.uri = (typeof parent === "string" ? parent : parent.uri) + "/" + name;
    }
    create() {}
    delete() { storage.remove(this.name); }
    list() { return []; }
  },
  File: class {
    constructor(_parent: unknown, name: string) { expect(name).toBe("0"); }
    create() {}
    open(mode: string) {
      expect(mode).toBe("write");
      return { writeBytes: (chunk: Uint8Array) => storage.data.push(chunk), close: storage.close };
    }
    get size() { return storage.data.reduce((sum, chunk) => sum + chunk.byteLength, 0); }
  }
}));

const token = "fe".repeat(24);
const body = "\uFEFF<!doctype html><!--" + "x".repeat(2_100_000)
  + '--><p>last page 😀</p><script>document.body.innerText="executed"</script><img src="https://blocked.invalid/pixel">';
async function pages() {
  const value = await mobileTextDocument(new TextEncoder().encode(body), new AbortController().signal);
  return value.pages!;
}

beforeEach(() => {
  vi.clearAllMocks();
  storage.data.length = 0;
  storage.paths.availableDiskSpace = 1e9;
});

it("stages only the complete inert page and releases the private origin and directory together", async () => {
  const controller = new AbortController();
  const lease = await startStaticHtml(await pages(), controller.signal);
  expect(lease).toEqual({ uri: "http://127.0.0.1:55320/__joko/" + token, documentUrl: "http://127.0.0.1:55320/index.html" });
  expect(storage.start).toHaveBeenCalledExactlyOnceWith("/private/our cache/joko-static-previews/" + token, "index.html", token,
    expect.stringContaining("script-src 'none'"), [["index.html", "0", "text/html"]]);
  expect(storage.start.mock.calls[0]![3]).toContain("; sandbox");
  expect(storage.data.length).toBeGreaterThan(32);
  expect(Buffer.concat(storage.data).toString("utf8")).toBe(body);
  expect(storage.close).toHaveBeenCalledOnce();
  controller.abort();
  await vi.waitFor(() => expect(storage.remove).toHaveBeenCalledExactlyOnceWith(token));
  expect(storage.stop).toHaveBeenCalledExactlyOnceWith(token);
});

it("rejects foreign origins and stale startup after abort, even if the native promise settles late", async () => {
  const file = await pages();
  const controller = new AbortController();
  storage.start.mockResolvedValueOnce("https://example.invalid/__joko/" + token);
  await expect(startStaticHtml(file, controller.signal)).rejects.toThrow("endpoint");
  expect(storage.stop).toHaveBeenCalledExactlyOnceWith(token);
  storage.data.length = 0;
  // Model registration after the first native stop has already returned.
  const active = new Set<string>();
  let finish!: () => void;
  const stop = async (id: string) => { active.delete(id); };
  storage.stop.mockImplementationOnce(stop).mockImplementationOnce(stop);
  storage.start.mockImplementationOnce((_root, _entry, id) => new Promise(resolve => {
    finish = () => { active.add(id); resolve("http://127.0.0.1:55320/__joko/" + id); };
  }));
  const pending = startStaticHtml(file, controller.signal);
  await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
  controller.abort();
  await vi.waitFor(() => expect(storage.remove).toHaveBeenCalledTimes(2));
  expect(storage.stop).toHaveBeenCalledTimes(2);
  finish();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(active.size).toBe(0);
  expect(storage.remove).toHaveBeenCalledTimes(2);
  expect(storage.stop).toHaveBeenCalledTimes(3);
});

it("cannot publish a partial page or start staging without reserved free space", async () => {
  const file = await pages(), signal = new AbortController().signal;
  storage.paths.availableDiskSpace = Number(file.byteSize) + 256 * 1024 * 1024 - 1;
  await expect(startStaticHtml(file, signal)).rejects.toThrow("unavailable");
  expect(storage.remove).not.toHaveBeenCalled();
  storage.paths.availableDiskSpace++;
  await expect(startStaticHtml({ ...file, count: file.count - 1 }, signal)).rejects.toThrow("Incomplete");
  expect(storage.remove).toHaveBeenCalledOnce();
  expect(storage.start).not.toHaveBeenCalled();
});

it.skipIf(!process.env["JOKO_BROWSER_EXECUTABLE"])("displays the exact attachment tail and blocks scripts and remote pixels in both static readers",
  { timeout: 40_000 }, async () => {
    const controller = new AbortController();
    const browser = await chromium.launch({ executablePath: process.env["JOKO_BROWSER_EXECUTABLE"], headless: true });
    try {
      const lease = await startStaticHtml(await pages(), controller.signal);
      const policy = storage.start.mock.calls[0]![3], external: string[] = [];
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.route("**/*", route => {
        if (route.request().url() === lease.documentUrl) return route.fulfill({
          body: Buffer.concat(storage.data), headers: { "content-security-policy": policy, "content-type": "text/html;charset=utf-8" }
        });
        external.push(route.request().url());
        return route.abort();
      });
      // Keep browser scripting enabled here to test CSP independently of the native WebView switch.
      await page.setContent(staticHtmlInline(body.slice(body.indexOf("<p>"))));
      expect(await page.locator("body").innerText()).toBe("last page 😀");
      await page.goto(lease.documentUrl);
      expect(await page.locator("body").innerText()).toBe("last page 😀");
      expect(external).toEqual([]);
    } finally { controller.abort(); await browser.close(); }
  });
