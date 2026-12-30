import { BrowserPageGuardError, type BrowserLease, type BrowserPageState, type BrowserProvider, type BrowserRemoteNodeRoute, type BrowserRemoteNodeRouter } from "@joko/tool-browser";
import { runInNewContext } from "node:vm";
import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { create } from "@bufbuild/protobuf";
import { BrowserTransferSchema, BrowserTransferState } from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserUserKnowledgeStore } from "./browser-user-knowledge-store.js";

import type { ArtifactStore } from "./artifact-store.js";
import { BUILTIN_BROWSER_RECIPES, BUILTIN_BROWSER_SITE_GUIDES } from "./browser-builtin-catalog.js";
import { BrowserToolBridgeProvider, type BrowserUserKnowledgeLayer } from "./browser-tool-bridge.js";
import type { BrowserTransferCoordinator } from "./browser-transfers.js";
import { OperationalBrowserState } from "./operational-browser-state.js";
import { MULTILINGUAL_FIXTURES } from "./i18n/multilingual-fixtures.js";
import { clearSecretPages, markSecretEntered } from "./input-handoff/secretTaint.js";
import { AuthenticatedBrowserRemoteNodeRouter, BrowserAutomationNodeExecutor, BROWSER_AUTOMATION_NODE_CAPABILITIES } from "./browser-automation-node.js";
import type { CredentialManager } from "./credential-manager.js";
import type { LanDiscoveryService } from "./lan-discovery.js";

const smallPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWP4P4Ph/wwGAA0mAy+pQWBxAAAAAElFTkSuQmCC", "base64");
const knowledgeStores = new Set<OperationalStore>();
afterEach(() => { for (const store of knowledgeStores) store.close(); knowledgeStores.clear(); });

it("keeps admitting read-only recipe owners after the bounded Browser learning cache fills", async () => {
  const store = browserBridgeAuthorityStore();
  knowledgeStores.add(store);
  const descriptor = store.getSession("session-a").descriptor;
  const adapterFetch = vi.fn<typeof fetch>(async () => new Response(`<feed><entry><id>http://arxiv.org/abs/1706.03762v7</id>
    <title>Attention and context</title><published>2017-06-12T00:00:00Z</published><author><name>Researcher</name></author></entry></feed>`));
  const { bridge } = fixture(undefined, undefined, { generation: 6, state: new OperationalBrowserState(store), adapterFetch });
  for (let index = 0; index <= 512; index += 1) {
    const id = `browser-learning-${index}`;
    store.createSession({ ...descriptor, id, binding: { opaqueRef: `${id}.jsonl`, generation: 1 } });
    const result = await bridge.callTool("browser", { action: "recipe", recipeId: "opencli:arxiv/search", inputs: { query: "attention" } },
      undefined, browserBridgeContext("a", id, "target-a", 1, 6));
    expect(result.structuredContent).toMatchObject({ ok: true });
  }
  expect(adapterFetch).toHaveBeenCalledTimes(513);
});

it("runs the selected arXiv adapter on the read-only recipe and limits its public request", async () => {
  const entry = `<feed><entry><id>http://arxiv.org/abs/1706.03762v7</id><title>Attention &amp; search</title>
    <author><name>A. Researcher</name></author><author><name>B. Researcher</name></author>
    <published>2017-06-12T00:00:00Z</published><arxiv:primary_category term="cs.CL"/></entry></feed>`;
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(entry)).mockResolvedValueOnce(new Response(null, { status: 503 }));
  const { bridge, start, actions } = fixture(undefined, undefined, { running: false, adapterFetch: fetcher });
  const guide = await bridge.callTool("browser", { action: "siteguide", site: "arxiv.org" });
  const recipes = (guide.structuredContent as { data: { recipes: readonly { id: string }[] } }).data.recipes;
  expect.soft(recipes.find(recipe => recipe.id === "opencli:arxiv/search")).toMatchObject({
    id: "opencli:arxiv/search", readOnly: true, required: ["query"], inputDetails: { limit: { default: 10 } }
  });

  const run = (inputs: Readonly<Record<string, unknown>>) => bridge.callTool("browser", { action: "recipe", recipeId: "opencli:arxiv/search", inputs });
  const invalid = await run({ query: "attention", limit: 26 });
  expect(invalid.structuredContent).toMatchObject({ ok: false, failureKind: "input", steps: [] });
  expect(fetcher).not.toHaveBeenCalled();
  const found = await run({ query: "attention & context" });
  expect(found.structuredContent).toMatchObject({ ok: true, data: { steps: [{ action: "adapter", ok: true }], output: [{
    id: "1706.03762", title: "Attention & search", authors: "A. Researcher, B. Researcher", published: "2017-06-12",
    primary_category: "cs.CL", url: "https://arxiv.org/abs/1706.03762"
  }] } });
  const [url, options] = fetcher.mock.calls[0]!;
  expect(new URL(String(url)).searchParams).toEqual(new URLSearchParams({ search_query: "all:attention & context", max_results: "10", sortBy: "relevance" }));
  expect(options).toMatchObject({ method: "GET", credentials: "omit", redirect: "error" });
  expect(start).not.toHaveBeenCalled();
  expect(actions).toHaveLength(0);

  const unavailable = await run({ query: "attention", limit: "3" });
  expect(unavailable.structuredContent).toMatchObject({ ok: false, failureKind: "action", failedAction: "adapter",
    steps: [{ action: "adapter", ok: false }] });
  expect(new URL(String(fetcher.mock.calls[1]?.[0])).searchParams.get("max_results")).toBe("3");
});

it("runs the approved Stack Overflow search, observes backoff and reuses the same public result", async () => {
  const url = "https://stackoverflow.com/questions/833/how-to-calculate-the-date-six-months-from-the-current-date-using-the-datetime-python-module";
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ items: [{ question_id: 833, title: "A Python date question",
    link: url, score: 5, answer_count: 3, view_count: 17, is_answered: true, tags: ["python", "date"], owner: { display_name: "A reader" },
    creation_date: 1_743_302_450 }, { question_id: 834, title: "Other origin", link: "https://example.test/questions/834" }], backoff: 5 }));
  const { bridge, start } = fixture(undefined, undefined, { running: false, adapterFetch: fetcher });
  const guide = await bridge.callTool("browser", { action: "siteguide", site: "stackoverflow.com" });
  const recipes = (guide.structuredContent as { data: { recipes: readonly { id: string }[] } }).data.recipes;
  expect(recipes.find(recipe => recipe.id === "opencli:stackoverflow/search")).toMatchObject({
    readOnly: true, required: ["query"], inputDetails: { limit: { default: 10 } }
  });
  const search = (query: string, limit = 10) => bridge.callTool("browser", {
    action: "recipe", recipeId: "opencli:stackoverflow/search", inputs: { query, limit }
  });
  const invalid = await search("date", 101);
  expect(invalid.structuredContent).toMatchObject({ ok: false, failureKind: "input" });
  expect(fetcher).not.toHaveBeenCalled();
  const first = await search("a date & python");
  expect(first.structuredContent).toMatchObject({ ok: true, data: { output: [{
    rank: 1, id: 833, title: "A Python date question", score: 5, answers: 3, views: 17, is_answered: true,
    tags: "python, date", author: "A reader", creation_date: 1_743_302_450, url: "https://stackoverflow.com/questions/833"
  }] } });
  const [request, options] = fetcher.mock.calls[0]!;
  expect(new URL(String(request)).searchParams).toEqual(new URLSearchParams({
    order: "desc", sort: "relevance", q: "a date & python", site: "stackoverflow", pagesize: "10"
  }));
  expect(options).toMatchObject({ method: "GET", credentials: "omit", redirect: "error" });
  expect((await search("a date & python")).structuredContent).toEqual(first.structuredContent);
  expect((await search("new query")).structuredContent).toMatchObject({ ok: false, failedAction: "adapter" });
  expect(fetcher).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
});

function fixture(
  remoteNodes?: BrowserRemoteNodeRouter,
  userKnowledge?: BrowserUserKnowledgeLayer,
  options: {
    readonly running?: boolean;
    readonly generation?: number;
    readonly enabledForNewSessions?: (targetId: string) => boolean;
    readonly state?: OperationalBrowserState;
    readonly localNodeId?: string;
    readonly setBackend?: (mode: "external" | "sidebar" | "user-browser", assertCurrent: () => void) => Promise<"external" | "sidebar" | "user-browser">;
    readonly activeMode?: () => "external" | "sidebar" | "user-browser";
    readonly userBrowser?: { readonly call: (request: Record<string, unknown>, assertCurrent?: () => void) => Promise<{ readonly ok: boolean; readonly action: string; readonly errorCode?: string; readonly message?: string; readonly data?: Record<string, unknown> }> };
    readonly recipes?: readonly Readonly<Record<string, unknown>>[];
    readonly adapterFetch?: typeof fetch;
  } = {}
) {
  if (userKnowledge === undefined) {
    const store = new OperationalStore(":memory:"); knowledgeStores.add(store);
    if (options.recipes) store.setSetting("service", "orchestrator", "settings.browser.user_knowledge", { format: 1, catalogVersion: 1, recipes: options.recipes, siteGuides: [] });
    userKnowledge = new BrowserUserKnowledgeStore(store);
  }
  const lease: BrowserLease = {
    id: "lease-1",
    providerId: "browser",
    owner: "pi-browser:test",
    generation: 6,
    mode: "agent",
    acquiredAt: 1,
    expiresAt: 60_001
  };
  const actions: unknown[] = [];
  const start = vi.fn(async () => undefined);
  const acquireAgentLease = vi.fn(() => lease);
  const releaseAgentLease = vi.fn(async () => undefined);
  const captureScreenshot = vi.fn(async (_id: string, _lease: BrowserLease, options?: { type?: string }) =>
    Uint8Array.from(options?.type === "jpeg" ? await sharp(smallPng).jpeg().toBuffer() : smallPng));
  const capturePdf = vi.fn(async () => Uint8Array.from(Buffer.from("pdf-bytes")));
  const readConsoleMessages = vi.fn(async () => [{
    sequence: 4,
    at: 9,
    level: "warning",
    text: "Authorization: Bearer super-secret-browser-token"
  }]);
  const readHttpRequestSummaries = vi.fn(async () => [{
    sequence: 5,
    at: 10,
    method: "GET",
    url: "https://example.test/data?access_token=super-secret-browser-token",
    resourceType: "fetch",
    navigation: false,
    headers: { authorization: "Bearer super-secret-browser-token" }
  }]);
  const browser = {
    id: "browser",
    generation: options.generation ?? 6,
    running: options.running ?? true,
    targetMode: "external",
    proxyState: vi.fn(() => ({ mode: "direct" })),
    captureStartOptions: vi.fn(() => ({})),
    start,
    stop: vi.fn(async () => undefined),
    acquireAgentLease,
    releaseAgentLease,
    listPages: vi.fn(async () => [{ id: "page-1", url: "https://example.test/", title: "Example", state: "ready" as const }]),
    createPage: vi.fn(async () => ({ id: "page-2", url: "https://open.test/", title: "Open", state: "ready" as const })),
    snapshot: vi.fn(async () => ({
      page: { id: "page-1", url: "https://example.test/", title: "Example", state: "ready" as const },
      aria: "- button \"Continue\"",
      screenshot: smallPng
    })),
    captureScreenshot,
    capturePdf,
    readConsoleMessages,
    readHttpRequestSummaries,
    resolvePageId: vi.fn((targetId?: string) => targetId ?? "page-1"),
    uploadDocumentId: vi.fn(() => "original-browser-document"),
    resolveElementSelector: vi.fn((_pageId: string, target: { selector?: string; ref?: string; query?: { role?: string } }) =>
      target.selector ?? (target.ref === undefined ? `role=${target.query?.role ?? "button"}` : `ref=${target.ref}`)),
    focusPage: vi.fn(async () => ({ id: "page-1", url: "https://example.test/", title: "Example", state: "ready" as const })),
    listDialogs: vi.fn(async () => [{ id: "dialog-1", pageId: "page-1", type: "confirm", message: "Continue?", defaultValue: "" }]),
    handleDialog: vi.fn(async () => undefined),
    inspectLoginFields: vi.fn(async () => ({ password: false, code: false })),
    evaluatePage: vi.fn(async () => ({ value: "safe" })),
    scrollPage: vi.fn(async () => ({ target: "element", scrolled: true, scroll: { movedX: -16, movedY: 3 } })),
    evaluateBundledRecipe: vi.fn(async () => ({ value: "bundled" })),
    readPageText: vi.fn(async (pageId: string, _lease: BrowserLease, spec?: { selector?: string }) => ({
      ok: true,
      url: `https://example.test/${pageId}`,
      title: `Title ${pageId}`,
      readyState: "complete",
      found: spec?.selector !== "#missing",
      length: spec?.selector === "#missing" ? 0 : 12,
      text: spec?.selector === "#missing" ? "" : `Text ${pageId}`
    })),
    runCdpCommands: vi.fn(async (pageId: string, _lease: BrowserLease, commands: readonly { method: string }[]) => ({
      ok: true,
      targetId: pageId,
      results: commands.map(command => ({ method: command.method, ok: true, result: { ok: true } }))
    })),
    checkPageGuard: vi.fn(async () => true),
    extract: vi.fn(async () => ({ ok: true as const, count: 1, records: [{ title: "Example" }] })),
    readResponseBody: vi.fn(async () => ({
      url: "https://example.test/api/items", status: 200, mediaType: "application/json", body: "{\"ok\":true}", truncated: false
    })),
    captureResource: vi.fn(async () => ({
      url: "https://cdn.example.test/report.txt",
      fileName: "report.txt",
      mediaType: "text/plain",
      bytes: Uint8Array.from(Buffer.from("resource")),
      assertCurrent: () => undefined
    })),
    act: vi.fn(async (_pageId: string, _lease: BrowserLease, action: unknown) => {
      actions.push(action);
      return { id: "page-1", url: "https://example.test/next", title: "Next", state: "ready" as const };
    }),
    closePage: vi.fn(async () => undefined)
  } as unknown as BrowserProvider;
  const artifact = {
    id: "artifact-1",
    sha256: "a".repeat(64),
    byteLength: 3,
    mimeType: "text/plain",
    fileName: "note.txt",
    storagePath: "D:\\private\\artifact",
    createdAt: 1
  };
  const get = vi.fn(async () => artifact);
  const ingestBytes = vi.fn(async (_bytes: Uint8Array, options?: { fileName?: string; mimeType?: string }) => ({
    ...artifact,
    id: "generated-artifact",
    fileName: options?.fileName ?? artifact.fileName,
    mimeType: options?.mimeType ?? artifact.mimeType
  }));
  const upload = vi.fn(async () => ({
    browserTransferId: "transfer-1",
    browserProviderId: "browser",
    pageId: "page-1",
    toolCallId: "",
    direction: 1,
    state: 3,
    blob: {
      blobId: artifact.id,
      fileName: artifact.fileName,
      mediaType: artifact.mimeType,
      byteSize: BigInt(artifact.byteLength),
      sha256Hex: artifact.sha256
    }
  }));
  const uploadBatch = vi.fn(async () => [await upload()]);
  const transfers = {
    upload,
    uploadBatch,
    list: vi.fn(() => []),
    fenceBeforeGeneration: vi.fn()
  } as unknown as BrowserTransferCoordinator;
  const bridge = new BrowserToolBridgeProvider({
    browser,
    transfers,
    artifacts: { get, ingestBytes, maximumBlobBytes: 1024 } as unknown as ArtifactStore,
    ...(options.adapterFetch === undefined ? {} : { adapterFetch: options.adapterFetch }),
    ...(options.state === undefined ? {} : { state: options.state }),
    ...(options.setBackend === undefined ? {} : { setBackend: options.setBackend }),
    ...(options.activeMode === undefined ? {} : { activeMode: options.activeMode }),
    ...(options.userBrowser === undefined ? {} : { userBrowser: { assertBatchSupported: vi.fn(), ...options.userBrowser } as never }),
    ...(options.enabledForNewSessions === undefined
      ? {}
      : { enabledForNewSessions: options.enabledForNewSessions }),
    ...(remoteNodes === undefined ? {} : { remoteNodes }),
    ...(options.localNodeId === undefined ? {} : { localNodeId: options.localNodeId }),
    ...(userKnowledge === undefined ? {} : { userKnowledge })
  });
  return {
    bridge,
    knowledge: userKnowledge,
    transfers,
    browser,
    start,
    actions,
    acquireAgentLease,
    releaseAgentLease,
    captureScreenshot,
    capturePdf,
    readConsoleMessages,
    readHttpRequestSummaries,
    get,
    ingestBytes,
    upload,
    uploadBatch
  };
}

