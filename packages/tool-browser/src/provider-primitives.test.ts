import { EventEmitter } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { BrowserContext, Page, Response } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

import { BrowserProvider, type BrowserAction, type BrowserDownloadSource, type BrowserProviderOptions } from "./provider.js";

vi.mock("./public-network.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./public-network.js")>();
  return { ...actual, requestPublicBrowserResource: async () => ({ status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from("resource") }) };
});

interface RecordedOperation {
  readonly kind: string;
  readonly selector?: string;
  readonly targetSelector?: string;
  readonly text?: string;
  readonly key?: string;
  readonly button?: string;
  readonly deltaX?: number;
  readonly deltaY?: number;
  readonly width?: number;
  readonly height?: number;
  readonly milliseconds?: number;
  readonly url?: string;
  readonly paths?: readonly string[];
  readonly clickCount?: number;
}

class PrimitiveLocator {
  constructor(readonly page: PrimitivePage, readonly selector: string) {}
  first(): PrimitiveLocator { return this; }

  async click(options?: { readonly button?: string }): Promise<void> {
    this.page.operations.push({ kind: "click", selector: this.selector, button: options?.button ?? "left" });
  }

  async dblclick(): Promise<void> {
    this.page.operations.push({ kind: "doubleClick", selector: this.selector });
  }

  async hover(): Promise<void> {
    this.page.operations.push({ kind: "hover", selector: this.selector });
  }

  async dragTo(target: PrimitiveLocator): Promise<void> {
    this.page.operations.push({ kind: "drag", selector: this.selector, targetSelector: target.selector });
  }

  async fill(text: string): Promise<void> {
    this.page.operations.push({ kind: "fill", selector: this.selector, text });
  }

  async press(key: string): Promise<void> {
    this.page.operations.push({ kind: "press", selector: this.selector, key });
  }

  async pressSequentially(text: string, options?: { readonly delay?: number }): Promise<void> {
    this.page.operations.push({ kind: "pressSequentially", selector: this.selector, text, milliseconds: options?.delay });
  }

  async selectOption(value: string): Promise<void> {
    this.page.operations.push({ kind: "select", selector: this.selector, text: value });
  }

  async setInputFiles(paths: readonly string[]): Promise<void> {
    this.page.operations.push({ kind: "upload", selector: this.selector, paths: [...paths] });
  }

  async elementHandle(): Promise<PrimitiveLocator> {
    await this.page.waitForFileInput?.();
    return this;
  }

  async dispose(): Promise<void> {}

  async waitFor(): Promise<void> {
    this.page.operations.push({ kind: "waitFor", selector: this.selector });
  }

  async screenshot(): Promise<Uint8Array> { return this.page.screenshotBytes; }
  async evaluate(): Promise<unknown> {
    this.page.operations.push({ kind: "extract", selector: this.selector });
    return this.page.extractResult;
  }

  async ariaSnapshot(): Promise<string> { return this.page.ariaSnapshotValue; }
}

