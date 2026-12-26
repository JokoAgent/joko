import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserLease, BrowserPageState, BrowserProvider } from "@joko/tool-browser";

import type { ArtifactStore } from "./artifact-store.js";
import { BUILTIN_BROWSER_RECIPES, BUILTIN_BROWSER_SITE_GUIDES } from "./browser-builtin-catalog.js";
import { lintBrowserOutput } from "./browser-result-cache.js";
import { BrowserToolBridgeProvider, normalizeUnifiedBrowserArgs } from "./browser-tool-bridge.js";
import type { BrowserTransferCoordinator } from "./browser-transfers.js";
import type { OperationalBrowserState } from "./operational-browser-state.js";
import type { UserBrowserBackend, UserBrowserCallRequest, UserBrowserCallResult } from "./browser-extension/user-browser-backend.js";
import { clearSecretPages, markSecretEntered } from "./input-handoff/secretTaint.js";

function createMockBridge(options: {
  pages?: BrowserPageState[];
  activeMode?: () => "external" | "sidebar" | "user-browser";
  userBrowser?: UserBrowserBackend;
  state?: OperationalBrowserState;
  adapterFetch?: typeof fetch;
} = {}) {
  const pages: BrowserPageState[] = options.pages ? [...options.pages] : [
    { id: "page-1", url: "https://example.test/start", title: "Start", state: "ready" }
  ];
  const lease: BrowserLease = {
    id: "lease-1",
    owner: "agent",
    mode: "agent",
    providerId: "browser-1",
    generation: 1,
    acquiredAt: Date.now(),
    expiresAt: Date.now() + 60_000
  };
  const actions: unknown[] = [];

  const browser = {
    id: "browser-1",
    generation: 1,
    running: true,
    targetMode: "external",
    proxyState: () => ({ mode: "direct" }),
    captureStartOptions: () => ({}),
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    acquireAgentLease: vi.fn(() => lease),
    releaseAgentLease: vi.fn(async () => undefined),
    listPages: vi.fn(async () => [...pages]),
    resolvePageId: vi.fn((id?: string) => id ?? pages[0]!.id),
    resolveElementSelector: vi.fn((_pageId: string, query: { selector?: string; ref?: string }) => query.selector ?? `[data-ref="${query.ref ?? "e1"}"]`),
    createPage: vi.fn(async (_lease: BrowserLease, url?: string) => {
      const created: BrowserPageState = {
        id: `page-${pages.length + 1}`,
        url: url ?? "about:blank",
        title: "Opened",
        state: "ready"
      };
      pages.push(created);
      return created;
    }),
    closePage: vi.fn(async () => undefined),
    focusPage: vi.fn(async () => pages[0]!),
    snapshot: vi.fn(async (pageId: string) => ({
      page: pages.find(p => p.id === pageId) ?? pages[0]!,
      aria: "- document\n  - heading \"Sign in\"",
      screenshot: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWP4P4Ph/wwGAA0mAy+pQWBxAAAAAElFTkSuQmCC", "base64")
    })),
    captureScreenshot: vi.fn(async () => Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWP4P4Ph/wwGAA0mAy+pQWBxAAAAAElFTkSuQmCC", "base64")),
    capturePdf: vi.fn(async () => new Uint8Array([37, 80, 68, 70])),
    readConsoleMessages: vi.fn(async () => []),
    readHttpRequestSummaries: vi.fn(async () => []),
    readResponseBody: vi.fn(async () => ({ url: "https://example.test/", status: 200, body: "{}" })),
    extract: vi.fn(async () => ({
      ok: true as const,
      count: 2,
      records: [
        { title: "<b>Alpha</b>", note: "" },
        { title: "<b>Alpha</b>", note: "" }
      ]
    })),
    act: vi.fn(async (pageId: string, _lease: BrowserLease, action: unknown) => {
      actions.push(action);
      return pages.find(p => p.id === pageId) ?? pages[0]!;
    }),
    inspectLoginFields: vi.fn(async () => ({ password: false, code: false })),
    evaluatePage: vi.fn(async () => ({ password: false, code: false })),
    evaluateBundledRecipe: vi.fn(async () => ({ ok: true })),
    checkPageGuard: vi.fn(async () => true),
    listDialogs: vi.fn(async () => []),
    handleDialog: vi.fn(async () => undefined),
    readPageText: vi.fn(async () => ({ ok: true, url: "https://example.test/", title: "Example", text: "Hello", length: 5, found: true })),
    runCdpCommands: vi.fn(async () => ({ ok: true, targetId: "page-1", results: [] }))
  } as unknown as BrowserProvider;

  const artifacts = {
    maximumBlobBytes: 10 * 1024 * 1024,
    ingestBytes: vi.fn(async () => ({
      id: "art-1",
      sha256: "a".repeat(64),
      byteLength: 4,
      mimeType: "image/png",
      fileName: "shot.png"
    })),
    get: vi.fn()
  } as unknown as ArtifactStore;

  const transfers = {
    list: vi.fn(() => []),
    fenceBeforeGeneration: vi.fn()
  } as unknown as BrowserTransferCoordinator;

  const bridge = new BrowserToolBridgeProvider({
    browser,
    artifacts,
    transfers,
    ...(options.state ? { state: options.state } : {}),
    activeMode: options.activeMode,
    userBrowser: options.userBrowser,
    adapterFetch: options.adapterFetch
  });

  return { bridge, browser, actions, pages };
}

describe("isolated browser render admission", () => {
  it("reports an unavailable renderer in every mode without starting a browser or touching the extension", async () => {
    for (const mode of ["sidebar", "external", "user-browser"] as const) {
      const { bridge, browser } = createMockBridge({ activeMode: () => mode });
      const result = await bridge.callTool("call_tool", { name: "browser", args: { action: "render", html: "<h1>Draft</h1>" } });
      expect(result.isError).toBe(true);
      expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
        action: "render", errorCode: "BROWSER_RENDER_UNAVAILABLE"
      });
      expect(browser.start).not.toHaveBeenCalled();
      expect(browser.acquireAgentLease).not.toHaveBeenCalled();
    }
  });

  it("preflights misplaced render inputs before any step and never routes render to a node", async () => {
    const { bridge, browser } = createMockBridge();
    for (const last of [{ action: "render", html: "<main/>" }, { action: "tabs", waitMs: 200 }]) {
      await expect(bridge.callTool("browser", { action: "batch", steps: [
        { action: "open", url: "https://example.test/first" }, last
      ] })).rejects.toThrow(/render/);
    }
    const result = await bridge.callTool("browser", { action: "render", target: "node", node: "remote", htmlPath: "draft.html" });
    expect(result.structuredContent).toMatchObject({ ok: false, errorCode: "BROWSER_RUNTIME_INVALID_REQUEST" });
    expect(browser.createPage).not.toHaveBeenCalled();
    expect(browser.acquireAgentLease).not.toHaveBeenCalled();
  });
});