describe("BrowserToolBridgeProvider", () => {
  it("rejects another task's artifact before either upload entry point opens its file", async () => {
    const store = browserBridgeAuthorityStore(), state = new OperationalBrowserState(store);
    try {
      store.putArtifact({ id: "foreign-note", sha256: "a".repeat(64), byteLength: 4, mimeType: "text/plain",
        storageKey: "fixture/notes.txt", sessionId: "session-b" });
      state.recordHumanPage({ browserProviderId: "browser", pageId: "page-1", generation: 6, sessionId: "session-a", targetId: "target-a", bindingGeneration: 1,
        url: "https://example.test/", title: "Owned", updatedAt: 1 }, { active: false });
      const { bridge, get, upload, uploadBatch } = fixture(undefined, undefined, { state });
      const owner = browserBridgeContext("a", "session-a", "target-a", 1, 6);
      await expect(bridge.callTool("upload_artifact", { page_id: "page-1", selector: "input[type=file]", artifact_id: "foreign-note" }, undefined, owner))
        .rejects.toThrow("unavailable in this task");
      await expect(bridge.callTool("browser", { action: "upload", targetId: "page-1", selector: "input[type=file]", paths: ["foreign-note"] }, undefined, owner))
        .rejects.toThrow("unavailable in this task");
      expect(get).not.toHaveBeenCalled();
      expect(upload).not.toHaveBeenCalled();
      expect(uploadBatch).not.toHaveBeenCalled();
    } finally { store.close(); }
  });

  it("dispatches its listed local node within the original queue and task page scope", async () => {
    const store = browserBridgeAuthorityStore(), state = new OperationalBrowserState(store);
    const nodeId = "node-local", generation = 4, artifacts = {} as ArtifactStore;
    const rpcFactory = vi.fn();
    const router = new AuthenticatedBrowserRemoteNodeRouter({ localNodeId: nodeId, localGeneration: generation,
      discovery: { list: () => [] } as unknown as LanDiscoveryService, credentials: {} as CredentialManager, artifacts, rpcFactory });
    const { bridge, browser } = fixture(router, undefined, { state, localNodeId: nodeId });
    const executor = new BrowserAutomationNodeExecutor({ nodeId, displayName: "Local", generation, bridge, artifacts });
    const nodeExecute = vi.spyOn(executor, "execute");
    router.attachLocal(executor);
    state.recordHumanPage({ browserProviderId: "browser", pageId: "page-1", generation: 6, sessionId: "session-a", targetId: "target-a", bindingGeneration: 1,
      url: "https://example.test/", title: "Example", updatedAt: 1 }, { active: false });
    const first = browserBridgeContext("a", "session-a", "target-a", 1, 6), other = browserBridgeContext("b", "session-b", "target-b", 1, 6);
    try {
      const profiles = await bridge.callTool("browser", { action: "profiles" }, undefined, first);
      expect(profiles.structuredContent).toMatchObject({ data: { nodes: [{ id: nodeId, generation, available: true }] } });
      const status = await bridge.callTool("call_tool", { name: "browser", args: { action: "status", target: "node", node: nodeId } }, undefined, first);
      expect(status.isError).toBe(false);
      expect(JSON.parse((status.content[0] as { text: string }).text)).toMatchObject({ ok: true, data: { pages: [{ id: "page-1" }] } });
      const foreign = await bridge.callTool("browser", { action: "status", target: "node", node: nodeId }, undefined, other);
      expect(foreign.structuredContent).toMatchObject({ ok: true, data: { pages: [] } });
      await expect(bridge.callTool("browser", { action: "tabs" }, undefined, first)).resolves.toMatchObject({ isError: false });
      expect(browser.listPages).toHaveBeenCalledTimes(3);
      expect(nodeExecute).not.toHaveBeenCalled();
      expect(rpcFactory).not.toHaveBeenCalled();
    } finally { store.close(); }
  });

  it("previews only default long reads and paginates the original sanitized page without replaying it", async () => {
    const { bridge, browser } = fixture();
    const text = "a ".repeat(599) + "a🙂" + "middle text ".repeat(240) + "🙂b" + " z".repeat(599);
    const page = { ok: true, found: true, text, length: text.length, readyState: "complete", title: "Test", url: "https://example.test/" };
    vi.mocked(browser.readPageText).mockResolvedValue(page);
    const read = (extra = {}) => bridge.callTool("browser", { action: "read", targetId: "page-1", ...extra });
    const first = (await read()).structuredContent as any;
    const preview = first.data.pages[0];
    expect(preview).toMatchObject({ ok: true, truncated: true, nextOffset: 1199, text: text.slice(0, 1199),
      windowTail: { offset: text.length - 1199, text: text.slice(-1199) },
      fullResult: { read: { action: "readResult", targetId: "page-1", offset: 0 } } });
    const original = preview.fullResult.read;
    expect((await bridge.callTool("browser", { ...original, targetId: "another" })).isError).toBe(true);
    const retained = (await bridge.callTool("browser", original)).structuredContent as any;
    expect(JSON.parse(retained.data.text)).toMatchObject({ targetId: "page-1", ok: true, text, chars: text.length });
    expect(browser.readPageText).toHaveBeenCalledOnce();
    for (const extra of [{ offset: 0 }, { selector: "body" }, { maxChars: 8000 }]) {
      const explicit = (await read(extra)).structuredContent as any;
      expect(explicit.data.pages[0].text).toBe(text);
      expect(explicit.data.pages[0].fullResult).toBeUndefined();
    }
    const batch = await bridge.callTool("browser", { action: "batch", steps: [{ action: "read", targetId: "page-1" }] });
    expect(JSON.stringify(batch.structuredContent)).toContain("middle text");
    expect(JSON.stringify(batch.structuredContent)).not.toContain("windowTail");
    markSecretEntered(page.url);
    try { await expect(bridge.callTool("browser", original)).rejects.toThrow(/secret/); } finally { clearSecretPages(); }
    expect((await bridge.callTool("browser", original)).isError).toBe(true);
    vi.mocked(browser.readPageText).mockResolvedValue({ ...page, length: 4096, text: "ok".repeat(2048) });
    expect(JSON.stringify((await read()).structuredContent)).not.toContain("windowTail");
  });

  it("keeps extension originals on the same live tab without launching a managed browser", async () => {
    const text = "original article ".repeat(320);
    const current = vi.fn(async () => {});
    const userBrowser = { capturePageReader: () => current, call: vi.fn(async (req: Record<string, unknown>) => ({
      action: String(req["action"]), ok: true, data: { targetId: "ext", result: req["action"] === "read" ? {
        ok: true, text, length: text.length, found: true, readyState: "complete", url: "https://example.test/"
      } : {} }
    })) };
    const { bridge, start, acquireAgentLease } = fixture(undefined, undefined, { userBrowser, activeMode: () => "user-browser" });
    const page = (await bridge.callTool("browser", { action: "read", targetId: "ext" })).structuredContent as any;
    const read = page.data.pages[0].fullResult.read;
    expect(read).toMatchObject({ action: "readResult", targetId: "ext" });
    expect(JSON.stringify(await bridge.callTool("browser", read))).toContain("original article");
    current.mockRejectedValueOnce(new Error("The extension tab changed."));
    await expect(bridge.callTool("browser", read)).rejects.toThrow(/tab changed/);
    expect((await bridge.callTool("browser", read)).isError).toBe(true);
    expect(userBrowser.call.mock.calls.filter(([req]) => req["action"] === "read")).toHaveLength(1);
    expect(start).not.toHaveBeenCalled();
    expect(acquireAgentLease).not.toHaveBeenCalled();
  });

  it("binds cached originals to the task identity and original page ownership", async () => {
    const store = browserBridgeAuthorityStore(), state = new OperationalBrowserState(store);
    state.recordHumanPage({ browserProviderId: "browser", pageId: "page-1", generation: 6, sessionId: "session-a", targetId: "target-a", bindingGeneration: 1,
      url: "https://example.test/", title: "Owned", updatedAt: 1 }, { active: false });
    const { bridge, browser } = fixture(undefined, undefined, { state });
    vi.mocked(browser.evaluatePage).mockResolvedValue({ text: "original private task data ".repeat(1_000) });
    const one = browserBridgeContext("a", "session-a", "target-a", 1, 6), other = browserBridgeContext("b", "session-b", "target-b", 1, 6);
    try {
      const result = await bridge.callTool("browser", { action: "act", targetId: "page-1", request: { kind: "evaluate", fn: "() => document.title" } }, undefined, one);
      const read = (result.structuredContent as any).data.fullResult.read;
      expect((await bridge.callTool("browser", read, undefined, other)).isError).toBe(true);
      expect((await bridge.callTool("browser", read, undefined, one)).isError).toBe(false);
      state.closeHumanPage("browser", "page-1", 6);
      await expect(bridge.callTool("browser", read, undefined, one)).rejects.toThrow(/authority/u);
    } finally { store.close(); }
  });

  it("keeps remote originals on the authenticated Browser node and returns its exact read route", async () => {
    const child = fixture(); vi.mocked(child.browser.evaluatePage).mockResolvedValue({ text: "remote result 🙂 ".repeat(2_000) });
    const executor = new BrowserAutomationNodeExecutor({ nodeId: "node-one", displayName: "Node", generation: 4, bridge: child.bridge, artifacts: {} as ArtifactStore });
    const route = { id: "node-one", generation: 4, available: true, capabilities: BROWSER_AUTOMATION_NODE_CAPABILITIES,
      call: (request: { action: any; arguments: Readonly<Record<string, unknown>> }, signal?: AbortSignal) => executor.execute({ nodeId: "node-one", expectedGeneration: 4, ...request }, signal) };
    const parent = fixture({ resolve: () => route, list: () => [route] });
    const result = await parent.bridge.callTool("browser", { target: "node", node: "node-one", action: "act", targetId: "page-1", request: { kind: "evaluate", fn: "() => document.title" } });
    const full = (result.structuredContent as any).data.result.fullResult;
    expect(full.read).toMatchObject({ action: "readResult", target: "node", node: "node-one", targetId: "page-1" });
    expect((await parent.bridge.callTool("browser", { action: "readResult", resultId: full.id })).isError).toBe(true);
    const page = await parent.bridge.callTool("browser", full.read);
    expect((page.structuredContent as any).data.result.text).toContain("remote result"); expect(child.browser.evaluatePage).toHaveBeenCalledOnce();
    const text = "remote article ".repeat(350);
    vi.mocked(child.browser.readPageText).mockResolvedValue({ ok: true, found: true, length: text.length, text,
      url: "https://example.test/", title: "Article", readyState: "complete" });
    const article = await parent.bridge.callTool("browser", { target: "node", node: "node-one", action: "read", targetId: "page-1" });
    const retained = (article.structuredContent as any).data.result.pages[0].fullResult;
    expect(retained.read).toMatchObject({ action: "readResult", target: "node", node: "node-one", targetId: "page-1" });
    const body = (await parent.bridge.callTool("browser", retained.read)).structuredContent as any;
    expect(JSON.parse(body.data.result.text).text).toBe(text);
    expect(child.browser.readPageText).toHaveBeenCalledOnce();
  });

  it("filters the remote page directory before making a summary or retaining a readable result", async () => {
    const store = browserBridgeAuthorityStore(), state = new OperationalBrowserState(store);
    const child = fixture(), pages: BrowserPageState[] = [];
    vi.mocked(child.browser.listPages).mockImplementation(async () => [...pages]);
    vi.mocked(child.browser.createPage).mockImplementation(async (_lease, url) => {
      const id = `node-page-${pages.length}`, address = url!;
      const title = new URL(address).hostname === "private-b.example.test" ? `B private page ${id} `.repeat(65).slice(0, 1_024) : "A ordinary page";
      const page = { id, url: address, title, state: "ready" as const };
      pages.push(page);
      return page;
    });
    const executor = new BrowserAutomationNodeExecutor({ nodeId: "directory-node", displayName: "Directory node", generation: 4,
      bridge: child.bridge, artifacts: {} as ArtifactStore });
    let acceptScope = true;
    const route: BrowserRemoteNodeRoute = { id: "directory-node", generation: 4, available: true, capabilities: BROWSER_AUTOMATION_NODE_CAPABILITIES,
      call: ({ action, arguments: args }, signal) => {
        const { directoryScope: _ignored, ...unscoped } = args;
        return executor.execute({ nodeId: "directory-node", expectedGeneration: 4, action, arguments: acceptScope ? args : unscoped }, signal);
      } };
    const parent = fixture({ resolve: () => route, list: () => [route] }, undefined, { state });
    let request = 0;
    const call = (owner: "a" | "b", args: Readonly<Record<string, unknown>>) => {
      const identity = (++request).toString(16).padStart(64, "0");
      return parent.bridge.callTool("browser", { target: "node", node: route.id, ...args }, undefined, {
        ...browserBridgeContext("a", `session-${owner}`, `target-${owner}`, 1, 6),
        requestIdentity: identity, effectIdentity: identity, requestBodyHash: `sha256:${identity}`
      });
    };
    try {
      for (let index = 0; index < 20; index++) await call("b", { action: "open", url: `https://private-b.example.test/${index}` });
      for (const action of ["tabs", "status"]) {
        const empty = await call("a", { action });
        expect((empty.structuredContent as any).data.result).toMatchObject(action === "tabs" ? { tabs: [] } : { pages: [] });
        expect(JSON.stringify(empty)).not.toMatch(/private-b|fullResult|summary/u);
      }
      await call("a", { action: "open", url: "https://public-a.example.test/" });
      const own = await call("a", { action: "tabs" });
      expect((own.structuredContent as any).data.result.tabs).toMatchObject([{ id: "node-page-20", title: "A ordinary page" }]);
      expect(JSON.stringify(own)).not.toContain("private-b");
      const other = await call("b", { action: "tabs" });
      const summary = (other.structuredContent as any).data.result;
      expect(summary).toMatchObject({ truncated: true, summary: { tabs: { count: 20 } } });
      expect(JSON.stringify(other)).not.toContain("public-a");
      const read = summary.fullResult.read;
      expect(read).toMatchObject({ targetId: "node-page-0", target: "node", node: route.id });
      expect((await call("a", { ...read, targetId: "node-page-20" })).isError).toBe(true);
      let offset: number | null = 0, original = "";
      while (offset !== null) {
        const page = await call("b", { ...read, offset });
        expect(page.isError).toBe(false);
        const chunk = (page.structuredContent as any).data.result;
        original += chunk.text; offset = chunk.nextOffset;
      }
      expect(JSON.parse(original).data.tabs.map((page: BrowserPageState) => page.id)).toEqual(pages.slice(0, 20).map(page => page.id));
      expect(original).not.toContain("public-a");
      acceptScope = false;
      await expect(call("a", { action: "tabs" })).rejects.toThrow(/could not be verified/u);
    } finally { store.close(); }
  });

  it("retains a large nested Browser result and reads every segment without repeating its original action", async () => {
    const { bridge, browser } = fixture();
    const original = "- button Continue 🙂\n".repeat(2_000);
    vi.mocked(browser.snapshot).mockResolvedValue({ page: { id: "page-1", url: "https://example.test/", title: "Example", state: "ready" }, aria: original, screenshot: smallPng });
    const nested = (args: Readonly<Record<string, unknown>>) => bridge.callTool("call_tool", { name: "browser", args });
    const result = await nested({ action: "snapshot", targetId: "page-1" }), summary = JSON.parse((result.content[0] as { text: string }).text);
    expect(result.structuredContent).toBeUndefined(); expect(summary.data.truncated).toBe(true);
    expect(summary.data.fullResult.read).toMatchObject({ action: "readResult", targetId: "page-1", offset: 0 });
    let offset: number | null = 0, output = "";
    while (offset !== null) {
      const page = JSON.parse(((await nested({ ...summary.data.fullResult.read, offset, maxChars: 12_000 })).content[0] as { text: string }).text);
      expect(page.ok).toBe(true); output += page.data.text; offset = page.data.nextOffset;
    }
    expect(JSON.parse(output).data.snapshot).toBe(original); expect(browser.snapshot).toHaveBeenCalledOnce();
    Object.assign(browser, { generation: 7 });
    expect((await nested(summary.data.fullResult.read)).isError).toBe(true);
  });

  it("clears retained output when its original page enters private input protection or closes", async () => {
    const { bridge, browser } = fixture(); clearSecretPages();
    vi.mocked(browser.evaluatePage).mockResolvedValue({ text: "safe result ".repeat(2_000), authorization: "must-never-be-retained" });
    const result = await bridge.callTool("browser", { action: "act", targetId: "page-1", request: { kind: "evaluate", fn: "() => document.title" } });
    const full = (result.structuredContent as any).data.fullResult;
    const before = await bridge.callTool("browser", full.read); expect(JSON.stringify(before)).not.toContain("must-never-be-retained");
    markSecretEntered("https://example.test/");
    try { await expect(bridge.callTool("browser", full.read)).rejects.toThrow(/typed a secret/u); }
    finally { clearSecretPages(); }
    expect((await bridge.callTool("browser", full.read)).isError).toBe(true);
    const fresh = await bridge.callTool("browser", { action: "act", targetId: "page-1", request: { kind: "evaluate", fn: "() => document.title" } });
    vi.mocked(browser.listPages).mockResolvedValue([]);
    await expect(bridge.callTool("browser", (fresh.structuredContent as any).data.fullResult.read)).rejects.toThrow(/page changed/u);
  });
  it("pauses all script, console and network reads of a handoff page while allowing screenshots and later navigation", async () => {
    const { bridge, browser, captureScreenshot, readConsoleMessages, readHttpRequestSummaries } = fixture();
    clearSecretPages(); markSecretEntered("https://example.test/?entry=private");
    try {
      const call = (args: Readonly<Record<string, unknown>>) => bridge.callTool("call_tool", { name: "browser", args: { targetId: "page-1", ...args } });
      for (const args of [{ action: "console" }, { action: "requests" }, { action: "responseBody", url: "https://example.test/api" },
        { action: "act", request: { kind: "evaluate", fn: "() => document.title" } },
        { action: "act", request: { kind: "wait", fn: "() => true" } }, { action: "extract", extract: { fields: { title: "h1" } } }]) {
        expect((await call(args)).isError).toBe(true);
      }
      expect(readConsoleMessages).not.toHaveBeenCalled(); expect(readHttpRequestSummaries).not.toHaveBeenCalled();
      expect(browser.evaluatePage).not.toHaveBeenCalled(); expect(browser.readResponseBody).not.toHaveBeenCalled(); expect(browser.extract).not.toHaveBeenCalled();
      expect((await call({ action: "screenshot" })).isError).toBe(false); expect(captureScreenshot).toHaveBeenCalledOnce();
      vi.mocked(browser.listPages).mockResolvedValue([{ id: "page-1", url: "https://example.test/next", title: "Next", state: "ready" }]);
      expect((await call({ action: "console" })).isError).toBe(false); expect(readConsoleMessages).toHaveBeenCalledOnce();
      expect(readConsoleMessages).toHaveBeenLastCalledWith("page-1", expect.anything(), { clear: true });
      expect((await call({ action: "console", clear: false })).isError).toBe(false);
      expect(readConsoleMessages).toHaveBeenLastCalledWith("page-1", expect.anything(), { clear: false });
    } finally { clearSecretPages(); }
  });

  it("withholds a pending page-state response when the owner enters private text during the read", async () => {
    const { bridge, browser } = fixture(); clearSecretPages();
    vi.mocked(browser.evaluatePage).mockImplementation(async () => { markSecretEntered("https://example.test/"); return "private script value"; });
    try {
      const response = await bridge.callTool("call_tool", { name: "browser", args: { action: "act", targetId: "page-1", request: { kind: "evaluate", fn: "() => document.title" } } });
      expect(response.isError).toBe(true); expect(JSON.stringify(response)).not.toContain("private script value");
      expect(browser.evaluatePage).toHaveBeenCalledOnce();
    } finally { clearSecretPages(); }
  });
  it("awaits the persistent global mode owner and rejects misplaced or remote startup options before effects", async () => {
    const setBackend = vi.fn(async (mode: "external" | "sidebar" | "user-browser", assertCurrent: () => void) => { assertCurrent(); return mode; });
    const { bridge, start } = fixture(undefined, undefined, { setBackend });
    const switched = await bridge.callTool("call_tool", { name: "browser", args: { action: "setBackend", backend: "sidebar" } });
    expect(switched.isError).toBe(false);
    expect(JSON.parse((switched.content[0] as { text: string }).text)).toMatchObject({ action: "setBackend", data: { backend: "sidebar", scope: "global", persisted: true } });
    for (const args of [
      { action: "status", backend: "external" },
      { action: "tabs", proxyServer: "http://proxy.example:8080" },
      { action: "start", proxyAllowedHostnames: ["example.com"] },
      { action: "setBackend", backend: "external", target: "node", node: "remote-node" }
    ]) expect((await bridge.callTool("call_tool", { name: "browser", args })).isError).toBe(true);
    expect(setBackend).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    const signal = new AbortController();
    signal.abort();
    await expect(bridge.callTool("browser", { action: "setBackend", backend: "external" }, signal.signal)).rejects.toThrow();
    expect(setBackend).toHaveBeenCalledOnce();
    await bridge.callTool("browser", { action: "start", proxyServer: "http://proxy.example:8080", proxyAllowedHostnames: ["example.com"] });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ proxyServer: "http://proxy.example:8080", proxyAllowedHostnames: ["example.com"], assertCurrent: expect.any(Function) }));
  });

  it("publishes lifecycle tools while cold without launching the Browser", async () => {
    const { bridge, browser } = fixture(undefined, undefined, {
      running: false,
      generation: 0,
      enabledForNewSessions: (targetId) => targetId === "enabled-target"
    });

    expect(bridge.available).toBe(true);
    expect(bridge.generation).toBe(1);
    expect(bridge.includeInSnapshot).toBe(true);
    expect(bridge.includeForTarget("enabled-target")).toBe(true);
    expect(bridge.includeForTarget("disabled-target")).toBe(false);
    expect(browser.start).not.toHaveBeenCalled();

    const result = await bridge.callTool("call_tool", {
      name: "browser",
      args: { action: "start" }
    });

    expect(result.isError).toBe(false);
    expect(browser.start).toHaveBeenCalledOnce();
  });

  it("starts lazily before opening a page from either explicit cold-open entry point", async () => {
    for (const call of [
      (bridge: BrowserToolBridgeProvider) => bridge.callTool("call_tool", {
        name: "browser",
        args: { action: "open", url: "https://open.test/" }
      }),
      (bridge: BrowserToolBridgeProvider) => bridge.callTool("open_page", {
        url: "https://open.test/"
      })
    ]) {
      const { bridge, start, acquireAgentLease, browser } = fixture(undefined, undefined, {
        running: false,
        generation: 0
      });

      const result = await call(bridge);

      expect(result.isError).toBe(false);
      expect(start).toHaveBeenCalledOnce();
      expect(browser.createPage).toHaveBeenCalledOnce();
      expect(start.mock.invocationCallOrder[0]).toBeLessThan(acquireAgentLease.mock.invocationCallOrder[0]!);
    }
  });

  it("scopes page discovery and actions to one active Session and replays a claimed open without duplicating it", async () => {
    const store = browserBridgeAuthorityStore();
    const state = new OperationalBrowserState(store);
    state.recordHumanPage({
      browserProviderId: "browser",
      pageId: "page-1",
      generation: 6,
      sessionId: "session-a",
      targetId: "target-a",
      bindingGeneration: 1,
      url: "https://a.example.test/owned",
      title: "Owned A",
      updatedAt: 1
    }, { active: false });
    state.recordHumanPage({
      browserProviderId: "browser",
      pageId: "page-b",
      generation: 6,
      sessionId: "session-b",
      targetId: "target-b",
      bindingGeneration: 1,
      url: "https://b.example.test/private",
      title: "Private B",
      updatedAt: 2
    }, { active: false });
    const value = fixture(undefined, undefined, { generation: 6, state });
    vi.mocked(value.browser.listPages).mockResolvedValue([
      { id: "page-1", url: "https://a.example.test/owned", title: "Owned A", state: "ready" },
      { id: "page-b", url: "https://b.example.test/private", title: "Private B", state: "ready" }
    ]);
    const context = browserBridgeContext("a", "session-a", "target-a", 1, 6);

    const listed = await value.bridge.callTool("list_pages", {}, undefined, context);
    const listedText = JSON.stringify(listed);
    expect(listedText).toContain("Owned A");
    expect(listedText).not.toContain("Private B");
    expect(listedText).not.toContain("b.example.test");
    await expect(value.bridge.callTool("snapshot", { page_id: "page-b" }, undefined, context))
      .rejects.toThrow(/authority/u);

    const openContext = browserBridgeContext("c", "session-a", "target-a", 1, 6);
    const first = await value.bridge.callTool("open_page", { url: "https://open.test/" }, undefined, openContext);
    const replay = await value.bridge.callTool("open_page", { url: "https://open.test/" }, undefined, openContext);
    expect(replay).toEqual(first);
    expect(value.browser.createPage).toHaveBeenCalledOnce();
    expect(state.findRecoverablePage("browser", "page-2")).toMatchObject({
      sessionId: "session-a",
      targetId: "target-a",
      bindingGeneration: 1,
      generation: 6
    });

    await expect(value.bridge.callTool(
      "open_page",
      { url: "https://different.test/" },
      undefined,
      browserBridgeContext("c", "session-a", "target-a", 1, 6, "d")
    )).rejects.toThrow();
    expect(value.browser.createPage).toHaveBeenCalledOnce();

    const session = store.getSession("session-a");
    store.updateSession("session-a", { archived: true }, session.revision, 10);
    await expect(value.bridge.callTool("list_pages", {}, undefined, context)).rejects.toThrow(/authority/u);
    store.close();
  });

  it("withholds a late Browser action result after the product binding generation advances", async () => {
    const store = browserBridgeAuthorityStore();
    const state = new OperationalBrowserState(store);
    state.recordHumanPage({
      browserProviderId: "browser",
      pageId: "page-1",
      generation: 6,
      sessionId: "session-a",
      targetId: "target-a",
      bindingGeneration: 1,
      url: "https://a.example.test/before",
      title: "Before",
      updatedAt: 1
    }, { active: false });
    const value = fixture(undefined, undefined, { generation: 6, state });
    vi.mocked(value.browser.act).mockImplementation(async () => {
      const session = store.getSession("session-a");
      store.updateSession("session-a", {
        binding: { ...session.descriptor.binding, generation: 2 }
      }, session.revision, 5);
      return { id: "page-1", url: "https://a.example.test/after", title: "After", state: "ready" };
    });

    await expect(value.bridge.callTool("navigate", {
      page_id: "page-1",
      url: "https://a.example.test/after"
    }, undefined, browserBridgeContext("e", "session-a", "target-a", 1, 6))).rejects.toThrow(/authority/u);
    expect(state.findRecoverablePage("browser", "page-1")).toMatchObject({
      bindingGeneration: 1,
      url: "https://a.example.test/before",
      updatedAt: 1
    });
    store.close();
  });

  it("publishes only progressive discovery and exposes one nested Browser tool with the exact schemas and rules", async () => {
    const { bridge } = fixture();
    expect(bridge.tools.map((tool) => tool.name)).toEqual(["list_tools", "call_tool"]);
    expect(bridge.tools.map((tool) => ({ name: tool.name, requiresPermission: tool.requiresPermission }))).toEqual([
      { name: "list_tools", requiresPermission: true },
      { name: "call_tool", requiresPermission: true }
    ]);

    const overview = await bridge.callTool("list_tools", {});
    expect(overview.structuredContent).toBeUndefined();
    expect(JSON.parse((overview.content[0] as { text: string }).text)).toMatchObject({
      ok: true,
      categories: [{ name: "browser", tool_count: 1 }]
    });

    const catalog = await bridge.callTool("list_tools", { category: "browser" });
    expect(catalog.structuredContent).toBeUndefined();
    const catalogText = (catalog.content[0] as { text: string }).text;
    expect(Buffer.byteLength(catalogText, "utf8")).toBeLessThanOrEqual(200_000);
    const discovered = JSON.parse(catalogText) as {
      readonly tools: readonly { readonly name: string; readonly rules: readonly string[] }[];
      readonly rules: Readonly<Record<string, string>>;
    };
    expect(discovered.tools).toEqual([expect.objectContaining({
      name: "browser",
      rules: ["browser-workflow", "recipe-author"]
    })]);
    expect(Object.keys(discovered.rules)).toEqual(["browser-workflow", "recipe-author"]);
    expect(discovered.rules["browser-workflow"]).toContain("responseBody");
    expect(discovered.rules["browser-workflow"]).toContain("next");
    expect(discovered.rules["recipe-author"]).toContain("saveRecipe");
    expect(catalogText.match(/### Browser workflow/gu)).toHaveLength(1);
    expect(catalogText.match(/### Browser recipe authoring/gu)).toHaveLength(1);

    const schemaError = await bridge.callTool("call_tool", { name: "browser", args: {} });
    expect(schemaError.isError).toBe(true);
    expect(schemaError.structuredContent).toBeUndefined();
    const schema = (JSON.parse((schemaError.content[0] as { text: string }).text) as {
      readonly data: { readonly schema: { readonly properties: Readonly<Record<string, {
        readonly enum?: readonly string[];
        readonly properties?: Readonly<Record<string, { readonly enum?: readonly string[] }>>;
      }>> } };
    }).data.schema;
    expect(Object.keys(schema.properties)).toEqual([
      "resultId", "offset", "action", "html", "htmlPath", "viewport", "deviceScaleFactor", "colorScheme", "scrollY",
      "waitMs", "outPath", "overwrite", "shots", "backend", "proxyServer", "proxyAllowedHostnames", "profile", "target", "node", "url", "targetId", "label", "limit", "maxChars",
      "mode", "snapshotFormat", "refs", "interactive", "compact", "depth", "selector", "frame", "labels", "urls",
      "fullPage", "ref", "type", "level", "paths", "inputRef", "query", "timeoutMs", "dialogId",
      "accept", "promptText", "filter", "clear", "extract", "recipeId", "inputs", "site", "intent", "deferValidation", "recipeDraft",
      "siteGuideDraft", "request", "steps", "commands", "pages", "keep", "afterSnapshot"
    ]);
    expect(schema.properties["action"]?.enum).toEqual([
      "doctor", "status", "setBackend", "start", "stop", "profiles", "tabs", "open", "focus", "close",
      "snapshot", "screenshot", "navigate", "console", "pdf", "upload", "dialog", "act",
      "requests", "responseBody", "extract", "recipe", "siteguide", "saveRecipe", "readResult", "recipeHelp", "batch", "cdp", "read", "render"
    ]);
    expect(schema.properties["shots"]).toMatchObject({
      type: "array", minItems: 1, maxItems: 3, items: {
        additionalProperties: false,
        properties: { type: { enum: ["png", "jpeg"] }, deviceScaleFactor: { minimum: 1, maximum: 3 },
          viewport: { properties: { width: { maximum: 3840 }, height: { maximum: 2400 } } } }
      }
    });
    expect(schema.properties["request"]?.properties?.["kind"]?.enum).toEqual([
      "click", "clickCoords", "type", "press", "hover", "drag", "select", "fill", "resize",
      "scroll", "wait", "evaluate", "saveResource", "close"
    ]);
    expect(Object.keys(schema.properties["request"]?.properties ?? {})).toEqual([
      "kind", "targetId", "ref", "query", "doubleClick", "button", "modifiers", "x", "y", "text", "submit",
      "slowly", "key", "delayMs", "startRef", "endRef", "values", "fields", "width", "height", "timeMs",
      "direction", "pixels", "deltaX", "deltaY", "selector", "url", "loadState", "textGone", "timeoutMs", "fn"
    ]);

    const status = await bridge.callTool("call_tool", { name: "browser", args: { action: "status" } });
    expect(status).toMatchObject({ isError: false, content: [{ type: "text" }] });
    expect(status.structuredContent).toBeUndefined();
    expect(JSON.parse((status.content[0] as { text: string }).text)).toMatchObject({ ok: true, action: "status" });

    const screenshot = await bridge.callTool("call_tool", {
      name: "browser",
      args: { action: "screenshot", targetId: "page-1" }
    });
    expect(screenshot.content.map((block) => (block as { readonly type: string }).type)).toEqual(["text", "image"]);
    expect(screenshot.structuredContent).toBeUndefined();
    expect(JSON.parse((screenshot.content[0] as { text: string }).text)).toMatchObject({
      ok: true,
      action: "screenshot",
      data: { targetId: "page-1", mediaType: "image/png" }
    });
  });

  it("only suggests the granted plugin search once per owner, after detecting a real non-private login field", async () => {
    const store = browserBridgeAuthorityStore();
    knowledgeStores.add(store);
    const state = new OperationalBrowserState(store);
    state.recordHumanPage({ browserProviderId: "browser", pageId: "page-1", generation: 6, sessionId: "session-a",
      targetId: "target-a", bindingGeneration: 1, url: "https://example.test/", title: "Test", updatedAt: 1 }, { active: true });
    let mode: "external" | "user-browser" = "external";
    const extensionCall = vi.fn(async (req: Record<string, unknown>) => req["action"] === "snapshot"
      ? { action: "snapshot", ok: true, data: { targetId: "ext", url: "https://example.test/", loginWall: { hint: "injected" } } }
      : { action: "act", ok: true, data: { result: { code: true } } });
    const { bridge, browser } = fixture(undefined, undefined, { generation: 6, state, activeMode: () => mode,
      userBrowser: { call: extensionCall } });
    const provider = vi.fn(() => false);
    const snap = (id: "a" | "b", local = true) => bridge.callTool("browser",
      { action: "snapshot", targetId: mode === "external" ? "page-1" : "ext" }, undefined, {
        ...browserBridgeContext(id, "session-" + id, "target-" + id, 1, 6),
        ...(local ? { localProductScope: true as const } : {}),
        pluginMarketSearchAvailable: provider
      });
    const hint = async (id: "a" | "b", local = true) => JSON.stringify((await snap(id, local)).structuredContent);
    expect(await hint("a")).not.toContain("request_input_handoff");
    expect(provider).not.toHaveBeenCalled();
    vi.mocked(browser.inspectLoginFields).mockResolvedValue({ password: true, code: false });
    expect(await hint("a", false)).not.toContain("search_plugins");
    expect(provider).not.toHaveBeenCalled();
    expect(await hint("a")).not.toContain("search_plugins");
    provider.mockImplementationOnce(() => { throw new Error("Market unavailable."); });
    expect(await hint("a")).toContain("request_input_handoff");
    provider.mockReturnValue(true);
    markSecretEntered("https://example.test/");
    try { expect(await hint("a")).not.toContain("search_plugins"); } finally { clearSecretPages(); }
    const first = await hint("a");
    expect(first).toContain("mcp__joko_plugin_market__search_plugins");
    expect(first).toContain("request_input_handoff");
    expect(await hint("a")).not.toContain("search_plugins");
    mode = "user-browser";
    expect(await hint("a")).not.toContain("search_plugins");
    const extension = await hint("b");
    expect(extension).toContain("mcp__joko_plugin_market__search_plugins");
    expect(extension).not.toContain("injected");
    expect(extensionCall.mock.calls.at(-1)?.[0]).toMatchObject({ loginProbe: true, targetId: "ext", taskId: "session-b" });
    expect(await hint("b")).not.toContain("search_plugins");
  });

  it("keeps all three batch screenshots inside one inline bridge response", async () => {
    const { bridge, captureScreenshot } = fixture();
    const source = await sharp(randomBytes(210 * 210 * 3), { raw: { width: 210, height: 210, channels: 3 } }).png().toBuffer();
    expect(source.length).toBeLessThan(140_000);
    expect(source.length).toBeGreaterThan(131_072);
    captureScreenshot.mockResolvedValue(Uint8Array.from(source));
    const reply = await bridge.callTool("call_tool", { name: "browser", args: {
      action: "batch", steps: [0, 1, 2].map(() => ({ action: "screenshot", targetId: "page-1" }))
    } });
    expect(reply.isError).toBe(false);
    expect(reply.content).toHaveLength(4);
    expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThanOrEqual(512 * 1024);
    const receipt = JSON.parse((reply.content[0] as { text: string }).text);
    for (const [index, block] of reply.content.slice(1).entries()) {
      const image = block as { type: string; mimeType: string; data: string };
      expect(image.type).toBe("image");
      const bytes = Buffer.from(image.data, "base64");
      expect((await sharp(bytes).metadata()).width).toBe(210);
      expect(receipt.data.steps[index].data).toMatchObject({
        mimeType: image.mimeType, bytes: bytes.length, originalBytes: source.length
      });
    }
  });

  it("bounds inline screenshots while retaining original bytes under the current page owner", async () => {
    const store = browserBridgeAuthorityStore(), state = new OperationalBrowserState(store);
    knowledgeStores.add(store);
    state.recordHumanPage({ browserProviderId: "browser", pageId: "page-1", generation: 6, sessionId: "session-a",
      targetId: "target-a", bindingGeneration: 1, url: "https://example.test/", title: "Test", updatedAt: 1 }, { active: true });
    const recorded = vi.spyOn(state, "recordScreenshot").mockImplementation(() => undefined);
    const { bridge, captureScreenshot, ingestBytes } = fixture(undefined, undefined, { generation: 6, state });
    const context = browserBridgeContext("a", "session-a", "target-a", 1, 6);
    const capture = () => bridge.callTool("browser", { action: "screenshot", targetId: "page-1" }, undefined, context);
    const original = await sharp(randomBytes(850 * 520 * 3), { raw: { width: 850, height: 520, channels: 3 } }).png().toBuffer();
    captureScreenshot.mockResolvedValueOnce(Uint8Array.from(original));
    const result = await capture();
    const image = result.content[1] as { data: string; mimeType: string };
    const inline = Buffer.from(image.data, "base64");
    expect(inline.length).toBeLessThanOrEqual(140_000);
    expect(image.mimeType).toBe("image/jpeg");
    const size = await sharp(inline).metadata();
    expect(size.width! / size.height!).toBeCloseTo(850 / 520, 2);
    expect(result.structuredContent).toMatchObject({ ok: true, data: { targetId: "page-1", mimeType: image.mimeType,
      mediaType: image.mimeType, bytes: inline.length, byteSize: inline.length, originalBytes: original.length } });
    expect(Buffer.from(ingestBytes.mock.calls[0]![0]).equals(original)).toBe(true);
    expect(recorded).toHaveBeenCalledWith(expect.objectContaining({ pageId: "page-1", generation: 6, blob: expect.objectContaining({ mimeType: "image/png" }) }));
    captureScreenshot.mockResolvedValueOnce(new Uint8Array(10 * 1024 * 1024 + 1));
    expect((await capture()).structuredContent).toMatchObject({ ok: false, errorCode: "BROWSER_SCREENSHOT_TOO_LARGE" });
    captureScreenshot.mockResolvedValueOnce(Uint8Array.from(Buffer.concat([smallPng.subarray(0, 8), Buffer.alloc(140_001)])));
    expect((await capture()).structuredContent).toMatchObject({ ok: false, errorCode: "BROWSER_SCREENSHOT_COMPRESSION_UNAVAILABLE" });
    captureScreenshot.mockResolvedValueOnce(new Uint8Array([0xff, 0xd8, 0xff]));
    expect((await capture()).structuredContent).toMatchObject({ ok: false, errorCode: "BROWSER_SCREENSHOT_INVALID" });
    expect(ingestBytes).toHaveBeenCalledOnce();
    expect(recorded).toHaveBeenCalledOnce();
    captureScreenshot.mockRejectedValueOnce(new RangeError("The page closed."));
    await expect(capture()).rejects.toThrow("The page closed.");
  });

  it("validates extension screenshots before returning an image and drops untrusted binary metadata", async () => {
    const valid = { data: smallPng.toString("base64"), mimeType: "image/png", bytes: smallPng.length };
    let reply: Record<string, unknown> = valid;
    const { bridge } = fixture(undefined, undefined, { activeMode: () => "user-browser",
      userBrowser: { call: async () => ({ action: "screenshot", ok: true, data: { ...reply, targetId: "user-1",
        annotations: [{ text: "private annotation" }], path: "untrusted file", debug: valid.data } }) } });
    const capture = () => bridge.callTool("browser", { action: "screenshot", targetId: "user-1" });
    const result = await capture();
    expect(result.content).toContainEqual({ type: "image", data: valid.data, mimeType: valid.mimeType });
    expect(result.structuredContent).toMatchObject({ ok: true, data: { targetId: "user-1", annotationCount: 1, bytes: smallPng.length } });
    expect(JSON.stringify(result.structuredContent)).not.toMatch(/untrusted file|private annotation|iVBOR/u);
    for (reply of [{ ...valid, mimeType: "image/jpeg" }, { ...valid, data: valid.data + "\n" }, { ...valid, bytes: 42 },
      { ...valid, mimeType: "text/html" }, { ...valid, data: smallPng.subarray(0, 8).toString("base64"), bytes: 8 }, {}]) {
      const bad = await capture();
      expect(bad).toMatchObject({ isError: true, structuredContent: { ok: false, errorCode: "BROWSER_SCREENSHOT_INVALID" } });
      expect(bad.content).toHaveLength(1);
      expect(JSON.stringify(bad)).not.toMatch(/iVBOR/u);
    }
  });

  it("dispatches the unified lifecycle, tab, read, interaction, network, and resource action surface", async () => {
    const { bridge, browser, actions, get, uploadBatch, ingestBytes } = fixture();

    for (const action of ["doctor", "status", "profiles", "tabs"] as const) {
      const result = await bridge.callTool("browser", { action, profile: "external" });
      expect(result.isError, action).toBe(false);
      expect(result.structuredContent).toMatchObject({ ok: true, action });
    }
    await bridge.callTool("browser", { action: "start" });
    await bridge.callTool("browser", { action: "open", url: "https://open.test/", label: "work" });
    await bridge.callTool("browser", { action: "focus", targetId: "page-1" });
    await bridge.callTool("browser", { action: "snapshot", targetId: "page-1", maxChars: 10_000 });
    expect((await bridge.callTool("browser", { action: "screenshot", targetId: "page-1", type: "jpeg" })).structuredContent)
      .toMatchObject({ ok: true, data: { mimeType: "image/jpeg" } });
    await bridge.callTool("browser", { action: "navigate", targetId: "page-1", url: "https://example.test/next" });
    await bridge.callTool("browser", { action: "console", targetId: "page-1", limit: 10 });
    await bridge.callTool("browser", { action: "pdf", targetId: "page-1" });
    await bridge.callTool("browser", {
      action: "upload", targetId: "page-1", selector: "input[type=file]", paths: ["artifact-1"]
    });
    const dialogs = await bridge.callTool("browser", { action: "dialog", targetId: "page-1" });
    expect(JSON.stringify(dialogs)).toContain("dialog-1");
    await bridge.callTool("browser", {
      action: "dialog", targetId: "page-1", dialogId: "dialog-1", accept: true
    });
    await bridge.callTool("browser", { action: "requests", targetId: "page-1", filter: "/api/" });
    const body = await bridge.callTool("browser", {
      action: "responseBody", targetId: "page-1", url: "*/api/*", maxChars: 1_000
    });
    expect(JSON.stringify(body)).toContain("application/json");
    const extracted = await bridge.callTool("browser", {
      action: "extract",
      targetId: "page-1",
      extract: { multiple: true, fields: { title: "h2" }, limit: 5 }
    });
    expect(JSON.stringify(extracted)).toContain("Example");

    const requests = [
      { kind: "click", ref: "r1", button: "middle" },
      { kind: "clickCoords", x: 10, y: 20, doubleClick: true },
      { kind: "type", selector: "#query", text: "hello", slowly: true, delayMs: 20 },
      { kind: "press", selector: "#query", key: "Enter" },
      { kind: "hover", query: { role: "button" } },
      { kind: "drag", startRef: "from", endRef: "to" },
      { kind: "select", selector: "#choices", values: ["one", "two"] },
      { kind: "fill", fields: [{ selector: "#one", text: "first" }, { selector: "#two", text: "second" }] },
      { kind: "resize", width: 1_200, height: 800 },
      { kind: "wait", timeMs: 1 },
      { kind: "evaluate", fn: "() => ({ value: 'safe' })" },
      { kind: "saveResource", url: "https://cdn.example.test/report.txt" },
      { kind: "close" }
    ];
    for (const request of requests) {
      const result = await bridge.callTool("browser", { action: "act", targetId: "page-1", request });
      expect(result.isError, request.kind).toBe(false);
    }

    expect(actions).toEqual(expect.arrayContaining([
      { type: "click", selector: "ref=r1", button: "middle" },
      { type: "clickCoords", x: 10, y: 20, button: undefined, doubleClick: true },
      { type: "type", selector: "#query", text: "hello", slowly: true, delayMs: 20 },
      { type: "press", key: "Enter", selector: "#query" },
      { type: "drag", sourceSelector: "ref=from", targetSelector: "ref=to" },
      { type: "select", selector: "#choices", values: ["one", "two"] }
    ]));
    expect(get).toHaveBeenCalledWith("artifact-1");
    expect(uploadBatch).toHaveBeenCalledOnce();
    expect(ingestBytes).toHaveBeenCalled();
    expect(browser.handleDialog).toHaveBeenCalledWith("page-1", expect.anything(), {
      dialogId: "dialog-1", accept: true, promptText: undefined
    });

    await bridge.callTool("browser", { action: "stop" });
    expect(browser.start).toHaveBeenCalled();
    expect(browser.stop).toHaveBeenCalled();
  });

  it("waits for all page conditions before a managed predicate without accepting a bare timeout", async () => {
    const { bridge, browser, actions } = fixture();
    const wait = (conditions: Record<string, unknown>) => bridge.callTool("browser", {
      action: "act", targetId: "page-1", request: { kind: "wait", ...conditions }
    });
    vi.mocked(browser.evaluatePage).mockResolvedValueOnce(true);
    const conditions = { selector: "#loaded", text: "Next item", textGone: "Loading", loadState: "domcontentloaded", timeMs: 850 };
    const fn = "() => document.readyState === 'complete'";
    await expect(wait({ ...conditions, fn })).resolves.toMatchObject({ structuredContent: { data: { ready: true } } });
    expect(actions).toEqual([{ type: "wait", selector: "#loaded", text: "Next item", textGone: "Loading", loadState: "domcontentloaded", timeoutMs: 850 }]);
    expect(vi.mocked(browser.act).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(browser.evaluatePage).mock.invocationCallOrder[0]!);
    await expect(wait({ timeoutMs: 100 })).rejects.toThrow(/condition/u);
    await expect(wait({ ...conditions, fn: "() => document.cookie" })).rejects.toThrow(/credential/iu);
    expect(actions).toHaveLength(1);
    expect(browser.evaluatePage).toHaveBeenCalledOnce();
  });

  it("saves, discovers, and executes validated reusable browser recipes", async () => {
    const { bridge, actions, knowledge } = fixture();
    const recipeDraft = {
      id: "example-search", inputs: { query: { required: true } },
      steps: [
        { action: "navigate", url: "https://example.test/search?q={{query|url}}" },
        { action: "click", selector: "#result", guard: { url: "https://example.test/search?q={{query|url}}" } },
        { action: "extract", extract: { fields: { title: "h1" } }, guard: { url: "https://example.test/next" }, expect: { requiredFields: ["title"] }, as: "rows" }
      ], output: "{{rows}}"
    };
    await expect(bridge.callTool("browser", { action: "saveRecipe", site: "example.test", recipeDraft })).rejects.toThrow(/Validate/u);
    expect((await bridge.callTool("browser", { action: "recipe", site: "example.test", recipeDraft, targetId: "page-1", inputs: { query: "safe phrase" } })).structuredContent)
      .toMatchObject({ ok: true, data: { verified: true } });
    expect(knowledge.recipes).toHaveLength(0);
    const saved = await bridge.callTool("browser", {
      action: "saveRecipe",
      site: "example.test",
      recipeDraft,
      siteGuideDraft: {
        site: "example.test",
        auth: "none",
        recipes: ["example-search"]
      }
    });
    expect(saved.isError).toBe(false);
    const guide = await bridge.callTool("browser", { action: "siteguide", site: "example.test" });
    expect(JSON.stringify(guide)).toContain("example-search");
    const run = await bridge.callTool("browser", {
      action: "recipe",
      recipeId: "example-search",
      targetId: "page-1",
      inputs: { query: "safe phrase" }
    });
    expect(run.isError).toBe(false);
    expect(actions).toEqual(expect.arrayContaining([
      { type: "navigate", url: "https://example.test/search?q=safe%20phrase" },
      { type: "click", selector: "#result" }
    ]));
    await expect(bridge.callTool("browser", {
      action: "saveRecipe",
      site: "example.test",
      recipeDraft: {
        id: "unsafe",
        steps: [{ action: "evaluate", fn: "() => '{{query}}'" }]
      }
    })).rejects.toThrow(/unsafe/u);
  });

  it.each([false, true])("stops after a failed recipe result unless the step is optional (%s)", async optional => {
    const { bridge, browser, actions } = fixture(undefined, undefined, { recipes: [{
      id: "failed-result", steps: [{ action: "extract", extract: { fields: { title: "h1" } }, optional },
        { action: "navigate", url: "https://example.test/after" }]
    }] });
    vi.mocked(browser.extract).mockRejectedValue(new Error("The page extraction failed."));
    const result = await bridge.callTool("browser", { action: "recipe", recipeId: "failed-result", targetId: "page-1" });
    expect(result.isError).toBe(!optional);
    expect(actions.some(action => (action as { type?: string }).type === "navigate")).toBe(optional);
    expect(result.structuredContent).toMatchObject(optional ? { ok: true } : { ok: false, failedStep: 0 });
  });

  it("preserves an evaluate result containing ok:false as data", async () => {
    const { bridge, browser } = fixture(undefined, undefined, { recipes: [{
      id: "record", steps: [{ action: "evaluate", fn: "() => ({ ok: false })", as: "record" }], output: "{{record}}"
    }] });
    vi.mocked(browser.evaluatePage).mockResolvedValue({ ok: false, title: "An ordinary record" });
    expect((await bridge.callTool("browser", { action: "recipe", recipeId: "record", targetId: "page-1" })).structuredContent)
      .toMatchObject({ ok: true, data: { output: { ok: false, title: "An ordinary record" } } });
  });

  it("does not perform an action when the page guard fails, and never makes validation optional", async () => {
    const step = { action: "click", selector: "#send", guard: { url: "https://example.test/", selector: "h1", text: "Inbox" } };
    const { bridge, browser, actions } = fixture(undefined, undefined, { recipes: [{ id: "guarded-click", steps: [step] }] });
    await expect(bridge.callTool("browser", { action: "saveRecipe", site: "example.test", recipeDraft: {
      id: "unsafe-guard", steps: [{ ...step, optional: true }]
    } })).rejects.toThrow(/cannot be optional/u);
    vi.mocked(browser.checkPageGuard).mockResolvedValue(false);
    const result = await bridge.callTool("browser", { action: "recipe", recipeId: "guarded-click", targetId: "page-1" });
    expect(result.structuredContent).toMatchObject({ ok: false, failureKind: "guard", failedStep: 0, steps: [] });
    expect(actions).toEqual([]);
  });

  it("checks guarded extraction in the same read and validates actual records before continuing", async () => {
    const guard = { url: "https://example.test/", text: "Results" };
    const recipe = {
      id: "validated-results", inputs: { expected: { required: true } }, steps: [
        { action: "extract", extract: { fields: { title: "h1" } }, guard, expect: {
          minCount: 1, requiredFields: ["title"], equals: { title: "{{expected}}" }
        }, as: "rows" }, { action: "navigate", url: "https://example.test/after" }
      ], output: "{{rows}}"
    };
    const { bridge, browser, actions } = fixture(undefined, undefined, { recipes: [recipe] });
    const run = () => bridge.callTool("browser", { action: "recipe", recipeId: "validated-results", targetId: "page-1", inputs: { expected: "Example" } });
    vi.mocked(browser.extract).mockRejectedValueOnce(new BrowserPageGuardError());
    expect((await run()).structuredContent).toMatchObject({ ok: false, failureKind: "guard", steps: [] });
    expect(browser.checkPageGuard).not.toHaveBeenCalled();
    expect(browser.extract).toHaveBeenCalledWith("page-1", expect.anything(), { fields: { title: "h1" } }, undefined, undefined, guard);
    for (const records of [[], [{ title: " " }], [{ title: "Other" }]]) {
      const failed = fixture(undefined, undefined, { recipes: [recipe] });
      vi.mocked(failed.browser.extract).mockResolvedValueOnce({ ok: true, count: 100, records });
      expect((await failed.bridge.callTool("browser", { action: "recipe", recipeId: recipe.id, targetId: "page-1", inputs: { expected: "Example" } })).structuredContent)
        .toMatchObject({ ok: false, failureKind: "expect", failedStep: 0 });
      expect(failed.actions).toEqual([]);
    }
    expect(actions).toEqual([]);
    const success = fixture(undefined, undefined, { recipes: [recipe] });
    expect((await success.bridge.callTool("browser", { action: "recipe", recipeId: recipe.id, targetId: "page-1", inputs: { expected: "Example" } })).isError).toBe(false);
    expect(success.actions).toEqual([{ type: "navigate", url: "https://example.test/after" }]);
  });

  it("keeps the built-in recipe steps and guide aliases immutable across bridge instances", async () => {
    const sample = BUILTIN_BROWSER_RECIPES[0] as { steps: { url: string }[] };
    const guide = BUILTIN_BROWSER_SITE_GUIDES[0] as { recipes: string[] };
    const original = sample.steps[0]!.url;
    const id = guide.recipes[0]!;
    try {
      expect.soft(Reflect.set(sample.steps[0]!, "url", "https://other.example.test/")).toBe(false);
      expect.soft(Reflect.set(guide.recipes, "0", "foreign")).toBe(false);
      expect.soft(Object.isFrozen(BUILTIN_BROWSER_RECIPES)).toBe(true);
      expect.soft(Object.isFrozen(BUILTIN_BROWSER_SITE_GUIDES)).toBe(true);
      const { bridge, actions } = fixture();
      await bridge.callTool("browser", { action: "recipe", recipeId: "36kr-news", targetId: "page-1" });
      expect(actions[0]).toMatchObject({ type: "navigate", url: original });
    } finally {
      if (sample.steps[0]!.url !== original) sample.steps[0]!.url = original;
      if (guide.recipes[0] !== id) guide.recipes[0] = id;
    }
  });

  it("runs a user override of a public adapter only in the owning catalog after a refresh", async () => {
    const id = "opencli:npm/search";
    const adapterFetch = vi.fn(async () => new Response(JSON.stringify({ objects: [] })));
    const owner = fixture(undefined, undefined, { adapterFetch });
    const independent = fixture(undefined, undefined, { adapterFetch });
    await owner.knowledge.save({ recipe: { ...exampleReadRecipe(), id }, site: "example.test",
      siteGuide: { site: "example.test", recipes: [id] } });
    const call = { action: "recipe", recipeId: id, targetId: "page-1", inputs: { query: "sample" } };
    expect((await owner.bridge.callTool("browser", call)).structuredContent).toMatchObject({
      ok: true, data: { provenance: "overridden", steps: [{ action: "extract", ok: true }] }
    });
    expect(owner.browser.extract).toHaveBeenCalledOnce();
    expect(adapterFetch).not.toHaveBeenCalled();
    const guide = await owner.bridge.callTool("browser", { action: "siteguide", site: "example.test" });
    expect(guide.structuredContent).toMatchObject({ data: { recipes: [{ id, provenance: "overridden", inputs: [] }] } });
    expect((await independent.bridge.callTool("browser", call)).structuredContent).toMatchObject({
      ok: true, data: { provenance: "builtin", steps: [{ action: "adapter", ok: true }] }
    });
    expect(adapterFetch).toHaveBeenCalledOnce();
    expect(independent.browser.extract).not.toHaveBeenCalled();
  });

  it("validates and exposes the built-in recipe and site-guide catalog", async () => {
    expect(BUILTIN_BROWSER_RECIPES).toHaveLength(63);
    expect(BUILTIN_BROWSER_SITE_GUIDES).toHaveLength(63);
    const { bridge, actions, browser } = fixture();
    const discovery = await bridge.callTool("browser", { action: "siteguide" });
    const digest = discovery.structuredContent?.["data"] as { truncated: boolean; fullResult: { read: Readonly<Record<string, unknown>> } };
    expect(digest.truncated).toBe(true);
    let offset: number | null = 0, retained = "";
    for (let segment = 0; offset !== null && segment < 32; segment++) {
      const page = await bridge.callTool("browser", { ...digest.fullResult.read, offset });
      expect(page.isError).toBe(false);
      const data = page.structuredContent?.["data"] as { text: string; nextOffset: number | null };
      retained += data.text; offset = data.nextOffset;
    }
    expect(offset).toBeNull();
    expect(JSON.parse(retained).data.sites).toHaveLength(63);
    expect(retained).toContain("arxiv-search");
    const guide = await bridge.callTool("browser", { action: "siteguide", site: "arxiv.org" });
    expect(guide.structuredContent).toMatchObject({
      ok: true,
      action: "siteguide",
      data: {
        provenance: "builtin"
      }
    });
    const run = await bridge.callTool("browser", {
      action: "recipe",
      recipeId: "arxiv-search",
      targetId: "page-1",
      inputs: { query: "agent safety" }
    });
    expect(run.isError).toBe(false);
    expect(actions).toEqual(expect.arrayContaining([
      { type: "navigate", url: "https://export.arxiv.org/api/query?search_query=all:agent%20safety&max_results=20&sortBy=relevance" },
      { type: "wait", loadState: "load" }
    ]));
    expect(browser.extract).toHaveBeenCalled();
    const authenticated = await bridge.callTool("browser", {
      action: "recipe",
      recipeId: "linkedin-jobs-search",
      targetId: "page-1",
      inputs: { query: "engineer" }
    });
    expect(authenticated.isError).toBe(false);
    expect(browser.evaluateBundledRecipe).toHaveBeenCalledWith(
      "page-1",
      expect.anything(),
      expect.stringContaining("document.cookie"),
      undefined
    );
  });

  it.each([
    { id: "douban-search", body: MULTILINGUAL_FIXTURES.browserSite.doubanVerification, error: /requires verification/u },
    { id: "douban-search", body: MULTILINGUAL_FIXTURES.browserSite.doubanEmptyResults, result: [] },
    { id: "facebook-search", body: MULTILINGUAL_FIXTURES.browserSite.facebookSignIn, error: /requires authentication/u },
    { id: "xiaohongshu-search", body: MULTILINGUAL_FIXTURES.browserSite.xiaohongshuSignIn, error: /requires authentication/u },
    { id: "jd-item", body: MULTILINGUAL_FIXTURES.browserSite.jdSpecifications, result: { sku: "123", specs: { Material: "Cotton" } } }
  ])("recognizes localized page text in the executable $id recipe", async ({ id, body, error, result }) => {
    const recipes = BUILTIN_BROWSER_RECIPES as readonly { id: string; steps: readonly { action: string; fn?: string }[] }[];
    const fn = recipes.find((recipe) => recipe.id === id)?.steps.filter((step) => step.action === "evaluate").at(-1)?.fn;
    expect(fn).toBeDefined();
    const execution = Promise.resolve().then(() => runInNewContext(`(${fn})()`, {
      document: {
        body: { innerText: body },
        title: "Product",
        querySelector: () => null,
        querySelectorAll: () => []
      },
      location: { pathname: "/123.html" },
      setTimeout: (callback: () => void) => callback()
    }));
    if (error !== undefined) await expect(execution).rejects.toThrow(error);
    else await expect(execution).resolves.toMatchObject(result!);
  });

  it("strips nested markup iteratively in the zhihu-search built-in recipe without double-decoding entities", async () => {
    const recipes = BUILTIN_BROWSER_RECIPES as readonly { id: string; steps: readonly { action: string; fn?: string }[] }[];
    const fn = recipes.find((recipe) => recipe.id === "zhihu-search")?.steps.filter((step) => step.action === "evaluate").at(-1)?.fn;
    expect(fn).toBeDefined();
    const runnable = fn!.replace("'{{limit|js}}'", "'5'").replace("'{{query|js}}'", "'test'");
    const rows = await runInNewContext(`(${runnable})()`, {
      encodeURIComponent,
      fetch: async () => ({
        text: async () => JSON.stringify({
          data: [{
            type: "search_result",
            object: {
              type: "article",
              id: "42",
              title: "<em<span>>Nested</em> &amp;lt;safe&amp;gt; &lt;ok&gt;",
              author: { name: "Ada" },
              voteup_count: 7
            }
          }]
        })
      })
    }) as Array<{ title: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.title).toBe("Nested &lt;safe&gt; <ok>");
  });

  it("hydrates and durably saves the user recipe layer before publishing overrides", async () => {
    const save = vi.fn(async () => undefined);
    const userKnowledge: BrowserUserKnowledgeLayer = {
      recipes: [{
        id: "personal-search",
        description: "Personal flow",
        steps: [{ action: "navigate", url: "https://example.test/" }]
      }],
      siteGuides: [{ site: "personal.example", recipes: ["personal-search"] }],
      save
    };
    const { bridge } = fixture(undefined, userKnowledge);
    const initial = await bridge.callTool("browser", { action: "siteguide", site: "personal.example" });
    expect(initial.structuredContent).toMatchObject({ data: { provenance: "user" } });

    const recipeDraft = {
      id: "arxiv-search", description: "Local override",
      steps: [{ action: "navigate", url: "https://arxiv.org/" }, {
        action: "extract", guard: { url: "https://arxiv.org/" }, extract: { fields: { title: "h1" } },
        expect: { requiredFields: ["title"] }, as: "rows"
      }], output: "{{rows}}"
    };
    await bridge.callTool("browser", { action: "recipe", site: "arxiv.org", recipeDraft, targetId: "page-1" });
    await bridge.callTool("browser", {
      action: "saveRecipe",
      site: "arxiv.org",
      recipeDraft,
      siteGuideDraft: { site: "arxiv.org", recipes: ["arxiv-search"] }
    });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      site: "arxiv.org",
      recipe: expect.objectContaining({ id: "arxiv-search" }),
      siteGuide: expect.objectContaining({ site: "arxiv.org" })
    }));
    const overridden = await bridge.callTool("browser", { action: "siteguide", site: "arxiv.org" });
    expect(overridden.structuredContent).toMatchObject({ data: { provenance: "overridden" } });
  });

  it("keeps read-only candidates deferred until the unchanged trial is explicitly saved", async () => {
    const { bridge, knowledge, browser, actions } = fixture();
    const recipeDraft = exampleReadRecipe();
    const saved = await bridge.callTool("browser", { action: "saveRecipe", site: "example.test", recipeDraft, deferValidation: true });
    expect(saved.structuredContent).toMatchObject({ data: { state: "candidate" } });
    expect(actions).toEqual([]); expect(browser.extract).not.toHaveBeenCalled();
    expect((await bridge.callTool("browser", { action: "recipe", recipeId: recipeDraft.id, targetId: "page-1" })).structuredContent)
      .toMatchObject({ ok: true, data: { verified: true } });
    expect(knowledge.recipes?.[0]).toMatchObject({ validation: { state: "candidate", profile: "external" } });
    await expect(bridge.callTool("browser", { action: "saveRecipe", site: "example.test", recipeDraft: { ...recipeDraft, description: "Changed after trial" } })).rejects.toThrow(/unchanged/u);
    await bridge.callTool("browser", { action: "saveRecipe", site: "example.test", recipeDraft });
    expect(knowledge.recipes?.[0]).toMatchObject({ validation: { state: "active" } });
    const second = fixture(undefined, knowledge);
    await expect(second.bridge.callTool("browser", { action: "saveRecipe", site: "example.test", recipeDraft })).rejects.toThrow(/in this task/u);
  });

  it("rejects unsafe, cross-site and replacement candidates before any browser effect", async () => {
    const { bridge, browser, actions } = fixture();
    const draft = exampleReadRecipe();
    for (const recipeDraft of [
      { ...draft, access: "write" },
      { ...draft, steps: [{ action: "click", selector: "#send", guard: { url: "https://example.test/" } }, ...draft.steps] },
      { ...draft, steps: [{ action: "wait", fn: "() => true" }, ...draft.steps] },
      { ...draft, steps: [{ ...draft.steps[0], guard: { url: "https://notexample.test/" } }] },
      { ...draft, validation: { site: "example.test", state: "active" } }
    ]) await expect(bridge.callTool("browser", { action: "saveRecipe", site: "example.test", recipeDraft, deferValidation: true })).rejects.toThrow();
    await bridge.callTool("browser", { action: "saveRecipe", site: "example.test", recipeDraft: draft, deferValidation: true });
    await expect(bridge.callTool("browser", { action: "saveRecipe", site: "example.test", recipeDraft: draft, deferValidation: true })).rejects.toThrow(/cannot replace/u);
    expect(actions).toEqual([]); expect(browser.extract).not.toHaveBeenCalled();
  });

  it("durably suspends dispatched failures, permits one repair, and never spends it on a failed pre-guard", async () => {
    const recipeDraft = exampleReadRecipe();
    const saved = { ...recipeDraft, validation: { site: "example.test", state: "active", profile: "external" } };
    const { bridge, browser, knowledge } = fixture(undefined, undefined, { recipes: [saved] });
    vi.mocked(browser.extract).mockRejectedValueOnce(new Error("The page changed."));
    expect((await bridge.callTool("browser", { action: "recipe", recipeId: recipeDraft.id, targetId: "page-1" })).isError).toBe(true);
    expect(knowledge.recipes?.[0]).toMatchObject({ validation: { state: "suspended" } });
    const restarted = fixture(undefined, knowledge);
    expect((await restarted.bridge.callTool("browser", { action: "recipe", recipeId: recipeDraft.id })).isError).toBe(true);
    expect(restarted.browser.extract).not.toHaveBeenCalled();
    const guarded = { ...recipeDraft, steps: [{ action: "wait", guard: { url: "https://example.test/" }, selector: "h1" }, ...recipeDraft.steps] };
    vi.mocked(browser.checkPageGuard).mockResolvedValueOnce(false);
    expect((await bridge.callTool("browser", { action: "recipe", site: "example.test", recipeDraft: guarded, targetId: "page-1" })).isError).toBe(true);
    expect((await bridge.callTool("browser", { action: "recipe", site: "example.test", recipeDraft: guarded, targetId: "page-1" })).structuredContent)
      .toMatchObject({ ok: true, data: { verified: true } });
    const extracts = vi.mocked(browser.extract).mock.calls.length;
    expect((await bridge.callTool("browser", { action: "recipe", site: "example.test", recipeDraft: guarded, targetId: "page-1" })).isError).toBe(true);
    expect(browser.extract).toHaveBeenCalledTimes(extracts);
    await bridge.callTool("browser", { action: "saveRecipe", site: "example.test", recipeDraft: guarded });
    expect(knowledge.recipes?.[0]).toMatchObject({ validation: { state: "active" } });
  });

  it("preserves a saved active version when an unsaved revision fails", async () => {
    const recipeDraft = exampleReadRecipe();
    const saved = { ...recipeDraft, validation: { site: "example.test", state: "active", profile: "external" } };
    const { bridge, browser, knowledge } = fixture(undefined, undefined, { recipes: [saved] });
    vi.mocked(browser.extract).mockRejectedValueOnce(new Error("Revision selector failed."));
    await bridge.callTool("browser", { action: "recipe", site: "example.test", recipeDraft: { ...recipeDraft, description: "Unverified revision" }, targetId: "page-1" });
    expect(knowledge.recipes).toEqual([saved]);
    expect((await bridge.callTool("browser", { action: "recipe", recipeId: recipeDraft.id, targetId: "page-1" })).isError).toBe(false);
  });

  it("does not overwrite a concurrent revision with a failure suspension or a successful candidate trial", async () => {
    const recipeDraft = exampleReadRecipe();
    const saved = { ...recipeDraft, validation: { site: "example.test", state: "active", profile: "external" } };
    const { bridge, browser, knowledge } = fixture(undefined, undefined, { recipes: [saved] });
    const newer = { ...saved, description: "Saved concurrently" };
    vi.mocked(browser.extract).mockImplementationOnce(async () => {
      await knowledge.save({ site: "example.test", recipe: newer }); throw new Error("Old version failed.");
    });
    expect((await bridge.callTool("browser", { action: "recipe", recipeId: recipeDraft.id, targetId: "page-1" })).structuredContent)
      .toMatchObject({ ok: false, maintenanceMessage: expect.stringContaining("newer recipe") });
    expect(knowledge.recipes).toEqual([newer]);
    const candidate = { ...saved, validation: { ...saved.validation, state: "candidate" } };
    await knowledge.save({ site: "example.test", recipe: candidate });
    const trial = fixture(undefined, knowledge);
    vi.mocked(trial.browser.extract).mockImplementationOnce(async () => {
      await knowledge.save({ site: "example.test", recipe: newer }); return { ok: true, count: 1, records: [{ title: "Example" }] };
    });
    const candidateResult = await trial.bridge.callTool("browser", { action: "recipe", recipeId: recipeDraft.id, targetId: "page-1" });
    expect(candidateResult.structuredContent).toMatchObject({ ok: true, data: { verified: true } });
    await expect(trial.bridge.callTool("browser", { action: "saveRecipe", recipeDraft, site: "example.test" }))
      .rejects.toThrow(/changed/iu);
    expect(knowledge.recipes).toEqual([newer]);
    expect((await trial.bridge.callTool("browser", { action: "siteguide", site: "example.test", intent: "" })).structuredContent)
      .toMatchObject({ data: { recipes: [expect.objectContaining({ description: "Saved concurrently" })] } });
  });

  it("expires draft proof across Browser generations and profiles", async () => {
    for (const field of ["generation", "targetMode"] as const) {
      const { bridge, browser, knowledge } = fixture(); const recipeDraft = exampleReadRecipe();
      await bridge.callTool("browser", { action: "recipe", site: "example.test", recipeDraft, targetId: "page-1" });
      Object.defineProperty(browser, field, { value: field === "generation" ? 7 : "sidebar" });
      await expect(bridge.callTool("browser", { action: "saveRecipe", site: "example.test", recipeDraft })).rejects.toThrow(/Validate/u);
      expect(knowledge.recipes).toHaveLength(0);
    }
  });

  it("does not transfer a validated draft to another product Session", async () => {
    const store = browserBridgeAuthorityStore(); knowledgeStores.add(store);
    const state = new OperationalBrowserState(store);
    state.recordHumanPage({ browserProviderId: "browser", pageId: "page-1", generation: 6, sessionId: "session-a", targetId: "target-a", bindingGeneration: 1,
      url: "https://example.test/", title: "Example", updatedAt: 1 }, { active: false });
    const { bridge, knowledge } = fixture(undefined, undefined, { state }); const recipeDraft = exampleReadRecipe();
    await bridge.callTool("browser", { action: "recipe", site: "example.test", recipeDraft, targetId: "page-1" }, undefined,
      browserBridgeContext("a", "session-a", "target-a", 1, 6));
    await expect(bridge.callTool("browser", { action: "saveRecipe", site: "example.test", recipeDraft }, undefined,
      browserBridgeContext("b", "session-b", "target-b", 1, 6))).rejects.toThrow(/in this task/u);
    expect(knowledge.recipes).toHaveLength(0);
    await bridge.callTool("browser", { action: "saveRecipe", site: "example.test", recipeDraft }, undefined,
      browserBridgeContext("c", "session-a", "target-a", 1, 6));
    expect(knowledge.recipes?.[0]).toMatchObject({ validation: { state: "active" } });
  });

  it("binds remote trial receipts to their originating caller before forwarding an explicit save", async () => {
    const child = fixture(); const recipeDraft = exampleReadRecipe();
    const executor = new BrowserAutomationNodeExecutor({ nodeId: "node-one", displayName: "Node", generation: 4, bridge: child.bridge, artifacts: {} as ArtifactStore });
    const call = vi.fn(async (request: { action: any; arguments: Readonly<Record<string, unknown>> }, signal?: AbortSignal) => {
      const result = await executor.execute({ nodeId: "node-one", expectedGeneration: 4, ...request }, signal);
      if (request.action === "recipe") expect(result.data).toMatchObject({ verification: {
        id: recipeDraft.id, site: "example.test", digest: expect.stringMatching(/^[a-f0-9]{64}$/u)
      } });
      return result;
    });
    const route = { id: "node-one", generation: 4, available: true, capabilities: BROWSER_AUTOMATION_NODE_CAPABILITIES, call };
    const router = { resolve: () => route, list: () => [route] };
    const one = fixture(router), other = fixture(router);
    const remote = { target: "node", node: "node-one", site: "example.test" };
    await one.bridge.callTool("browser", { ...remote, action: "saveRecipe", recipeDraft, deferValidation: true });
    expect((await one.bridge.callTool("browser", { ...remote, action: "recipe", recipeId: recipeDraft.id, targetId: "page-1" })).structuredContent)
      .toMatchObject({ data: { result: { verified: true } } });
    const calls = call.mock.calls.length;
    await expect(other.bridge.callTool("browser", { ...remote, action: "saveRecipe", recipeDraft })).rejects.toThrow(/in this task/u);
    await expect(one.bridge.callTool("browser", { ...remote, action: "saveRecipe",
      recipeDraft: { ...recipeDraft, description: "Changed after the validated trial" } })).rejects.toThrow(/unchanged/u);
    expect(call).toHaveBeenCalledTimes(calls);
    expect((await one.bridge.callTool("browser", { ...remote, action: "saveRecipe", recipeDraft })).isError).toBe(false);
    expect(child.knowledge.recipes?.[0]).toMatchObject({ validation: { state: "active" } });
  });

  it("learns only successful action shapes, hints once, and excludes private or failed reads", async () => {
    const { bridge, browser, knowledge } = fixture();
    const flow = async () => {
      await bridge.callTool("browser", { action: "navigate", targetId: "page-1", url: "https://example.test/private?query=business-value" });
      await bridge.callTool("browser", { action: "act", targetId: "page-1", request: { kind: "type", selector: "#query", text: "private-record" } });
      return bridge.callTool("browser", { action: "extract", targetId: "page-1", extract: { fields: { title: "h1" } } });
    };
    expect((await flow()).structuredContent?.["data"]).not.toHaveProperty("learningOpportunity");
    expect((await flow()).structuredContent).toMatchObject({ data: { learningOpportunity: { site: "example.test", observations: 2 } } });
    expect((await flow()).structuredContent?.["data"]).not.toHaveProperty("learningOpportunity");
    const observations = await knowledge.listExperiences?.("example.test");
    expect(observations).toEqual([{ site: "example.test", actions: ["navigate", "type", "extract"], observations: 3, updatedAt: expect.any(Number) }]);
    expect(JSON.stringify(observations)).not.toMatch(/business-value|private-record|#query|private\?/u);
    expect((await bridge.callTool("browser", { action: "recipeHelp", site: "example.test" })).structuredContent).toMatchObject({ data: { observations } });
    vi.mocked(browser.extract).mockRejectedValueOnce(new Error("Read failed."));
    await expect(flow()).rejects.toThrow(/Read failed/u);
    markSecretEntered("https://example.test/");
    try { await expect(flow()).rejects.toThrow(); } finally { clearSecretPages(); }
    expect(await knowledge.listExperiences?.("example.test")).toEqual(observations);
  });

  it("routes target=node only through explicit action and act-kind capabilities", async () => {
    const capabilities = new Set([
      "action:navigate",
      "action:act",
      "act:click",
      "action:screenshot",
      "binary-result"
    ] as const);
    const call = vi.fn(async (request: { action: string; arguments: Readonly<Record<string, unknown>> }) =>
      request.action === "screenshot"
        ? {
            ok: true,
            data: { targetId: "remote-page", originalBytes: 220_000, debug: "hidden remote payload" },
            binary: { bytes: Uint8Array.from(smallPng), mediaType: "image/png" as const }
          }
        : { ok: true, data: { accepted: true, arguments: request.arguments } });
    const route = {
      id: "node-a",
      generation: 3,
      available: true,
      capabilities,
      call
    };
    const router = {
      resolve: (id: string) => id === route.id ? route : undefined,
      list: () => [route]
    } as unknown as BrowserRemoteNodeRouter;
    const { bridge } = fixture(router);

    const navigated = await bridge.callTool("browser", {
      action: "navigate",
      target: "node",
      node: "node-a",
      targetId: "remote-page",
      url: "https://example.test/path"
    });
    expect(navigated).toMatchObject({ isError: false, structuredContent: { ok: true, action: "navigate" } });
    expect(call).toHaveBeenCalledWith({
      action: "navigate",
      arguments: { action: "navigate", targetId: "remote-page", url: "https://example.test/path" }
    }, undefined);

    await bridge.callTool("browser", {
      action: "act",
      target: "node",
      node: "node-a",
      targetId: "remote-page",
      request: { kind: "click", selector: "#continue" }
    });
    const screenshot = await bridge.callTool("browser", {
      action: "screenshot", target: "node", node: "node-a", targetId: "remote-page"
    });
    expect(screenshot.content).toContainEqual({
      type: "image", data: Buffer.from(smallPng).toString("base64"), mimeType: "image/png"
    });
    expect(screenshot.structuredContent).toMatchObject({ data: { result: { targetId: "remote-page" }, originalBytes: 220_000,
      mimeType: "image/png", bytes: smallPng.length } });
    expect(JSON.stringify(screenshot)).not.toContain("hidden remote payload");

    await expect(bridge.callTool("browser", {
      action: "act",
      target: "node",
      node: "node-a",
      targetId: "remote-page",
      request: { kind: "click", query: { role: "button" } }
    })).rejects.toThrow(/semantic-query/u);
    await expect(bridge.callTool("browser", {
      action: "act",
      target: "node",
      node: "node-a",
      targetId: "remote-page",
      request: { kind: "evaluate", fn: "() => true" }
    })).rejects.toThrow(/act:evaluate/u);
    await expect(bridge.callTool("browser", { action: "act", target: "node", node: "node-a", targetId: "remote-page",
      request: { kind: "scroll", direction: "right" } })).rejects.toThrow(/act:scroll/u);
    await expect(bridge.callTool("browser", {
      action: "navigate",
      target: "node",
      node: "node-a",
      url: "file:///private/data"
    })).rejects.toThrow(/HTTP\(S\)|Only HTTP/u);
  });

  it("durably owns remote Browser pages and filters exact IDs across product Sessions", async () => {
    const store = browserBridgeAuthorityStore();
    const state = new OperationalBrowserState(store);
    const call = vi.fn(async (request: { action: string }) => {
      if (request.action === "open") {
        return {
          ok: true,
          data: {
            tab: {
              id: "remote-page-a",
              url: "https://remote-a.example.test/private",
              title: "Remote A",
              state: "ready"
            }
          }
        };
      }
      if (request.action === "tabs") {
        return {
          ok: true,
          data: {
            tabs: [
              { id: "remote-page-a", url: "https://remote-a.example.test/private", title: "Remote A", state: "ready" },
              { id: "remote-page-foreign", url: "https://foreign.example.test/private", title: "Foreign", state: "ready" }
            ]
          }
        };
      }
      return { ok: true, data: { accepted: true } };
    });
    const route = {
      id: "node-owned",
      generation: 3,
      available: true,
      capabilities: new Set(["action:open", "action:tabs", "action:navigate", "action:stop"] as const),
      call
    };
    const remoteNodes = {
      resolve: (id: string) => id === route.id ? route : undefined,
      list: () => [route]
    } as unknown as BrowserRemoteNodeRouter;
    const { bridge } = fixture(remoteNodes, undefined, { state });
    const openContext = browserBridgeContext("1", "session-a", "target-a", 1, 6);

    const [opened, replayed] = await Promise.all([
      bridge.callTool("browser", {
        action: "open",
        target: "node",
        node: "node-owned",
        url: "https://remote-a.example.test/private"
      }, undefined, openContext),
      bridge.callTool("browser", {
        action: "open",
        target: "node",
        node: "node-owned",
        url: "https://remote-a.example.test/private"
      }, undefined, openContext)
    ]);
    expect(replayed).toEqual(opened);
    expect(call).toHaveBeenCalledTimes(1);

    const listedA = await bridge.callTool("browser", {
      action: "tabs", target: "node", node: "node-owned"
    }, undefined, browserBridgeContext("2", "session-a", "target-a", 1, 6));
    expect(JSON.stringify(listedA)).toContain("remote-page-a");
    expect(JSON.stringify(listedA)).not.toContain("remote-page-foreign");
    expect(JSON.stringify(listedA)).not.toContain("foreign.example.test");

    const listedB = await bridge.callTool("browser", {
      action: "tabs", target: "node", node: "node-owned"
    }, undefined, browserBridgeContext("3", "session-b", "target-b", 1, 6));
    expect(JSON.stringify(listedB)).not.toContain("remote-page-a");
    await expect(bridge.callTool("browser", {
      action: "navigate",
      target: "node",
      node: "node-owned",
      targetId: "remote-page-a",
      url: "https://remote-a.example.test/changed"
    }, undefined, browserBridgeContext("4", "session-b", "target-b", 1, 6))).rejects.toThrow(/authority/u);
    await expect(bridge.callTool("browser", {
      action: "stop", target: "node", node: "node-owned"
    }, undefined, browserBridgeContext("5", "session-a", "target-a", 1, 6))).rejects.toThrow(/cannot stop/u);
    expect(call).toHaveBeenCalledTimes(3);
    store.close();
  });

  it("exposes page state and a bounded accessibility/image snapshot through the fenced bridge", async () => {
    const { bridge, acquireAgentLease, releaseAgentLease } = fixture();
    expect(bridge.available).toBe(true);
    expect(bridge.generation).toBe(6);
    expect(bridge.tools.map((tool) => tool.name)).toEqual(["list_tools", "call_tool"]);

    const pages = await bridge.callTool("list_pages", {});
    expect(JSON.stringify(pages.content)).toContain("page-1");
    const snapshot = await bridge.callTool("snapshot", { page_id: "page-1" });
    expect(snapshot.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "image", data: smallPng.toString("base64"), mimeType: "image/png" })
    ]));
    expect(JSON.stringify(snapshot.content)).toContain("Continue");
    expect(acquireAgentLease).toHaveBeenCalledTimes(2);
    expect(releaseAgentLease).toHaveBeenCalledTimes(2);
  });

  it("executes browser actions and artifact uploads without returning service-local paths", async () => {
    const { bridge, actions, get, upload } = fixture();
    const clicked = await bridge.callTool("click", { page_id: "page-1", selector: "role=button[name=Continue]" });
    expect(clicked.isError).toBe(false);
    expect(actions).toEqual([{ type: "click", selector: "role=button[name=Continue]" }]);

    const uploaded = await bridge.callTool("upload_artifact", {
      page_id: "page-1",
      selector: "input[type=file]",
      artifact_id: "artifact-1"
    });
    expect(get).toHaveBeenCalledWith("artifact-1");
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({ id: "artifact-1" }), "page-1", "input[type=file]", {
      id: "pi-browser:6", documentId: "original-browser-document", assertCurrent: expect.any(Function)
    });
    expect(JSON.stringify(uploaded)).not.toContain("D:\\private");
    expect(JSON.stringify(uploaded)).toContain("transfer-1");
  });

  it("dispatches the extended interaction catalog to the provider without weakening its fence", async () => {
    const { bridge, actions, acquireAgentLease, releaseAgentLease } = fixture();

    await bridge.callTool("double_click", { page_id: "page-1", selector: "#double" });
    await bridge.callTool("right_click", { page_id: "page-1", selector: "#context" });
    await bridge.callTool("hover", { page_id: "page-1", selector: "#hover" });
    await bridge.callTool("drag", {
      page_id: "page-1",
      source_selector: "#source",
      target_selector: "#target"
    });
    await bridge.callTool("fill", { page_id: "page-1", selector: "#query", text: "safe text" });
    await bridge.callTool("press", { page_id: "page-1", key: "Enter" });
    await bridge.callTool("hotkey", {
      page_id: "page-1",
      key: "A",
      modifiers: ["Control", "Shift"]
    });
    await bridge.callTool("scroll", { page_id: "page-1", delta_x: -120.5, delta_y: 240 });
    await bridge.callTool("resize", { page_id: "page-1", width: 1_280, height: 720 });
    await bridge.callTool("wait", { page_id: "page-1", milliseconds: 250 });

    expect(actions).toEqual([
      { type: "doubleClick", selector: "#double" },
      { type: "rightClick", selector: "#context" },
      { type: "hover", selector: "#hover" },
      { type: "drag", sourceSelector: "#source", targetSelector: "#target" },
      { type: "fill", selector: "#query", text: "safe text" },
      { type: "press", key: "Enter" },
      { type: "hotkey", key: "A", modifiers: ["Control", "Shift"] },
      { type: "scroll", deltaX: -120.5, deltaY: 240 },
      { type: "resize", width: 1_280, height: 720 },
      { type: "wait", milliseconds: 250 }
    ]);
    expect(acquireAgentLease).toHaveBeenCalledTimes(10);
    expect(releaseAgentLease).toHaveBeenCalledTimes(10);
  });

  it("returns bounded in-memory captures and defensively redacted diagnostics", async () => {
    const {
      bridge,
      captureScreenshot,
      capturePdf,
      readConsoleMessages,
      readHttpRequestSummaries
    } = fixture();

    const screenshot = await bridge.callTool("screenshot", { page_id: "page-1", full_page: true });
    expect(captureScreenshot).toHaveBeenCalledWith("page-1", expect.objectContaining({ id: "lease-1" }), {
      fullPage: true
    });
    expect(screenshot.content).toContainEqual({
      type: "image",
      data: smallPng.toString("base64"),
      mimeType: "image/png"
    });

    const pdf = await bridge.callTool("pdf", { page_id: "page-1" });
    expect(capturePdf).toHaveBeenCalledWith("page-1", expect.objectContaining({ id: "lease-1" }));
    expect(JSON.stringify(pdf.content)).toContain(Buffer.from("pdf-bytes").toString("base64"));
    expect(JSON.stringify(pdf.content)).toContain("application/pdf");

    const consoleMessages = await bridge.callTool("console_messages", { page_id: "page-1", limit: 20 });
    const requests = await bridge.callTool("http_requests", { page_id: "page-1", limit: 30 });
    expect(readConsoleMessages).toHaveBeenCalledWith("page-1", expect.objectContaining({ id: "lease-1" }), {
      limit: 20
    });
    expect(readHttpRequestSummaries).toHaveBeenCalledWith("page-1", expect.objectContaining({ id: "lease-1" }), {
      limit: 30
    });
    expect(JSON.stringify(consoleMessages)).not.toContain("super-secret-browser-token");
    expect(JSON.stringify(consoleMessages)).toContain("redacted");
    expect(JSON.stringify(requests)).not.toContain("super-secret-browser-token");
    expect(JSON.stringify(requests)).not.toContain("authorization");
    expect(JSON.stringify(requests)).toContain("%5Bredacted%5D");
  });

  it("rejects malformed and unknown calls before reaching Playwright", async () => {
    const { bridge, actions } = fixture();
    await expect(bridge.callTool("navigate", { page_id: "", url: "https://example.test" })).rejects.toThrow(/page_id/u);
    await expect(bridge.callTool("navigate", {
      page_id: "page-1",
      url: "https://example.test/callback?access_token=secret"
    })).rejects.toThrow(/human takeover/u);
    await expect(bridge.callTool("type_text", {
      page_id: "page-1",
      selector: "input[type=password]",
      text: "do-not-persist"
    })).rejects.toThrow(/Credential fields/u);
    await expect(bridge.callTool("missing", {})).rejects.toThrow(/not available/u);
    expect(actions).toEqual([]);
  });

  it("rejects credential fields and values outside every extended action/read boundary", async () => {
    const { bridge, actions, captureScreenshot, capturePdf, readConsoleMessages } = fixture();

    await expect(bridge.callTool("fill", {
      page_id: "page-1",
      selector: "input[name=api_key]",
      text: "must-not-be-filled"
    })).rejects.toThrow(/Credential fields/u);
    await expect(bridge.callTool("press", { page_id: "page-1", key: "Control+A" })).rejects.toThrow(/separately/u);
    await expect(bridge.callTool("hotkey", {
      page_id: "page-1",
      key: "A",
      modifiers: ["Control", "Control"]
    })).rejects.toThrow(/modifiers/u);
    await expect(bridge.callTool("scroll", {
      page_id: "page-1",
      delta_x: 100_001,
      delta_y: 0
    })).rejects.toThrow(/delta_x/u);
    await expect(bridge.callTool("resize", {
      page_id: "page-1",
      width: 8_193,
      height: 720
    })).rejects.toThrow(/width/u);
    await expect(bridge.callTool("wait", {
      page_id: "page-1",
      milliseconds: 30_001
    })).rejects.toThrow(/milliseconds/u);
    await expect(bridge.callTool("screenshot", {
      page_id: "page-1",
      full_page: "yes"
    })).rejects.toThrow(/full_page/u);
    await expect(bridge.callTool("console_messages", {
      page_id: "page-1",
      limit: 101
    })).rejects.toThrow(/limit/u);
    await expect(bridge.callTool("hover", {
      page_id: "page-1",
      selector: "#safe",
      unexpected: true
    })).rejects.toThrow(/not allowed/u);

    captureScreenshot.mockResolvedValueOnce(new Uint8Array(10 * 1024 * 1024 + 1));
    await expect(bridge.callTool("screenshot", { page_id: "page-1" })).rejects.toThrow(/inline result limit/u);
    capturePdf.mockResolvedValueOnce(new Uint8Array(10 * 1024 * 1024 + 1));
    await expect(bridge.callTool("pdf", { page_id: "page-1" })).rejects.toThrow(/inline result limit/u);
    expect(actions).toEqual([]);
    expect(readConsoleMessages).not.toHaveBeenCalled();
  });
});