class PrimitivePage extends EventEmitter {
  readonly operations: RecordedOperation[] = [];
  screenshotBytes = Uint8Array.from([1, 2, 3, 4]);
  pdfBytes = Uint8Array.from([5, 6, 7, 8]);
  evaluateResult: unknown = { safe: true };
  lastReadPlan: unknown;
  extractResult: unknown = { ok: true, count: 1, records: [{ title: "Example" }] };
  ariaSnapshotValue = "- button \"Continue\"";
  lastScreenshotOptions: unknown;
  screenshotGate: Promise<void> | undefined;
  screenshotStarted: (() => void) | undefined;
  waitForFileInput: (() => Promise<void>) | undefined;
  #closed = false;
  #url = "about:blank";
  readonly #mainFrame = {
    waitForLoadState: async (): Promise<void> => { throw new Error("The replacement document has not loaded."); }
  };

  constructor(readonly contextOwner: PrimitiveContext) {
    super();
  }

  readonly keyboard = {
    press: async (key: string): Promise<void> => {
      this.operations.push({ kind: key.includes("+") ? "hotkey" : "press", key });
    }
  };

  readonly mouse = {
    click: async (x: number, y: number, options?: { readonly button?: string; readonly clickCount?: number }): Promise<void> => {
      this.operations.push({ kind: "clickCoords", width: x, height: y, button: options?.button, clickCount: options?.clickCount });
    },
    wheel: async (deltaX: number, deltaY: number): Promise<void> => {
      this.operations.push({ kind: "scroll", deltaX, deltaY });
    }
  };

  url(): string { return this.#url; }
  forceUrl(url: string): void { this.#url = url; }
  async title(): Promise<string> { return "Primitive page"; }
  isClosed(): boolean { return this.#closed; }
  context(): BrowserContext { return this.contextOwner as unknown as BrowserContext; }
  mainFrame(): object { return this.#mainFrame; }
  locator(selector: string): PrimitiveLocator { return new PrimitiveLocator(this, selector); }
  frameLocator(selector: string): { locator: (inner: string) => PrimitiveLocator } {
    this.operations.push({ kind: "frame", selector });
    return { locator: (inner) => new PrimitiveLocator(this, inner) };
  }
  async bringToFront(): Promise<void> {}

  async goto(url: string): Promise<null> {
    this.#url = url;
    this.operations.push({ kind: "navigate", url });
    return null;
  }

  async goBack(): Promise<null> {
    this.operations.push({ kind: "back" });
    return null;
  }

  async goForward(): Promise<null> {
    this.operations.push({ kind: "forward" });
    return null;
  }

  async reload(): Promise<null> {
    this.operations.push({ kind: "reload" });
    return null;
  }

  async setViewportSize(viewport: { readonly width: number; readonly height: number }): Promise<void> {
    this.operations.push({ kind: "resize", ...viewport });
  }

  async waitForTimeout(milliseconds: number): Promise<void> {
    this.operations.push({ kind: "wait", milliseconds });
  }

  async waitForURL(url: string): Promise<void> { this.operations.push({ kind: "waitForURL", url }); }
  async waitForLoadState(key: string): Promise<void> { this.operations.push({ kind: "waitForLoadState", key }); }
  getByText(text: string): PrimitiveLocator { return new PrimitiveLocator(this, `text=${text}`); }

  async evaluate(source: unknown, argument?: unknown): Promise<unknown> {
    const read = typeof argument === "object" && argument !== null && "kind" in argument;
    if (read) this.lastReadPlan = argument;
    this.operations.push({ kind: read || typeof source === "string" ? "evaluate" : "extract" });
    return read || typeof source === "string" ? this.evaluateResult : this.extractResult;
  }

  async screenshot(options: unknown): Promise<Uint8Array> {
    this.lastScreenshotOptions = options;
    this.screenshotStarted?.();
    await this.screenshotGate;
    return this.screenshotBytes;
  }

  async pdf(): Promise<Uint8Array> { return this.pdfBytes; }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.emit("close");
  }
}

class PrimitiveContext extends EventEmitter {
  readonly page = new PrimitivePage(this);
  keepPageOpenOnClose = false;

  pages(): Page[] { return this.page.isClosed() ? [] : [this.page as unknown as Page]; }

  async newCDPSession(): Promise<{
    send(): Promise<{ readonly currentIndex: number; readonly entries: readonly object[] }>;
    detach(): Promise<void>;
  }> {
    return {
      send: async () => ({ currentIndex: 0, entries: [{}] }),
      detach: async () => undefined
    };
  }

  async close(): Promise<void> {
    if (!this.keepPageOpenOnClose) await this.page.close();
  }
}

interface PrimitiveFixture {
  readonly provider: BrowserProvider;
  readonly context: PrimitiveContext;
  readonly root: string;
  readonly pageId: string;
  readonly lease: ReturnType<BrowserProvider["acquireAgentLease"]>;
  cleanup(): Promise<void>;
}

async function primitiveFixture(
  limits: Pick<BrowserProviderOptions,
    "maximumScreenshotBytes" | "maximumPdfBytes" | "maximumConsoleMessages" | "maximumHttpRequestSummaries" | "canUpload" | "onDownload" | "canDownload"> = {}
): Promise<PrimitiveFixture> {
  const root = await mkdtemp(join(tmpdir(), "joko-browser-primitives-"));
  const context = new PrimitiveContext();
  const provider = new BrowserProvider({
    providerId: "browser-primitives-test",
    executablePath: "unused-by-primitives-test",
    profileDirectories: {
      sidebar: join(root, "profile-sidebar"),
      external: join(root, "profile-external")
    },
    targetMode: "sidebar",
    downloadDirectory: join(root, "downloads"),
    uploadRoots: [root],
    now: () => 1_700_000_000_000,
    ...limits,
    launchPersistentContext: async () => context as unknown as BrowserContext
  });
  await provider.start();
  const [page] = await provider.listPages();
  if (page === undefined) throw new Error("Primitive fixture failed to create a page.");
  const lease = provider.acquireAgentLease("primitives-owner");
  return {
    provider,
    context,
    root,
    pageId: page.id,
    lease,
    cleanup: async () => {
      await provider.stop().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  };
}

function nativeDownload(name: string) {
  return {
    suggestedFilename: () => name, cancel: vi.fn(async () => {}), delete: vi.fn(async () => {}),
    failure: async () => null
  };
}

describe("sidebar Browser download ownership", () => {
  it.concurrent.each([
    { type: "clickCoords", x: 23, y: 29 },
    { type: "select", selector: "#export", values: ["report"] },
    { type: "press", selector: "#export", key: "Enter" },
    { type: "hotkey", key: "e", modifiers: ["Control"] },
    { type: "type", selector: "#name", text: "Report", submit: true },
    { type: "fill", selector: "#name", text: "Report", submit: true },
    { type: "evaluate" }
  ] as const)("returns only the file from the original $type document", async action => {
    const unclaimed = vi.fn(async () => "completed" as const);
    const value = await primitiveFixture({ onDownload: unclaimed });
    try {
      const page = value.context.page;
      page.forceUrl("https://example.test/export");
      const handler = vi.fn(async (source: BrowserDownloadSource) => {
        source.assertCurrent();
        return "completed" as const;
      });
      const unrelated = nativeDownload("unrelated.csv");
      const original = nativeDownload("original.csv");
      const trigger = action.type === "fill" || action.type === "type" ? "press" : action.type;
      const push = page.operations.push.bind(page.operations);
      vi.spyOn(page.operations, "push").mockImplementation((...operations) => {
        for (const operation of operations) {
          if (operation.kind === "fill") page.emit("download", unrelated);
          if (operation.kind === trigger) page.emit("download", original);
        }
        return push(...operations);
      });
      if (action.type === "evaluate") {
        await expect(value.provider.evaluatePage(value.pageId, value.lease, "() => document.title", 10_000, { handler }))
          .resolves.toEqual(page.evaluateResult);
      } else {
        await value.provider.act(value.pageId, value.lease, action, { handler });
      }
      expect(handler).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fileName: "original.csv", pageId: value.pageId }));
      expect(original.delete).toHaveBeenCalledOnce();
      expect(unclaimed).not.toHaveBeenCalled();
      if (action.type === "type" || action.type === "fill") expect(unrelated.cancel).toHaveBeenCalledOnce();
      const after = nativeDownload("late.csv");
      page.emit("download", after);
      await vi.waitFor(() => expect(after.cancel).toHaveBeenCalledOnce());
      expect(handler).toHaveBeenCalledOnce();
      expect(unclaimed).not.toHaveBeenCalled();
    } finally { await value.cleanup(); }
  });

  it.each(["replacement", "abort", "permission"] as const)("retires an in-flight sidebar download on %s", async change => {
    let allowed = true;
    const value = await primitiveFixture({ canDownload: () => allowed });
    try {
      const page = value.context.page;
      page.forceUrl("https://example.test/report");
      const abort = new AbortController();
      let check: (() => void) | undefined;
      const file = nativeDownload("original.csv");
      let settle!: () => void;
      const pending = new Promise<"cancelled">(resolve => { settle = () => resolve("cancelled"); });
      vi.spyOn(page.keyboard, "press").mockImplementation(async () => { page.emit("download", file); });
      const action = value.provider.act(value.pageId, value.lease, { type: "press", key: "Enter" }, {
        signal: abort.signal, handler: source => { check = source.assertCurrent; return pending; }
      });
      try {
        await vi.waitFor(() => expect(check).toBeDefined());
        check!();
        if (change === "replacement") page.emit("framenavigated", page.mainFrame());
        if (change === "permission") allowed = false;
        if (change === "abort") abort.abort();
        expect(() => check!()).toThrow();
      } finally {
        settle();
        abort.abort();
        await action.catch(() => undefined);
      }
    } finally { await value.cleanup(); }
  });

  it("never treats a passive page download as a sidebar task or a human takeover", async () => {
    const handler = vi.fn(async () => "completed" as const);
    const value = await primitiveFixture({ onDownload: handler });
    try {
      const page = value.context.page;
      page.forceUrl("https://example.test/");
      const download = nativeDownload("without-action.csv");
      page.emit("download", download);
      await vi.waitFor(() => expect(download.delete).toHaveBeenCalledOnce());
      expect(handler).not.toHaveBeenCalled();
      expect(download.cancel).toHaveBeenCalledOnce();
    } finally { await value.cleanup(); }
  });
});