afterEach(() => {
  clearSecretPages();
});

describe("Browser D4-4B-B3: lintBrowserOutput, normalizeUnifiedBrowserArgs, loginWall, sameSiteTabs, and expanded catalog", () => {
  it("lints duplicate records, empty fields, and raw HTML markup without flagging clean rows", () => {
    expect(lintBrowserOutput([
      { title: "Clean", url: "https://example.test/1" },
      { title: "Clean 2", url: "https://example.test/2" }
    ])).toEqual([]);

    expect(lintBrowserOutput({
      records: [
        { title: "<em>Raw</em>", author: "" },
        { title: "<em>Raw</em>", author: null }
      ]
    }).sort()).toEqual(["empty_fields", "markup"]);

    expect(lintBrowserOutput({
      items: [
        { title: "Same", score: 1 },
        { title: "Same", score: 1 }
      ]
    })).toEqual(["duplicate_records"]);
  });

  it("normalizes act wait timeMs->timeoutMs with conditions and top-level extract shorthand", async () => {
    const normalizedWait = normalizeUnifiedBrowserArgs({
      action: "act",
      targetId: "page-1",
      request: { kind: "wait", selector: "#ready", timeMs: 4_000 }
    });
    expect(normalizedWait).toEqual({
      action: "act",
      targetId: "page-1",
      request: { kind: "wait", selector: "#ready", timeoutMs: 4_000 }
    });

    const plainSleep = normalizeUnifiedBrowserArgs({
      action: "act",
      targetId: "page-1",
      request: { kind: "wait", timeMs: 500 }
    });
    expect(plainSleep).toEqual({
      action: "act",
      targetId: "page-1",
      request: { kind: "wait", timeMs: 500 }
    });

    const { bridge, actions, browser } = createMockBridge();

    const waitRes = await bridge.callTool("browser", {
      action: "act",
      targetId: "page-1",
      request: { kind: "wait", selector: "#loaded", timeMs: 2_500 }
    });
    expect(waitRes.isError).toBe(false);
    expect(actions).toContainEqual({ type: "wait", selector: "#loaded", timeoutMs: 2_500 });

    const extractRes = await bridge.callTool("browser", {
      action: "extract",
      targetId: "page-1",
      from: "article.card",
      multiple: true,
      limit: 5,
      fields: { title: "h2" }
    });
    expect(extractRes.isError).toBe(false);
    expect(browser.extract).toHaveBeenCalledWith(
      "page-1",
      expect.anything(),
      { from: "article.card", multiple: true, limit: 5, fields: { title: "h2" } },
      undefined,
      undefined
    );
    expect((extractRes.structuredContent as { data?: { advisory?: string[] } }).data?.advisory?.sort())
      .toEqual(["duplicate_records", "empty_fields", "markup"]);

    const batchRes = await bridge.callTool("browser", {
      action: "batch",
      targetId: "page-1",
      steps: [
        { action: "act", request: { kind: "wait", loadState: "load", timeMs: 1_500 } },
        { action: "extract", fields: { heading: "h1" } }
      ]
    });
    expect(batchRes.isError).toBe(false);
    expect(actions).toContainEqual({ type: "wait", loadState: "load", timeoutMs: 1_500 });
  });

  it("normalizes list aliases, evaluate expressions and extraction selectors through the browser bridge", async () => {
    const { bridge, browser } = createMockBridge();
    for (const action of ["list", "list_tabs", "listTabs"]) {
      expect((await bridge.callTool("browser", { action })).structuredContent).toMatchObject({ ok: true, action: "tabs" });
    }
    const request = Object.freeze({ kind: "evaluate", expression: "() => document.title" });
    expect((await bridge.callTool("browser", { action: "act", targetId: "page-1", request })).isError).toBe(false);
    expect(browser.evaluatePage).toHaveBeenCalledWith("page-1", expect.anything(), request.expression, undefined);
    const fields = { title: ".title" };
    const extract = Object.freeze({ fields });
    const batch = await bridge.callTool("browser", { action: "batch", targetId: "page-1", steps: [
      { action: "list_tabs" }, { action: "extract", extract, itemSelector: "article", limit: 6 },
      { action: "extract", fields, selector: "li", list: false, limit: 3 }
    ] });
    expect(batch.isError).toBe(false);
    expect(browser.extract).toHaveBeenCalledWith("page-1", expect.anything(), { fields, from: "article", multiple: true, limit: 6 }, undefined, undefined);
    expect(browser.extract).toHaveBeenCalledWith("page-1", expect.anything(), { fields, from: "li", multiple: false, limit: 3 }, undefined, undefined);
    expect(extract).toEqual({ fields });
  });

  it("rejects ambiguous extraction aliases before any batch step is dispatched", async () => {
    const { bridge, browser } = createMockBridge();
    const fields = { name: "h1" };
    for (const extra of [
      { from: "article", itemSelector: "article" }, { selector: ".row", extract: { from: "li" } },
      { multiple: false, list: false }, { extract: { fields } }, { limit: 1, extract: { limit: 2 } }
    ]) {
      await expect(bridge.callTool("browser", { action: "batch", steps: [
        { action: "open", url: "https://example.test/" }, { action: "extract", fields, ...extra }
      ] })).rejects.toThrow(/extract\./u);
    }
    expect(browser.createPage).not.toHaveBeenCalled();
    expect(browser.extract).not.toHaveBeenCalled();
  });

  it("detects password and one-time-code login walls on snapshot and afterSnapshot without evaluating secret pages", async () => {
    const { bridge, browser } = createMockBridge({
      pages: [{ id: "page-1", url: "https://auth.example.test/login", title: "Sign in", state: "ready" }]
    });
    vi.mocked(browser.inspectLoginFields).mockResolvedValue({ password: true, code: true });

    const snap = await bridge.callTool("browser", { action: "snapshot", targetId: "page-1" });
    expect(snap.isError).toBe(false);
    const snapData = (snap.structuredContent as { data?: { loginWall?: { fields: string[]; hint: string } } }).data;
    expect(snapData?.loginWall?.fields).toEqual(["password", "one-time-code"]);
    expect(snapData?.loginWall?.hint).toContain("request_input_handoff");
    expect(snapData?.loginWall?.hint.toLowerCase()).not.toContain("cindy");

    const navWithSnap = await bridge.callTool("browser", {
      action: "navigate",
      targetId: "page-1",
      url: "https://auth.example.test/login",
      afterSnapshot: {}
    });
    expect(navWithSnap.isError).toBe(false);
    const afterData = (navWithSnap.structuredContent as { data?: { afterSnapshot?: { loginWall?: { fields: string[] } } } }).data;
    expect(afterData?.afterSnapshot?.loginWall?.fields).toEqual(["password", "one-time-code"]);

    expect(browser.inspectLoginFields).toHaveBeenCalledTimes(2);
    vi.mocked(browser.inspectLoginFields).mockClear();
    markSecretEntered("https://auth.example.test/login");
    const secretSnap = await bridge.callTool("browser", { action: "snapshot", targetId: "page-1" });
    expect(secretSnap.isError).toBe(false);
    expect(browser.evaluatePage).not.toHaveBeenCalled();
    expect(browser.inspectLoginFields).not.toHaveBeenCalled();
    expect((secretSnap.structuredContent as { data?: Record<string, unknown> }).data?.["loginWall"]).toBeUndefined();
  });

  it("keeps typed extension failures, skips private handoffs, and closes only its transient read tabs", async () => {
    const calls: UserBrowserCallRequest[] = [];
    const call = vi.fn(async (req: UserBrowserCallRequest): Promise<UserBrowserCallResult> => {
      calls.push(req);
      const action = req.action;
      if (action === "open") return { ok: true, action, data: { targetId: req.url?.includes("/one") ? "first" : "denied" } };
      if (action === "close") return req.targetId === "first"
        ? { ok: false, action, errorCode: "BROWSER_RUNTIME_ACTION_FAILED", message: "Tab owner changed." }
        : { ok: true, action };
      if (action === "act") return { ok: true, action, data: { result: { code: true } } };
      if (action === "read" && req.targetId === "denied") return { ok: false, action, errorCode: "BROWSER_RUNTIME_ACTION_FAILED",
        message: "Reading is blocked", data: { error: "POLICY_DENIED", reason: "This profile is blocked. ".repeat(36) } };
      if (action === "read") return { ok: true, action, data: { result: {
        ok: true, url: "https://example.test/one", title: "Short", readyState: "complete", length: 5, text: "Hello", found: true, capped: true
      } } };
      if (action === "extract") return { ok: true, action, data: { count: 1, records: [{ heading: "Example" }] } };
      throw new Error("Unexpected action");
    });
    const { bridge } = createMockBridge({ activeMode: () => "user-browser", userBrowser: { call } as unknown as UserBrowserBackend });
    const mixed = await bridge.callTool("browser", { action: "read", pages: ["https://example.test/one", "https://example.test/two"] });
    expect(mixed.structuredContent).toMatchObject({ ok: true, data: { failed: 1, pages: [
      { ok: true, text: "Hello", truncated: true, hint: expect.stringContaining("selector"), targetId: "first", cleanupError: "Tab owner changed." },
      { ok: false, message: "Reading is blocked", error: "POLICY_DENIED", reason: "This profile is blocked. ".repeat(20) }
    ] } });
    expect(calls.filter(item => item.action === "close").map(item => item.targetId)).toEqual(["first", "denied"]);
    expect(calls.filter(item => item.action === "act")).toHaveLength(0);
    const denied = await bridge.callTool("browser", { action: "read", targetId: "denied" });
    expect(denied).toMatchObject({ isError: true, structuredContent: { errorCode: "BROWSER_RUNTIME_ACTION_FAILED",
      data: { error: "POLICY_DENIED", reason: "This profile is blocked. ".repeat(20) } } });
    const kept = await bridge.callTool("browser", { action: "read", targetId: "first" });
    expect(kept.structuredContent).toMatchObject({ data: { pages: [{ targetId: "first", loginWall: { fields: ["one-time-code"] } }] } });
    markSecretEntered("https://example.test/one");
    try {
      expect((await bridge.callTool("browser", { action: "read", targetId: "first" })).isError).toBe(true);
      expect(calls.filter(item => item.action === "act")).toHaveLength(1);
    } finally { clearSecretPages(); }
    const extracted = await bridge.callTool("browser", { action: "extract", targetId: "first", fields: { heading: "h1" } });
    expect(extracted.structuredContent).toMatchObject({ ok: true, data: { records: [{ heading: "Example" }] } });
    expect(calls.at(-1)).toMatchObject({ action: "extract", targetId: "first", extract: { fields: { heading: "h1" } } });
    expect(calls.filter(item => item.action === "close")).toHaveLength(2);
  });

  it("closes the temporary on-demand documentation tab without returning a redirected private page", async () => {
    const url = "https://docs.python.org/3/library/";
    let destination = "https://private.example.test/account";
    const closed: string[] = [];
    const call = async (req: UserBrowserCallRequest): Promise<UserBrowserCallResult> => {
      const { action } = req;
      if (action === "open" && req.url === url) return { ok: true, action, data: { targetId: "temporary" } };
      if (action === "read") return { ok: true, action, data: { result: { ok: true, url: destination, title: "Test",
        readyState: "complete", length: 5, text: "Hello", found: true } } };
      if (action !== "close") throw new Error("Unexpected action");
      closed.push(req.targetId!);
      return { ok: true, action };
    };
    const state = { assertSessionAuthority: vi.fn() } as unknown as OperationalBrowserState;
    const { bridge } = createMockBridge({ activeMode: () => "user-browser", userBrowser: { call } as unknown as UserBrowserBackend,
      state });
    const assertCurrent = vi.fn();
    const read = () => bridge.callTool("call_tool", { name: "browser", args: { action: "read", url } }, undefined, {
      generation: 1, sessionId: "task", targetId: "project", providerGeneration: 1, requestIdentity: "1".repeat(64),
      effectIdentity: "2".repeat(64), requestBodyHash: "sha256:" + "3".repeat(64), projectRead: true, assertCurrent
    });
    const refused = await read();
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("redirected outside");
    expect(JSON.stringify(refused.content)).not.toContain("Hello");
    expect(JSON.stringify(refused.content)).not.toContain(destination);
    destination = url;
    expect(JSON.stringify((await read()).content)).toContain("Hello");
    expect(assertCurrent).toHaveBeenCalled();
    expect(closed).toEqual(["temporary", "temporary"]);
  });

  it("closes earlier temporary tabs when opening another page is interrupted", async () => {
    const abort = new AbortController();
    const closed: string[] = [];
    let opened = 0;
    const call = vi.fn(async (req: UserBrowserCallRequest): Promise<UserBrowserCallResult> => {
      if (req.action === "open") {
        opened++;
        abort.abort(new Error("Reading canceled"));
        return { ok: true, action: req.action, data: { targetId: "temporary" } };
      }
      if (req.action === "close") closed.push(req.targetId!);
      return { ok: true, action: req.action };
    });
    const { bridge } = createMockBridge({ activeMode: () => "user-browser", userBrowser: { call } as unknown as UserBrowserBackend });
    await expect(bridge.callTool("browser", { action: "read", pages: ["https://one.test/", "https://two.test/"] },
      abort.signal)).rejects.toThrow("Reading canceled");
    expect(opened).toBe(1);
    expect(closed).toEqual(["temporary"]);
  });

  it("reports sameSiteTabs on open in local and user-browser modes while distinguishing user vs joko ownership", async () => {
    const { bridge } = createMockBridge({
      pages: [
        { id: "page-1", url: "https://docs.example.test/guide", title: "Existing Guide", state: "ready" },
        { id: "page-2", url: "https://other.example.test/home", title: "Other Site", state: "ready" }
      ]
    });

    const openedSame = await bridge.callTool("browser", { action: "open", url: "https://docs.example.test/api" });
    expect(openedSame.isError).toBe(false);
    const openedSameData = (openedSame.structuredContent as {
      data?: { sameSiteTabs?: Array<{ targetId: string; owner?: string }>; sameSiteHint?: string };
    }).data;
    expect(openedSameData?.sameSiteTabs).toEqual([
      { targetId: "page-1", url: "https://docs.example.test/guide", title: "Existing Guide", owner: "joko" }
    ]);
    expect(openedSameData?.sameSiteHint).toContain("prefer continuing on them");

    const openedFresh = await bridge.callTool("browser", { action: "open", url: "https://brandnew.example.test/" });
    expect(openedFresh.isError).toBe(false);
    expect((openedFresh.structuredContent as { data?: Record<string, unknown> }).data?.["sameSiteTabs"]).toBeUndefined();

    const userBrowserCalls: UserBrowserCallRequest[] = [];
    const fakeUserBrowser = {
      call: vi.fn(async (req: UserBrowserCallRequest): Promise<UserBrowserCallResult> => {
        userBrowserCalls.push(req);
        if (req.action === "open") {
          return { ok: true, action: "open", data: { targetId: "tab-new", url: "https://mail.example.test/inbox" } };
        }
        if (req.action === "tabs") {
          return {
            ok: true,
            action: "tabs",
            data: {
              tabs: [
                { targetId: "tab-new", url: "https://mail.example.test/inbox", title: "New", owner: "joko" },
                { targetId: "tab-user-1", url: "https://mail.example.test/u/1/", title: "Work Mail", owner: "user" },
                { targetId: "tab-agent-1", url: "https://mail.example.test/drafts", title: "Drafts", owner: "joko" }
              ]
            }
          };
        }
        if (req.action === "snapshot") {
          return { ok: true, action: "snapshot", data: { targetId: "tab-new", url: "https://mail.example.test/login", snapshot: "Sign in" } };
        }
        if (req.action === "act" && req.request?.["kind"] === "evaluate") {
          return { ok: true, action: "act", data: { result: { password: true, code: false } } };
        }
        return { ok: true, action: req.action, data: {} };
      })
    } as unknown as UserBrowserBackend;

    const userMode = createMockBridge({
      activeMode: () => "user-browser",
      userBrowser: fakeUserBrowser
    });
    const userOpen = await userMode.bridge.callTool("browser", { action: "open", url: "https://mail.example.test/inbox" });
    expect(userOpen.isError).toBe(false);
    const userOpenData = (userOpen.structuredContent as {
      data?: { sameSiteTabs?: Array<{ targetId: string; owner?: string }>; sameSiteHint?: string };
    }).data;
    expect(userOpenData?.sameSiteTabs?.map(t => ({ id: t.targetId, owner: t.owner }))).toEqual([
      { id: "tab-user-1", owner: "user" },
      { id: "tab-agent-1", owner: "joko" }
    ]);
    expect(userOpenData?.sameSiteHint).toContain('owner:"user"');
    expect(userOpenData?.sameSiteHint).toContain('owner:"joko"');
    expect(userOpenData?.sameSiteHint?.toLowerCase()).not.toContain("cindy");

    const userSnap = await userMode.bridge.callTool("browser", { action: "snapshot", targetId: "tab-new" });
    expect(userSnap.isError).toBe(false);
    expect((userSnap.structuredContent as { data?: { loginWall?: { fields: string[] } } }).data?.loginWall?.fields).toEqual(["password"]);
    expect(userBrowserCalls.some(c => c.action === "tabs")).toBe(true);
  });

  it("exposes the expanded brand-clean built-in recipes, site guides, and public OpenCLI adapters", async () => {
    expect(BUILTIN_BROWSER_RECIPES).toHaveLength(63);
    expect(BUILTIN_BROWSER_SITE_GUIDES).toHaveLength(63);
    const serializedCatalog = JSON.stringify({ recipes: BUILTIN_BROWSER_RECIPES, guides: BUILTIN_BROWSER_SITE_GUIDES });
    expect(serializedCatalog.toLowerCase()).not.toContain("cindy");

    const mockFetch = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.startsWith("https://crates.io/api/v1/crates")) {
        return new Response(JSON.stringify({
          crates: [{ id: "serde", name: "serde", max_stable_version: "1.0.210", downloads: 999, description: "Serialization framework" }]
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (href.startsWith("https://en.wikipedia.org/w/api.php")) {
        return new Response(JSON.stringify({
          query: { search: [{ title: "TypeScript", pageid: 1, snippet: "<span class=\"searchmatch\">TypeScript</span> language" }] }
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (href.startsWith("https://hn.algolia.com/api/v1/search")) {
        return new Response(JSON.stringify({
          hits: [{ objectID: "123", title: "Show HN", author: "ada", points: 42, num_comments: 10, url: "https://example.test/hn" }]
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (href.startsWith("https://api.crossref.org/works")) {
        return new Response(JSON.stringify({
          message: { items: [{ DOI: "10.1000/test", title: ["Paper Title"], author: [{ given: "Ada", family: "Lovelace" }], publisher: "ACM", type: "journal-article", URL: "https://doi.org/10.1000/test" }] }
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const { bridge } = createMockBridge({ adapterFetch: mockFetch });

    const crossrefGuide = await bridge.callTool("browser", { action: "siteguide", site: "crossref" });
    expect(crossrefGuide.isError).toBe(false);
    expect(crossrefGuide.structuredContent).toMatchObject({
      ok: true,
      data: {
        data: { site: "api.crossref.org" },
        recipes: expect.arrayContaining([
          expect.objectContaining({ id: "crossref-search" }),
          expect.objectContaining({ id: "opencli:crossref/search", readOnly: true })
        ])
      }
    });

    const cratesRes = await bridge.callTool("browser", { action: "recipe", recipeId: "opencli:crates/search", inputs: { query: "serde", limit: 5 } });
    expect(cratesRes.isError).toBe(false);
    expect(cratesRes.structuredContent).toMatchObject({
      ok: true,
      data: {
        recipe: "opencli:crates/search",
        output: [{ rank: 1, id: "serde", version: "1.0.210", url: "https://crates.io/crates/serde" }]
      }
    });

    const wikiRes = await bridge.callTool("browser", { action: "recipe", recipeId: "opencli:wikipedia/search", inputs: { query: "TypeScript" } });
    expect(wikiRes.isError).toBe(false);
    expect(wikiRes.structuredContent).toMatchObject({
      ok: true,
      data: {
        output: [{ title: "TypeScript", snippet: "TypeScript language" }]
      }
    });
    expect((wikiRes.structuredContent as { data?: Record<string, unknown> }).data?.["advisory"]).toBeUndefined();

    const hnRes = await bridge.callTool("browser", { action: "recipe", recipeId: "opencli:hackernews/top", inputs: { limit: 1 } });
    expect(hnRes.isError).toBe(false);
    expect(hnRes.structuredContent).toMatchObject({
      ok: true,
      data: { output: [{ id: "123", title: "Show HN", points: 42 }] }
    });

    const crossrefRes = await bridge.callTool("browser", { action: "recipe", recipeId: "opencli:crossref/search", inputs: { query: "ada" } });
    expect(crossrefRes.isError).toBe(false);
    expect(crossrefRes.structuredContent).toMatchObject({
      ok: true,
      data: { output: [{ doi: "10.1000/test", authors: "Ada Lovelace" }] }
    });
  });
});