function exampleReadRecipe() {
  return {
    id: "example-read", match: ["example.test"], access: "read", steps: [{
      action: "extract", guard: { url: "https://example.test/" }, extract: { fields: { title: "h1" } },
      expect: { requiredFields: ["title"] }, as: "rows"
    }], output: "{{rows}}"
  };
}

function browserBridgeAuthorityStore(adapterKind = "fixture"): OperationalStore {
  const store = new OperationalStore(":memory:");
  store.upsertBackend({
    id: "pi",
    displayName: "Pi",
    version: "test",
    health: "healthy",
    adapterKind,
    instanceGeneration: 0,
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  for (const suffix of ["a", "b"] as const) {
    store.upsertTarget({
      id: `target-${suffix}`,
      backendId: "pi",
      displayName: `Workspace ${suffix}`,
      workspaceRoot: `D:/workspace-${suffix}`,
      managed: false,
      trusted: true
    });
    store.createSession({
      id: `session-${suffix}`,
      backendId: "pi",
      targetId: `target-${suffix}`,
      title: `Session ${suffix}`,
      binding: { opaqueRef: `session-${suffix}.jsonl`, generation: 1 },
      pinned: false,
      archived: false,
      permissionMode: "ask",
      planMode: false,
      fastMode: false,
      createdAt: 1,
      updatedAt: 1
    });
  }
  return store;
}

function browserBridgeContext(
  requestSeed: string,
  sessionId: string,
  targetId: string,
  generation: number,
  providerGeneration: number,
  bodySeed = requestSeed
) {
  return {
    sessionId,
    targetId,
    generation,
    providerGeneration,
    requestIdentity: requestSeed.repeat(64),
    effectIdentity: bodySeed.repeat(64),
    requestBodyHash: `sha256:${bodySeed.repeat(64)}`
  };
}

describe("BrowserToolBridgeProvider batch, cdp, read, and afterSnapshot", () => {
  it.each(["complete", "later failure", "retired document", "no queue"] as const)(
    "delivers bounded sidebar downloads only to their original batch (%s)", async mode => {
      const store = browserBridgeAuthorityStore("pi");
      knowledgeStores.add(store);
      const state = new OperationalBrowserState(store);
      state.recordHumanPage({ browserProviderId: "browser", pageId: "page-1", generation: 6, sessionId: "session-a",
        targetId: "target-a", bindingGeneration: 1, url: "https://example.test/", title: "Test", updatedAt: 1 }, { active: true });
      const { bridge, browser, transfers } = fixture(undefined, undefined, { state });
      Object.assign(browser, { targetMode: "sidebar" });
      let current = true;
      const assertCurrent = () => { if (!current) throw new Error("Document retired."); };
      let count = 0;
      const inputQueueItem = { id: "input", runId: "run", attemptId: "attempt" };
      Object.assign(transfers, {
        onDownload: (async (source, remember) => {
          source.assertCurrent();
          remember?.(create(BrowserTransferSchema, {
            browserTransferId: "transfer-" + ++count, browserProviderId: "browser", pageId: "page-1",
            state: BrowserTransferState.COMPLETED, blob: { fileName: source.fileName, byteSize: 3n }
          }));
          return "completed";
        }) satisfies BrowserTransferCoordinator["onDownload"]
      });
      const attach = vi.spyOn(state, "attachActionDownloads").mockImplementation((authority, input, ids, assertActive) => {
        assertActive();
        expect(authority).toMatchObject({ pageId: "page-1", browserGeneration: 6, sessionId: "session-a", bindingGeneration: 1 });
        expect(input).toBe(inputQueueItem);
        return ids.map(transferId => ({ transferId, blob: {
          id: transferId, fileName: transferId + ".csv", mimeType: "text/csv", sha256: "a".repeat(64), byteLength: 3
        } }));
      });
      vi.mocked(browser.evaluatePage).mockImplementation(async (pageId, lease, _source, _timeout, observer) => {
        if (observer) {
          await observer.handler({ pageId, generation: lease.generation, fileName: "report.csv", assertCurrent,
            stage: async () => "unused", cancel: async () => {} });
          if (mode === "retired document") current = false;
        }
        return "bounded report";
      });
      if (mode === "later failure") vi.mocked(browser.act).mockRejectedValueOnce(new Error("Page closed"));
      const read = { action: "act", request: { kind: "evaluate", fn: "() => document.title" } };
      const result = await bridge.callTool("browser", { action: "batch", targetId: "page-1",
        steps: [read, mode === "later failure" ? { action: "act", request: { kind: "press", key: "Enter" } } : read] },
      undefined, { ...browserBridgeContext("a", "session-a", "target-a", 1, 6), localProductScope: true,
        assertCurrent: () => {}, ...(mode === "no queue" ? {} : { inputQueueItem }) });
      const ids = mode === "complete" ? ["transfer-1", "transfer-2"] : mode === "later failure" ? ["transfer-1"] : [];
      expect(result.hostArtifacts?.map(item => item.blob.id) ?? []).toEqual(ids);
      expect(attach).toHaveBeenCalledTimes(ids.length);
      expect(result.isError).toBe(mode === "later failure" || mode === "retired document");
    }
  );

  it("runs whitelisted cdp commands with afterSnapshot and rejects disallowed CDP domains", async () => {
    const { bridge, browser } = fixture();
    await expect(bridge.callTool("browser", {
      action: "cdp",
      targetId: "page-1",
      commands: [{ method: "Network.getCookies" }]
    })).rejects.toThrow(/Network\.getCookies/u);

    const res = await bridge.callTool("browser", {
      action: "cdp",
      targetId: "page-1",
      commands: [{ method: "nodes", params: { filter: "Submit" } }],
      afterSnapshot: { maxChars: 2000 }
    });
    expect(res.structuredContent).toMatchObject({
      ok: true,
      action: "cdp",
      data: {
        targetId: "page-1",
        results: [{ method: "nodes", ok: true }],
        afterSnapshot: { ok: true, snapshot: '- button "Continue"' }
      }
    });
    expect(browser.runCdpCommands).toHaveBeenCalledOnce();
    expect(browser.snapshot).toHaveBeenCalledOnce();
  });

  it("reads single tabs with selector fallback and reads multiple pages concurrently while auto-closing unless keep=true", async () => {
    const { bridge, browser } = fixture();
    let seq = 10;
    (browser.createPage as ReturnType<typeof vi.fn>).mockImplementation(async (_lease: unknown, url?: string) => ({
      id: `page-${++seq}`,
      url: url ?? "https://open.test/",
      title: "Opened",
      state: "ready" as const
    }));

    const fallback = await bridge.callTool("browser", {
      action: "read",
      targetId: "page-1",
      selector: "#missing"
    });
    expect(fallback.structuredContent).toMatchObject({
      ok: true,
      action: "read",
      data: {
        pages: [expect.objectContaining({ ok: true, text: "Text page-1", hint: expect.stringContaining('Selector "#missing"') })]
      }
    });

    const multi = await bridge.callTool("browser", {
      action: "read",
      pages: ["https://one.example.test/", "https://two.example.test/"]
    });
    expect(multi.structuredContent).toMatchObject({
      ok: true,
      action: "read",
      data: {
        pages: [
          expect.objectContaining({ ok: true, requested: "https://one.example.test/", text: "Text page-11" }),
          expect.objectContaining({ ok: true, requested: "https://two.example.test/", text: "Text page-12" })
        ]
      }
    });
    expect(browser.closePage).toHaveBeenCalledTimes(2);

    const kept = await bridge.callTool("browser", {
      action: "read",
      url: "https://keep.example.test/",
      keep: true,
      label: "docs"
    });
    expect(kept.structuredContent).toMatchObject({
      ok: true,
      action: "read",
      data: {
        pages: [expect.objectContaining({ ok: true, targetId: "page-13", label: "docs" })]
      }
    });
    expect(browser.closePage).toHaveBeenCalledTimes(2);
  });

  it("scrolls an owned region once and preflights every scroll in a batch before the first effect", async () => {
    const { bridge, browser } = fixture();
    const request = { kind: "scroll", ref: "r1", deltaX: -16, deltaY: 3, timeoutMs: 1200 };
    const result = await bridge.callTool("browser", { action: "act", targetId: "page-1", request, afterSnapshot: { compact: true } });
    expect(result.structuredContent).toMatchObject({ ok: true, data: { targetId: "page-1", target: "element",
      kind: "scroll", scrolled: true, scroll: { movedX: -16, movedY: 3 }, afterSnapshot: { ok: true } } });
    expect(browser.scrollPage).toHaveBeenCalledWith("page-1", expect.anything(), request, 1200);
    for (const invalid of [{ deltaX: 0.1 }, { pixels: 20001 }, { pixels: 0 }, { direction: "up", deltaX: 10 },
      { ref: "r1", selector: "#search" }, { query: { role: "list" } }, { deltaY: -20001 }]) {
      await expect(bridge.callTool("browser", { action: "batch", steps: [
        { action: "act", targetId: "page-1", request }, { action: "act", request: { kind: "scroll", ...invalid } }
      ] })).rejects.toThrow(/scroll/i);
    }
    await expect(bridge.callTool("browser", { action: "act", frame: "iframe", request })).rejects.toThrow(/frame/i);
    expect(browser.scrollPage).toHaveBeenCalledOnce();
    expect(browser.evaluatePage).not.toHaveBeenCalled();
    expect(browser.inspectLoginFields).toHaveBeenCalledOnce();
  });

  it("attaches outer batch afterSnapshot only to the last action on its resulting tab", async () => {
    const { bridge, browser } = fixture();
    const steps = [
      { action: "open", url: "https://open.test/" },
      { action: "act", request: { kind: "click", selector: "#go" } }
    ];
    const result = await bridge.callTool("browser", {
      action: "batch", steps, afterSnapshot: { selector: "#content", maxChars: 500 }
    });
    expect(result.structuredContent).toMatchObject({
      ok: true, data: { completed: 2, steps: [
        { ok: true, action: "open" },
        { ok: true, action: "act", data: { afterSnapshot: { ok: true, snapshot: '- button "Continue"' } } }
      ] }
    });
    expect(browser.snapshot).toHaveBeenCalledExactlyOnceWith("page-1", expect.anything(),
      expect.objectContaining({ selector: "#content", maxChars: 500 }));
    expect(steps[1]).not.toHaveProperty("afterSnapshot");
  });

  it("rejects conflicting or ineligible outer batch afterSnapshot before any action runs", async () => {
    const { bridge, browser } = fixture();
    const click = { action: "act", request: { kind: "click", selector: "#go" } };
    for (const last of [{ action: "tabs" }, { action: "act", request: { kind: "close" } }, { ...click, afterSnapshot: {} }]) {
      await expect(bridge.callTool("browser", {
        action: "batch", targetId: "page-1", steps: [click, last], afterSnapshot: {}
      })).rejects.toThrow(/afterSnapshot.*last step/u);
    }
    expect(browser.act).not.toHaveBeenCalled();
    expect(browser.snapshot).not.toHaveBeenCalled();
  });

  it("keeps batch actions and afterSnapshot on the selected extension profile and resulting tab", async () => {
    const call = vi.fn(async (req: Record<string, unknown>) => {
      const action = String(req["action"]);
      if (req["profile"] !== "work") return { ok: false, action, message: "Choose a profile." };
      if (action === "open") return { ok: true, action, data: { targetId: "ext-a" } };
      if (action === "snapshot") return { ok: true, action, data: {
        targetId: "ext-b", backend: "user-browser", snapshot: "signed out\n" + "page text ".repeat(90),
        url: "https://example.test/", untrusted_content: true
      } };
      if (req["loginProbe"]) return { ok: true, action, data: { result: { code: true } } };
      return { ok: true, action, data: { targetId: "ext-b" } };
    });
    const { bridge, browser, acquireAgentLease } = fixture(undefined, undefined, {
      activeMode: () => "user-browser", userBrowser: { call }
    });
    const result = await bridge.callTool("browser", {
      action: "batch", profile: "work", afterSnapshot: { selector: "form", maxChars: 500 },
      steps: [{ action: "open", url: "https://example.test/" }, { action: "act", request: { kind: "click", selector: "#next" } }]
    });
    expect(result.structuredContent).toMatchObject({ ok: true, data: { completed: 2, steps: [
      { ok: true, action: "open" },
      { ok: true, action: "act", data: { targetId: "ext-b", afterSnapshot: {
        ok: true, targetId: "ext-b", backend: "user-browser", snapshot: "signed out", truncated: true,
        untrusted_content: true, loginWall: { fields: ["one-time-code"] }
      } } }
    ] } });
    expect(call.mock.calls.map(([req]) => req)).toMatchObject([
      { action: "open", profile: "work" },
      { action: "act", profile: "work", targetId: "ext-a" },
      { action: "snapshot", profile: "work", targetId: "ext-b", selector: "form", maxChars: 500 },
      { loginProbe: true, profile: "work", targetId: "ext-b" }
    ]);
    expect(browser.snapshot).not.toHaveBeenCalled();
    expect(acquireAgentLease).not.toHaveBeenCalled();
  });

  it.each(["failed", "switched"])("preserves the successful extension action when afterSnapshot is %s", async reason => {
    let mode: "external" | "user-browser" = "user-browser";
    const call = vi.fn(async (req: Record<string, unknown>) => {
      const action = String(req["action"]);
      if (action === "snapshot") {
        if (reason === "switched") {
          mode = "external";
          return { ok: true, action, data: { targetId: "ext-a", snapshot: "retired content" } };
        }
        return { ok: false, action, errorCode: "TAB_CLOSED", message: "The tab closed." };
      }
      return { ok: true, action, data: { targetId: "ext-a", clicked: true } };
    });
    const { bridge, browser, acquireAgentLease } = fixture(undefined, undefined, { activeMode: () => mode, userBrowser: { call } });
    const result = await bridge.callTool("browser", {
      action: "act", profile: "work", targetId: "ext-a", request: { kind: "click", selector: "#send" }, afterSnapshot: {}
    });
    expect(result.structuredContent).toMatchObject({ ok: true, data: { clicked: true, afterSnapshot: {
      ok: false, errorCode: reason === "failed" ? "TAB_CLOSED" : "BROWSER_RUNTIME_ACTION_FAILED"
    } } });
    expect(JSON.stringify(result)).not.toContain("retired content");
    expect(call.mock.calls.map(([req]) => req)).toMatchObject([
      { action: "act", profile: "work" }, { action: "snapshot", profile: "work", targetId: "ext-a", maxChars: 4000 }
    ]);
    expect(browser.snapshot).not.toHaveBeenCalled();
    expect(acquireAgentLease).not.toHaveBeenCalled();
  });

  it("preflights nested values, action options and document reads before a batch can click", async () => {
    const { bridge, browser } = fixture();
    const click = { action: "act", request: { kind: "click", selector: "#send" } };
    for (const last of [
      { ...click, afterSnapshot: { maxChars: 50 } },
      { ...click, afterSnapshot: { compact: "yes" } },
      { action: "act", request: { kind: "click", doubleClick: "yes" } },
      { action: "act" },
      { action: "read", frame: "#nested" },
      { action: "read", label: "two", pages: ["https://a.test/", "https://b.test/"] },
      { action: "read", keep: true },
      { action: "extract", fields: { url: "a@href" } },
      { action: "tabs", proxyServer: "https://proxy.test/" },
      { action: "snapshot", pages: ["https://example.test/"] },
      { action: "snapshot", commands: [{ method: "DOM.getDocument" }] }
    ]) {
      await expect(bridge.callTool("browser", {
        action: "batch", targetId: "page-1", steps: [click, last]
      })).rejects.toThrow(/batch step 1/i);
    }
    await expect(bridge.callTool("browser", {
      action: "batch", targetId: "page-1", steps: [click], afterSnapshot: { timeoutMs: 0 }
    })).rejects.toThrow(/afterSnapshot/u);
    await expect(bridge.callTool("browser", {
      ...click, targetId: "page-1", afterSnapshot: { maxChars: 50 }
    })).rejects.toThrow(/afterSnapshot/u);
    expect(browser.act).not.toHaveBeenCalled();
    expect(browser.snapshot).not.toHaveBeenCalled();
  });

  it("counts returned images separately from text-only extension snapshots in a batch", async () => {
    const call = vi.fn(async (req: Record<string, unknown>) => ({
      action: String(req["action"]), ok: true, data: { targetId: "ext-a", snapshot: "Text" }
    }));
    const { bridge } = fixture(undefined, undefined, { activeMode: () => "user-browser", userBrowser: { call } });
    const run = (action: string) => bridge.callTool("browser", {
      action: "batch", targetId: "ext-a", steps: Array.from({ length: 4 }, () => ({ action }))
    });
    await expect(run("screenshot")).rejects.toThrow(/at most 3/u);
    expect(call).not.toHaveBeenCalled();
    expect((await run("snapshot")).structuredContent).toMatchObject({ ok: true, data: { completed: 4 } });
    const snapshots = call.mock.calls.filter(([req]) => req["action"] === "snapshot");
    expect(snapshots).toHaveLength(4);
    for (const [req] of snapshots) expect(req).toMatchObject({ targetId: "ext-a", maxChars: 6000 });
  });

  it.each([false, true])("reports the original batch failure in both receipts after a completed step (large=%s)", async large => {
    const call = vi.fn(async (req: Record<string, unknown>) => {
      const action = String(req["action"]);
      if (action === "tabs") return { ok: true, action, data: { tabs: [{ title: "选项 ".repeat(large ? 42_000 : 1) }] } };
      return { ok: false, action, errorCode: "BROWSER_RUNTIME_INVALID_REQUEST",
        message: "The original tab closed.", data: { error: "TAB_CLOSED" } };
    });
    const { bridge } = fixture(undefined, undefined, { activeMode: () => "user-browser", userBrowser: { call } });
    const result = await bridge.callTool("browser", { action: "batch", targetId: "ext-a", steps: [
      { action: "tabs" }, { action: "act", request: { kind: "click", selector: "#next" } }, { action: "tabs" }
    ] });
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(200_000);
    expect(JSON.parse(text)).toEqual(result.structuredContent);
    expect(result.structuredContent).toMatchObject({
      ok: false, action: "batch", errorCode: "BROWSER_RUNTIME_INVALID_REQUEST",
      total: 3, completed: 1, failedStep: 1,
      steps: [{ ok: true, action: "tabs" },
        { ok: false, action: "act", error: "TAB_CLOSED", message: "The original tab closed." }],
      ...(large ? { truncated: true } : {})
    });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("executes batch steps with targetId propagation, fail-fast stopping, and rejects invalid batch shapes", async () => {
    const { bridge, browser } = fixture();
    await expect(bridge.callTool("browser", {
      action: "batch",
      steps: [{ action: "batch", steps: [{ action: "tabs" }] }]
    })).rejects.toThrow(/Nested batch/u);
    await expect(bridge.callTool("browser", {
      action: "batch",
      steps: [
        { action: "screenshot", targetId: "page-1" },
        { action: "screenshot", targetId: "page-1" },
        { action: "screenshot", targetId: "page-1" },
        { action: "screenshot", targetId: "page-1" }
      ]
    })).rejects.toThrow(/at most 3/u);
    await expect(bridge.callTool("browser", {
      action: "act",
      targetId: "page-1",
      request: { kind: "close" },
      afterSnapshot: {}
    })).rejects.toThrow(/afterSnapshot/u);

    const ran = await bridge.callTool("browser", {
      action: "batch",
      steps: [
        { action: "open", url: "https://open.test/" },
        { action: "act", request: { kind: "click", selector: "#go" }, afterSnapshot: { compact: true } },
        { action: "read" }
      ]
    });
    expect(ran.structuredContent).toMatchObject({
      ok: true,
      action: "batch",
      data: {
        completed: 3,
        total: 3,
        steps: [
          expect.objectContaining({ ok: true, action: "open" }),
          expect.objectContaining({ ok: true, action: "act", data: expect.objectContaining({ afterSnapshot: expect.objectContaining({ ok: true }) }) }),
          expect.objectContaining({ ok: true, action: "read" })
        ]
      }
    });
    // Step 2 (click) inherited page-2 opened by Step 1.
    expect((browser.act as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe("page-2");
    // Step 3 (read) inherited page-1 returned by browser.act mock.
    expect((browser.readPageText as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBe("page-1");

    // Fail-fast stops remaining steps when one fails.
    (browser.act as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("Element missing, token=hidden-batch-value"));
    const failed = await bridge.callTool("browser", {
      action: "batch",
      targetId: "page-1",
      steps: [
        { action: "act", request: { kind: "click", selector: "#missing" } },
        { action: "read" }
      ]
    });
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent).toMatchObject({
      ok: false,
      action: "batch",
      errorCode: "BROWSER_RUNTIME_ACTION_FAILED",
      completed: 0,
      total: 2,
      failedStep: 0
    });
    expect(JSON.stringify(failed)).not.toContain("hidden-batch-value");
    expect((browser.readPageText as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });

  it.each(["cancel", "switch"])("invalidates the original extension startup during a deferred probe (%s)", async reason => {
    const controller = new AbortController();
    let mode: "external" | "user-browser" = "user-browser";
    const launch = vi.fn();
    const { bridge } = fixture(undefined, undefined, {
      activeMode: () => mode,
      userBrowser: {
        call: async (_request, assertCurrent) => {
          if (reason === "switch") mode = "external";
          else controller.abort();
          assertCurrent?.();
          launch();
          return { ok: true, action: "start" };
        }
      }
    });
    await expect(bridge.callTool("browser", { action: "start" }, controller.signal)).rejects.toThrow();
    expect(launch).not.toHaveBeenCalled();
  });

  it("supports switching to user-browser via set_backend and delegating browser actions to UserBrowserBackend", async () => {
    let mode: "external" | "sidebar" | "user-browser" = "external";
    const userCall = vi.fn(async (req: Record<string, unknown>) => ({
      ok: true,
      action: String(req.action),
      data: { backend: "user-browser", echoedUrl: req.url }
    }));
    const { bridge, start } = fixture(undefined, undefined, {
      running: false,
      activeMode: () => mode,
      setBackend: async (next) => { mode = next; return mode; },
      userBrowser: { call: userCall }
    });

    const switched = await bridge.callTool("browser", { action: "setBackend", backend: "user-browser" });
    expect(switched.isError).toBe(false);
    expect(switched.structuredContent).toMatchObject({ ok: true, action: "setBackend", data: { backend: "user-browser" } });
    expect(mode).toBe("user-browser");

    const opened = await bridge.callTool("browser", { action: "open", url: "https://example.com/live" });
    expect(opened.isError).toBe(false);
    expect(opened.structuredContent).toMatchObject({
      ok: true,
      action: "open",
      data: { backend: "user-browser", echoedUrl: "https://example.com/live" }
    });
    expect(userCall).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
  });
});