describe("BrowserProvider action primitives", () => {
  it("dispatches every bounded BrowserAction through the fenced page surface", async () => {
    const value = await primitiveFixture();
    try {
      const uploadPath = join(value.root, "upload.txt");
      await writeFile(uploadPath, "safe upload");
      const canonicalUploadPath = await realpath(uploadPath);
      const actions: BrowserAction[] = [
        { type: "navigate", url: "https://example.com/path" },
        { type: "click", selector: "#click" },
        { type: "doubleClick", selector: "#double" },
        { type: "rightClick", selector: "#context" },
        { type: "hover", selector: "#hover" },
        { type: "drag", sourceSelector: "#source", targetSelector: "#target" },
        { type: "type", selector: "#combined-type", text: "combined", submit: true },
        { type: "fill", selector: "#fill", text: "replacement" },
        { type: "press", key: "Enter" },
        { type: "hotkey", key: "K", modifiers: ["ControlOrMeta", "Shift"] },
        { type: "scroll", deltaX: 12, deltaY: -34 },
        { type: "resize", width: 1_280, height: 720 },
        { type: "wait", milliseconds: 250 },
        { type: "select", selector: "#select", value: "choice" },
        { type: "upload", selector: "#upload", paths: [uploadPath] },
        { type: "back" },
        { type: "reload" }
      ];

      for (const action of actions) await value.provider.act(value.pageId, value.lease, action);

      expect(value.context.page.operations).toEqual([
        { kind: "navigate", url: "https://example.com/path" },
        { kind: "click", selector: "#click", button: "left" },
        { kind: "doubleClick", selector: "#double" },
        { kind: "click", selector: "#context", button: "right" },
        { kind: "hover", selector: "#hover" },
        { kind: "drag", selector: "#source", targetSelector: "#target" },
        { kind: "fill", selector: "#combined-type", text: "combined" },
        { kind: "press", selector: "#combined-type", key: "Enter" },
        { kind: "fill", selector: "#fill", text: "replacement" },
        { kind: "press", key: "Enter" },
        { kind: "hotkey", key: "ControlOrMeta+Shift+K" },
        { kind: "scroll", deltaX: 12, deltaY: -34 },
        { kind: "resize", width: 1_280, height: 720 },
        { kind: "wait", milliseconds: 250 },
        { kind: "select", selector: "#select", text: "choice" },
        { kind: "upload", selector: "#upload", paths: [canonicalUploadPath] },
        { kind: "back" },
        { kind: "reload" }
      ]);
    } finally {
      await value.cleanup();
    }
  });

  it.each(["task", "policy", "document"] as const)("rechecks the original %s after the file input wait", async (retired) => {
    let allowed = true;
    let taskActive = true;
    const value = await primitiveFixture({ canUpload: () => allowed });
    let enter!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { enter = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    try {
      const path = join(value.root, "upload.txt");
      await writeFile(path, "private upload");
      const page = value.context.page;
      page.waitForFileInput = () => { enter(); return held; };
      const documentId = value.provider.uploadDocumentId(value.pageId)!;
      if (retired === "policy") await value.provider.releaseAgentLease(value.lease);
      const owner = retired === "policy" ? await value.provider.beginHumanTakeover({
        providerId: value.provider.id, pageId: value.pageId, generation: value.provider.generation, owner: "human"
      }) : value.lease;
      let dispatched = false;
      const upload = value.provider.uploadFiles(value.pageId, owner, { type: "upload", selector: "#file", paths: [path] }, {
        documentId,
        assertCurrent: () => { if (!taskActive) throw new Error("Task retired"); },
        markDispatched: () => { dispatched = true; }
      });
      const error = upload.then(() => undefined, (cause: unknown) => cause);
      await Promise.race([waiting, error.then((cause) => { throw new Error("Upload did not wait for its file input", { cause }); })]);
      if (retired === "task") taskActive = false;
      if (retired === "policy") allowed = false;
      if (retired === "document") {
        page.forceUrl("https://replacement.example.test/");
        page.emit("framenavigated", page.mainFrame());
        expect(value.provider.uploadDocumentId(value.pageId)).not.toBe(documentId);
      }
      release();
      expect(await error).toMatchObject({ message: expect.stringMatching(/Task retired|active host policy|upload document/u) });
      expect(dispatched).toBe(false);
      expect(page.operations).toEqual([]);
    } finally {
      release();
      await value.cleanup();
    }
  });

  it.skipIf(process.env.JOKO_BROWSER_EXECUTABLE === undefined)("keeps a selected file out of a replacement Chromium document", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-browser-upload-document-"));
    const provider = new BrowserProvider({
      executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, targetMode: "sidebar",
      profileDirectories: { sidebar: join(root, "sidebar"), external: join(root, "external") },
      downloadDirectory: join(root, "downloads"), uploadRoots: [root]
    });
    try {
      await provider.start();
      const [initial] = await provider.listPages();
      if (initial === undefined) throw new Error("Chromium did not expose a Browser page.");
      const pageId = initial.id;
      const takeover = await provider.beginHumanTakeover({ providerId: provider.id, pageId, generation: provider.generation, owner: "owner" });
      const page = await provider.runHumanTakeoverOperation(takeover, async (nativePage) => nativePage);
      await page.route(/^https:\/\/(first|replacement)\.example\.test\//u, (route) => route.fulfill({
        contentType: "text/html", body: '<!doctype html><input id="file" type="file">'
      }));
      await page.goto("https://first.example.test/");
      const originalDocument = provider.uploadDocumentId(pageId)!;
      const path = join(root, "upload.txt");
      await writeFile(path, "private upload contents");
      await page.goto("https://replacement.example.test/");
      const replacementDocument = provider.uploadDocumentId(pageId)!;
      expect(replacementDocument).not.toBe(originalDocument);
      const upload = (documentId: string) => provider.uploadFiles(pageId, takeover, { type: "upload", selector: "#file", paths: [path] }, {
        documentId, assertCurrent: () => undefined, markDispatched: () => undefined
      });
      const selected = () => page.locator("#file").evaluate((element) => (element as HTMLInputElement).files?.[0]?.text());
      await expect(upload(originalDocument)).rejects.toThrow(/upload document/u);
      await expect(selected()).resolves.toBeUndefined();
      await expect(upload(replacementDocument)).resolves.toBeUndefined();
      await expect(selected()).resolves.toBe("private upload contents");
    } finally {
      await provider.stop().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it.skipIf(process.env.JOKO_BROWSER_EXECUTABLE === undefined)("settles Chromium history navigation while a new document still waits for DOM readiness", async () => {
    const root = await mkdtemp(join(tmpdir(), "joko-browser-document-load-"));
    const navigations: string[] = [];
    const provider = new BrowserProvider({
      executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, targetMode: "external",
      profileDirectories: { sidebar: join(root, "sidebar"), external: join(root, "external") },
      downloadDirectory: join(root, "downloads"), uploadRoots: [],
      onActivity: activity => { if (activity.type === "navigation") navigations.push(activity.detail); }
    });
    let releaseScript: (() => void) | undefined;
    const scriptGate = new Promise<void>(resolve => { releaseScript = resolve; });
    try {
      await provider.start();
      const [initial] = await provider.listPages();
      if (initial === undefined) throw new Error("Chromium did not expose a Browser page.");
      const pageId = initial.id;
      const takeover = await provider.beginHumanTakeover({ providerId: provider.id, pageId, generation: provider.generation, owner: "owner" });
      const page = await provider.runHumanTakeoverOperation(takeover, async nativePage => nativePage);
      const origin = "https://navigation.example.test";
      const requests: string[] = [];
      const domReadyUrls: string[] = [];
      page.on("domcontentloaded", () => { domReadyUrls.push(page.url()); });
      await page.route(`${origin}/**`, async route => {
        const pathname = new URL(route.request().url()).pathname;
        requests.push(pathname);
        if (pathname === "/start") return route.fulfill({ contentType: "text/html", body:
          '<!doctype html><title>Same document</title><button onclick="history.pushState({}, \'\', \'/history\')">Change route</button>'
          + '<div style="height:1600px"></div><h2 id="install">Install</h2><div style="height:800px"></div>' });
        if (pathname === "/replacement") return route.fulfill({ contentType: "text/html", body:
          '<!doctype html><title>New document</title><script defer src="/pending.js"></script>' });
        if (pathname === "/pending.js") {
          await scriptGate;
          return route.fulfill({ contentType: "text/javascript", body: "window.replacementLoaded = true;" });
        }
        return route.abort();
      });
      await page.goto(`${origin}/start`, { waitUntil: "domcontentloaded" });
      const originalDocumentId = provider.uploadDocumentId(pageId);
      const button = await page.getByRole("button", { name: "Change route" }).boundingBox();
      const viewport = page.viewportSize();
      if (button === null || viewport === null) throw new Error("The Chromium page has no visible button or viewport.");
      await provider.performHumanTakeoverAction(takeover, {
        type: "mouseClick", button: "primary",
        normalizedX: (button.x + button.width / 2) / (viewport.width - 1),
        normalizedY: (button.y + button.height / 2) / (viewport.height - 1)
      });
      const state = async () => (await provider.listPages()).find(candidate => candidate.id === pageId);
      await vi.waitFor(async () => expect(await state()).toMatchObject({
        url: `${origin}/history`, title: "Same document", state: "ready", canGoBack: true
      }), { timeout: 6_000 });
      expect(requests.filter(path => path !== "/favicon.ico")).toEqual(["/start"]);
      expect(domReadyUrls).toEqual([`${origin}/start`]);
      expect(navigations.filter(url => url === `${origin}/history`)).toHaveLength(1);
      expect(provider.uploadDocumentId(pageId)).not.toBe(originalDocumentId);
      expect(provider.currentHumanTakeover()).toMatchObject(takeover);

      await provider.performHumanTakeoverAction(takeover, { type: "navigate", url: `${origin}/history#install` });
      expect(page.url()).toBe(`${origin}/history#install`);
      await vi.waitFor(async () => expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0), { timeout: 6_000 });
      expect(await state()).toMatchObject({ url: `${origin}/history`, state: "ready" });
      expect(requests.filter(path => path !== "/favicon.ico")).toEqual(["/start"]);
      expect(domReadyUrls).toEqual([`${origin}/start`]);

      await provider.performHumanTakeoverAction(takeover, { type: "navigate", url: `${origin}/replacement` });
      await vi.waitFor(() => expect(requests).toContain("/pending.js"), { timeout: 6_000 });
      expect(await state()).toMatchObject({ url: `${origin}/replacement`, state: "loading" });
      expect(domReadyUrls).toEqual([`${origin}/start`]);
      releaseScript?.();
      await page.waitForLoadState("domcontentloaded");
      expect(await state()).toMatchObject({ title: "New document", state: "ready" });
      expect(domReadyUrls).toEqual([`${origin}/start`, `${origin}/replacement`]);
    } finally {
      releaseScript?.();
      await provider.stop().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects unsafe URLs and out-of-bound action inputs before dispatch", async () => {
    const value = await primitiveFixture();
    try {
      const invalid: BrowserAction[] = [
        { type: "navigate", url: "file:///private/secret" },
        { type: "doubleClick", selector: "" },
        { type: "hotkey", key: "Control+L" },
        { type: "scroll", deltaX: Number.POSITIVE_INFINITY, deltaY: 0 },
        { type: "resize", width: 0, height: 720 },
        { type: "wait", milliseconds: 30_001 }
      ];
      for (const action of invalid) {
        await expect(value.provider.act(value.pageId, value.lease, action)).rejects.toThrow();
      }
      expect(value.context.page.operations).toEqual([]);
    } finally {
      await value.cleanup();
    }
  });

  it("covers coordinate, gradual input, conditional wait, multi-select, and forward actions", async () => {
    const value = await primitiveFixture();
    try {
      await value.provider.act(value.pageId, value.lease, {
        type: "clickCoords", x: 42, y: 84, button: "middle", doubleClick: true
      });
      await value.provider.act(value.pageId, value.lease, {
        type: "type", selector: "#query", text: "gradual", slowly: true, delayMs: 25
      });
      await value.provider.act(value.pageId, value.lease, {
        type: "wait", selector: ".ready", url: "**/done", text: "Next item", textGone: "Loading", loadState: "networkidle", timeoutMs: 2_000
      });
      await value.provider.act(value.pageId, value.lease, {
        type: "select", selector: "#choices", values: ["one", "two"]
      });
      await value.provider.act(value.pageId, value.lease, { type: "forward" });

      expect(value.context.page.operations).toEqual([
        { kind: "clickCoords", width: 42, height: 84, button: "middle", clickCount: 2 },
        { kind: "fill", selector: "#query", text: "" },
        { kind: "pressSequentially", selector: "#query", text: "gradual", milliseconds: 25 },
        { kind: "waitFor", selector: "text=Next item" },
        { kind: "waitFor", selector: "text=Loading" },
        { kind: "waitFor", selector: ".ready" },
        { kind: "waitForURL", url: "**/done" },
        { kind: "waitForLoadState", key: "networkidle" },
        { kind: "select", selector: "#choices", text: ["one", "two"] },
        { kind: "forward" }
      ]);
    } finally {
      await value.cleanup();
    }
  });

  it("resolves fresh snapshot refs and semantic element queries without exposing page internals", async () => {
    const value = await primitiveFixture();
    try {
      const snapshot = await value.provider.snapshot(value.pageId, value.lease, { maxChars: 10_000 });
      expect(snapshot.aria).toContain("[ref=r1]");
      expect(value.provider.resolveElementSelector(value.pageId, { ref: "r1" })).toBe("role=button[name=\"Continue\"]");
      expect(value.provider.resolveElementSelector(value.pageId, {
        query: { role: "button", name: "Continue", index: 1 }
      })).toBe("role=button[name=\"Continue\"] >> nth=1");
      expect(() => value.provider.resolveElementSelector(value.pageId, { ref: "stale" })).toThrow(/stale|unknown/u);
      await value.provider.snapshot(value.pageId, value.lease, { frame: "iframe[name=content]" });
      await value.provider.extract(value.pageId, value.lease, { fields: { title: "h2" } }, 1_000, "iframe[name=content]");
      expect(value.context.page.operations).toEqual(expect.arrayContaining([
        { kind: "frame", selector: "iframe[name=content]" }
      ]));
    } finally {
      await value.cleanup();
    }
  });

  it("double-fences snapshots across release, stale generations, and interrupt recovery", async () => {
    const released = await primitiveFixture();
    try {
      await released.provider.releaseAgentLease(released.lease);
      await expect(released.provider.snapshot(released.pageId, released.lease)).rejects.toThrow();
    } finally {
      await released.cleanup();
    }

    const interrupted = await primitiveFixture();
    try {
      let started!: () => void;
      const entered = new Promise<void>((resolve) => { started = resolve; });
      interrupted.context.page.screenshotStarted = started;
      interrupted.context.page.screenshotGate = new Promise<void>(() => undefined);
      const snapshot = interrupted.provider.snapshot(interrupted.pageId, interrupted.lease);
      await entered;
      await interrupted.provider.recover();
      await expect(snapshot).rejects.toThrow();
      await expect(interrupted.provider.snapshot(interrupted.pageId, interrupted.lease)).rejects.toThrow();
    } finally {
      await interrupted.cleanup();
    }
  });
});

describe("BrowserProvider safe read primitives", () => {
  it("waits only for the next matching response and removes listeners on timeout, abort, stop, and recovery", async () => {
    const value = await primitiveFixture();
    try {
      value.context.page.emit("response", fakeResponse("https://example.test/api/items", "historical"));
      const future = value.provider.readResponseBody(value.pageId, value.lease, "*/api/*", 100, 1_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(value.context.page.listenerCount("response")).toBe(1);
      value.context.page.emit("response", fakeResponse("https://example.test/assets/logo.png", "ignored"));
      value.context.page.emit("response", fakeResponse("https://example.test/api/items", "future body"));
      await expect(future).resolves.toMatchObject({
        url: "https://example.test/api/items",
        status: 200,
        body: "future body",
        truncated: false
      });
      expect(value.context.page.listenerCount("response")).toBe(0);

      await expect(value.provider.readResponseBody(value.pageId, value.lease, "missing", 100, 5))
        .rejects.toThrow(/timed out/u);
      expect(value.context.page.listenerCount("response")).toBe(0);

      const abort = new AbortController();
      const aborted = value.provider.readResponseBody(value.pageId, value.lease, "later", 100, 1_000, abort.signal);
      await Promise.resolve();
      abort.abort(new Error("caller cancelled"));
      await expect(aborted).rejects.toThrow("caller cancelled");
      expect(value.context.page.listenerCount("response")).toBe(0);

      const stopped = value.provider.readResponseBody(value.pageId, value.lease, "later", 100, 1_000);
      await Promise.resolve();
      const stop = value.provider.stop();
      await expect(stopped).rejects.toThrow();
      await stop;
      expect(value.context.page.listenerCount("response")).toBe(0);
    } finally {
      await value.cleanup();
    }

    const recovered = await primitiveFixture();
    try {
      const pending = recovered.provider.readResponseBody(recovered.pageId, recovered.lease, "later", 100, 1_000);
      await Promise.resolve();
      expect(recovered.context.page.listenerCount("response")).toBe(1);
      recovered.context.keepPageOpenOnClose = true;
      await recovered.provider.recover();
      await expect(pending).rejects.toThrow(/interrupted/u);
      expect(recovered.context.page.listenerCount("response")).toBe(0);
    } finally {
      recovered.context.keepPageOpenOnClose = false;
      await recovered.cleanup();
    }
  });

  it("returns screenshot-only and PDF bytes under configured output bounds", async () => {
    const value = await primitiveFixture({ maximumScreenshotBytes: 4, maximumPdfBytes: 4 });
    try {
      const screenshot = await value.provider.captureScreenshot(value.pageId, value.lease, { fullPage: true });
      const pdf = await value.provider.capturePdf(value.pageId, value.lease);
      expect([...screenshot]).toEqual([1, 2, 3, 4]);
      expect([...pdf]).toEqual([5, 6, 7, 8]);
      expect(value.context.page.lastScreenshotOptions).toMatchObject({
        type: "png",
        animations: "disabled",
        caret: "hide",
        fullPage: true
      });

      value.context.page.screenshotBytes = Uint8Array.from([1, 2, 3, 4, 5]);
      value.context.page.pdfBytes = Uint8Array.from([1, 2, 3, 4, 5]);
      await expect(value.provider.captureScreenshot(value.pageId, value.lease)).rejects.toThrow(/byte limit/u);
      await expect(value.provider.capturePdf(value.pageId, value.lease)).rejects.toThrow(/byte limit/u);
    } finally {
      await value.cleanup();
    }
  });

  it("captures load diagnostics before the first console read and binds a page only once", async () => {
    const value = await primitiveFixture();
    const { page } = value.context;
    const emit = (text: string) => page.emit("console", { type: () => "error", text: () => text });
    const read = () => value.provider.readConsoleMessages(value.pageId, value.lease, { clear: true });
    try {
      value.context.emit("page", page);
      value.context.emit("page", page);
      expect(page.listenerCount("console")).toBe(1);
      emit("opened");
      vi.spyOn(page, "goto").mockImplementation(async url => {
        page.forceUrl(url);
        emit("navigation");
        return null;
      });
      await value.provider.act(value.pageId, value.lease, { type: "navigate", url: "https://example.test/next" });
      expect((await read()).map(message => message.text)).toEqual(["opened", "navigation"]);
      await expect(read()).resolves.toEqual([]);
      page.forceUrl("file:///private.txt");
      emit("private");
      page.forceUrl("https://example.test/next");
      emit("later");
      expect((await read()).map(message => message.text)).toEqual(["later"]);
    } finally { await value.cleanup(); }
  });

  it("retains a bounded console snapshot with credential-shaped content redacted", async () => {
    const value = await primitiveFixture({ maximumConsoleMessages: 2 });
    try {
      value.context.page.emit("console", { type: () => "log", text: () => "discarded oldest" });
      value.context.page.emit("console", {
        type: () => "warning",
        text: () => "Authorization: Bearer top-secret-value\npassword=hunter2"
      });
      value.context.page.emit("console", {
        type: () => "info",
        text: () => "https://user:pass@example.com/callback?access_token=oauth-value"
      });

      const messages = await value.provider.readConsoleMessages(value.pageId, value.lease);
      expect(messages.map((message) => message.level)).toEqual(["warning", "info"]);
      const published = JSON.stringify(messages);
      expect(published).not.toContain("top-secret-value");
      expect(published).not.toContain("hunter2");
      expect(published).not.toContain("user:pass");
      expect(published).not.toContain("oauth-value");
      expect(published).toContain("redacted");
      await expect(value.provider.readConsoleMessages(value.pageId, value.lease, { limit: 3 })).rejects.toThrow();
    } finally {
      await value.cleanup();
    }
  });

  it("retains HTTP(S)-only request summaries without inspecting headers, cookies, or bodies", async () => {
    const value = await primitiveFixture({ maximumHttpRequestSummaries: 2 });
    try {
      let forbiddenReads = 0;
      const request = (url: string, method = "GET", resourceType = "fetch", navigation = false) => ({
        url: () => url,
        method: () => method,
        resourceType: () => resourceType,
        isNavigationRequest: () => navigation,
        allHeaders: () => { forbiddenReads += 1; throw new Error("must not read headers"); },
        postData: () => { forbiddenReads += 1; throw new Error("must not read bodies"); }
      });
      value.context.page.emit("request", request("https://example.com/discarded"));
      value.context.page.emit("request", request("https://user:pass@example.com/api?token=network-secret", "POST"));
      value.context.page.emit("request", request("https://example.com/document", "GET", "document", true));
      value.context.page.emit("request", request("data:text/plain,private"));

      const summaries = await value.provider.readHttpRequestSummaries(value.pageId, value.lease);
      expect(summaries).toHaveLength(2);
      expect(summaries[0]).toMatchObject({ method: "POST", resourceType: "fetch", navigation: false });
      expect(summaries[1]).toMatchObject({ method: "GET", resourceType: "document", navigation: true });
      expect(forbiddenReads).toBe(0);
      const published = JSON.stringify(summaries);
      expect(published).not.toContain("user:pass");
      expect(published).not.toContain("network-secret");
      expect(published).not.toMatch(/headers|cookie|body/iu);
    } finally {
      await value.cleanup();
    }
  });

  it("fences every safe read when its agent lease is released", async () => {
    const value = await primitiveFixture();
    try {
      await value.provider.releaseAgentLease(value.lease);
      await expect(value.provider.captureScreenshot(value.pageId, value.lease)).rejects.toThrow(/lease/iu);
      await expect(value.provider.capturePdf(value.pageId, value.lease)).rejects.toThrow(/lease/iu);
      await expect(value.provider.readConsoleMessages(value.pageId, value.lease)).rejects.toThrow(/lease/iu);
      await expect(value.provider.readHttpRequestSummaries(value.pageId, value.lease)).rejects.toThrow(/lease/iu);
    } finally {
      await value.cleanup();
    }
  });

  it("blocks restored local or internal pages while allowing an HTTP(S) recovery navigation", async () => {
    const value = await primitiveFixture();
    try {
      value.context.page.forceUrl("file:///private/credential.txt");
      expect(await value.provider.listPages()).toMatchObject([{ url: "about:blank", title: "" }]);
      await expect(value.provider.captureScreenshot(value.pageId, value.lease)).rejects.toThrow(/HTTP\(S\)/u);
      await expect(value.provider.capturePdf(value.pageId, value.lease)).rejects.toThrow(/HTTP\(S\)/u);
      await expect(value.provider.inspectLoginFields(value.pageId, value.lease)).rejects.toThrow(/HTTP\(S\)/u);
      await expect(value.provider.readConsoleMessages(value.pageId, value.lease)).rejects.toThrow(/HTTP\(S\)/u);
      await expect(value.provider.readHttpRequestSummaries(value.pageId, value.lease)).rejects.toThrow(/HTTP\(S\)/u);
      await expect(value.provider.act(value.pageId, value.lease, { type: "click", selector: "body" })).rejects.toThrow(/HTTP\(S\)/u);

      await value.provider.act(value.pageId, value.lease, { type: "navigate", url: "https://example.com/recovered" });
      await expect(value.provider.captureScreenshot(value.pageId, value.lease)).resolves.toBeInstanceOf(Uint8Array);
    } finally {
      await value.cleanup();
    }
  });

  it("bounds evaluation, extraction, response bodies, dialogs, and public resource capture", async () => {
    const value = await primitiveFixture();
    try {
      value.context.page.forceUrl("https://example.com/");
      value.context.page.evaluateResult = {
        title: "Safe",
        access_token: "must-not-publish",
        path: "D:\\private\\account\\note.txt"
      };
      const evaluated = await value.provider.evaluatePage(value.pageId, value.lease, "() => ({ title: document.title })");
      expect(value.context.page.lastReadPlan).toEqual({ kind: "record", fields: [["title", { kind: "title" }]] });
      expect(JSON.stringify(evaluated)).not.toContain("must-not-publish");
      expect(JSON.stringify(evaluated)).not.toContain("D:\\private");
      await value.provider.evaluatePage(value.pageId, value.lease,
        "() => ({ ready: document.readyState === 'complete', heading: document.querySelector('main h1')?.innerText })");
      expect(value.context.page.lastReadPlan).toEqual({ kind: "record", fields: [
        ["ready", { kind: "equals", left: { kind: "readyState" }, right: { kind: "literal", value: "complete" } }],
        ["heading", { kind: "text", selector: "main h1" }]
      ] });
      value.context.page.evaluateResult = Array.from({ length: 1_001 }, (_, index) => index);
      await expect(value.provider.evaluatePage(value.pageId, value.lease, "() => []"))
        .resolves.toContain("[truncated 1 items]");
      value.context.page.evaluateResult = Object.fromEntries(
        Array.from({ length: 1_001 }, (_, index) => [`field_${String(index).padStart(4, "0")}`, index])
      );
      await expect(value.provider.evaluatePage(value.pageId, value.lease, "() => ({})"))
        .resolves.toMatchObject({ "[truncated fields]": 1 });
      value.context.page.evaluateResult = {
        title: "Safe",
        access_token: "must-not-publish",
        path: "D:\\private\\account\\note.txt"
      };
      expect(() => value.provider.evaluatePage(
        value.pageId,
        value.lease,
        "() => document.cookie"
      )).toThrow(/credential|storage/u);
      expect(() => value.provider.evaluatePage(
        value.pageId, value.lease, "() => document.title.toUpperCase()"
      )).toThrow(/visible-page reads/u);
      await expect(value.provider.evaluateBundledRecipe(
        value.pageId,
        value.lease,
        "() => { const value = document.cookie; return { used: Boolean(value) }; }"
      )).resolves.toMatchObject({ access_token: "[redacted]" });

      const extracted = await value.provider.extract(value.pageId, value.lease, {
        multiple: true,
        fields: { title: "h2", href: { selector: "a", type: "href" } },
        limit: 2
      });
      expect(extracted).toMatchObject({ ok: true, count: 1 });

      const bodyPromise = value.provider.readResponseBody(value.pageId, value.lease, "*/api/*", 1_000);
      await Promise.resolve();
      value.context.page.emit("response", {
        url: () => "https://example.com/api/items",
        status: () => 200,
        text: async () => '{"name":"visible","access_token":"must-not-publish"}',
        headerValue: async () => "application/json"
      });
      const body = await bodyPromise;
      expect(body.body).toContain("visible");
      expect(body.body).not.toContain("must-not-publish");

      let accepted = false;
      value.context.page.emit("dialog", {
        type: () => "confirm",
        message: () => "Continue?",
        defaultValue: () => "",
        accept: async () => { accepted = true; },
        dismiss: async () => undefined
      });
      const [dialog] = await value.provider.listDialogs(value.pageId, value.lease);
      expect(dialog).toMatchObject({ type: "confirm", message: "Continue?" });
      await value.provider.handleDialog(value.pageId, value.lease, { dialogId: dialog?.id, accept: true });
      expect(accepted).toBe(true);

      const resource = await value.provider.captureResource(
        value.pageId,
        value.lease,
        "https://cdn.example.com/files/report.txt"
      );
      expect(Buffer.from(resource.bytes).toString()).toBe("resource");
      expect(resource).toMatchObject({ fileName: "report.txt", mediaType: "text/plain" });
      expect(() => value.provider.captureResource(value.pageId, value.lease, "http://127.0.0.1/private"))
        .toThrow(/public/u);
    } finally {
      await value.cleanup();
    }
  });
});

function fakeResponse(url: string, body: string): Response {
  return {
    url: () => url,
    status: () => 200,
    headerValue: async (name: string) => name.toLowerCase() === "content-type" ? "application/json" : null,
    text: async () => body
  } as unknown as Response;
}
