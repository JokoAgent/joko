import { mkdir, mkdtemp, readdir, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { BrowserProvider, browserReadFunction } from "@joko/tool-browser";
import { BrowserTransferState, TransferDirection } from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { expect, it } from "vitest";
import { UserBrowserBackend } from "./browser-extension/user-browser-backend.js";
import { BrowserToolBridgeProvider } from "./browser-tool-bridge.js";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { BrowserTransferCoordinator } from "./browser-transfers.js";
import { OperationalBrowserState } from "./operational-browser-state.js";

it.skipIf(!process.env.JOKO_BROWSER_EXECUTABLE)("checks only the presence of login fields in the current document and readable frames", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-browser-login-fields-"));
  const native = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
  const context = await native.newContext();
  const url = "https://login.example.test/start";
  await context.route("https://login.example.test/**", route => route.fulfill({ contentType: "text/html",
    body: '<input type="password" value="hidden-sample"><iframe srcdoc=\'<input autocomplete="one-time-code" value="frame-sample">\'></iframe>' +
      '<iframe src="https://other.example.test/"></iframe>' }));
  await context.route("https://other.example.test/**", route => route.fulfill({ contentType: "text/html",
    body: '<input type="password"><input autocomplete="one-time-code">' }));
  const provider = new BrowserProvider({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!,
    profileDirectories: { sidebar: join(root, "sidebar"), external: join(root, "external") }, targetMode: "sidebar",
    downloadDirectory: join(root, "downloads"), uploadRoots: [root], launchPersistentContext: async () => context });
  try {
    await provider.start();
    const lease = provider.acquireAgentLease("verify-login-fields");
    const page = await provider.createPage(lease, url);
    const original = context.pages().find(candidate => candidate.url() === url)!;
    await original.waitForLoadState("load");
    expect(await provider.inspectLoginFields(page.id, lease)).toEqual({ password: true, code: true });
    await original.locator("input, iframe[srcdoc]").evaluateAll(elements => elements.forEach(element => element.remove()));
    expect(await provider.inspectLoginFields(page.id, lease)).toEqual({ password: false, code: false });
    await provider.releaseAgentLease(lease);
    await expect(provider.inspectLoginFields(page.id, lease)).rejects.toThrow();
  } finally {
    await provider.stop();
    await native.close();
    await rm(root, { force: true, recursive: true });
  }
});

it.skipIf(!process.env.JOKO_BROWSER_EXECUTABLE)("preflights a batch and observes one real click in its original tab without replay on failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-browser-batch-"));
  const native = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
  const context = await native.newContext();
  const url = "https://batch.example.test/start";
  await context.route(url, route => route.fulfill({ contentType: "text/html",
    body: `<button id="submit">Submit</button><section id="receipt"><h1>Pending</h1></section>
      <p>Outside the receipt</p><script>
        let count = 0;
        document.querySelector("button").onclick = () => document.querySelector("h1").textContent = "Accepted " + ++count;
      </script>` }));
  const provider = new BrowserProvider({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!,
    profileDirectories: { sidebar: join(root, "sidebar"), external: join(root, "external") }, targetMode: "sidebar",
    downloadDirectory: join(root, "downloads"), uploadRoots: [root], launchPersistentContext: async () => context });
  const bridge = new BrowserToolBridgeProvider({ browser: provider, transfers: {} as BrowserTransferCoordinator, artifacts: {} as ArtifactStore });
  try {
    await provider.start();
    const lease = provider.acquireAgentLease("verify-batch");
    const page = await provider.createPage(lease, url);
    await provider.releaseAgentLease(lease);
    const original = context.pages().find(candidate => candidate.url() === url)!;
    const click = { action: "act", request: { kind: "click", selector: "#submit" } };
    const batch = { action: "batch", targetId: page.id };
    await expect(bridge.callTool("browser", { ...batch, steps: [click, { action: "read", keep: true }] }))
      .rejects.toThrow(/batch step 1.*keep/u);
    expect(await original.locator("h1").innerText()).toBe("Pending");
    const result = await bridge.callTool("browser", {
      ...batch, steps: [{ action: "focus" }, click], afterSnapshot: { selector: "#receipt", maxChars: 500 }
    });
    expect(result.structuredContent).toMatchObject({ ok: true, data: { completed: 2, steps: [
      { ok: true, action: "focus" },
      { ok: true, action: "act", data: { afterSnapshot: {
        ok: true, page: { id: page.id }, snapshot: expect.stringContaining("Accepted 1")
      } } }
    ] } });
    expect(JSON.stringify(result)).not.toContain("Outside the receipt");
    const failure = await bridge.callTool("browser", {
      ...batch, steps: [click, { action: "act", request: { kind: "wait", text: "Never ready", timeoutMs: 250 } }, click]
    });
    expect(failure.structuredContent).toMatchObject({
      ok: false, errorCode: "BROWSER_RUNTIME_ACTION_FAILED", completed: 1, total: 3, failedStep: 1
    });
    expect(await original.locator("h1").innerText()).toBe("Accepted 2");
  } finally {
    await provider.stop();
    await native.close();
    await rm(root, { force: true, recursive: true });
  }
}, 25_000);

it.skipIf(!process.env.JOKO_BROWSER_EXECUTABLE)("requires visible text and the original read predicate in the same tab", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-browser-wait-"));
  const native = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
  const context = await native.newContext();
  const url = "https://wait.example.test/start";
  await context.route(url, route => route.fulfill({ contentType: "text/html",
    body: '<title>Ready</title><p class="step">Step one</p><p class="step">Step two</p>' }));
  const provider = new BrowserProvider({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!,
    profileDirectories: { sidebar: join(root, "sidebar"), external: join(root, "external") }, targetMode: "sidebar",
    downloadDirectory: join(root, "downloads"), uploadRoots: [root], launchPersistentContext: async () => context });
  const bridge = new BrowserToolBridgeProvider({ browser: provider, transfers: {} as BrowserTransferCoordinator, artifacts: {} as ArtifactStore });
  try {
    await provider.start();
    const lease = provider.acquireAgentLease("verify-wait");
    const page = await provider.createPage(lease, url);
    await provider.releaseAgentLease(lease);
    const original = context.pages().find(candidate => candidate.url() === url)!;
    const fn = "() => document.title === 'Ready'";
    expect(await original.evaluate(`(${browserReadFunction(fn)})()`)).toBe(true);
    const wait = (text: string, timeoutMs: number) => bridge.callTool("browser", {
      action: "act", targetId: page.id, request: { kind: "wait", text, selector: ".step", fn, timeoutMs }
    });
    await expect(wait("Step one", 2000)).resolves.toMatchObject({ structuredContent: { data: { ready: true } } });
    await expect(wait("not visible", 200)).rejects.toThrow(/timeout/iu);
  } finally {
    await provider.stop();
    await native.close();
    await rm(root, { force: true, recursive: true });
  }
});

it.skipIf(!process.env.JOKO_BROWSER_EXECUTABLE)("runs extension recipe guards and extraction against one real document without a second read", async () => {
  const native = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
  const url = "https://recipe.example.test/inbox";
  try {
    const page = await native.newPage();
    await page.route(url, route => route.fulfill({ contentType: "text/html",
      body: '<h1>Inbox</h1><h1 hidden>Inbox</h1><button id="next">Next</button><article>Record</article>' }));
    await page.goto(url);
    const calls: string[] = [];
    const client = { id: "original-browser", version: "0.4.76", connected: true, trusted: true, boot: "initial-boot" };
    const transport = {
      connectedClients: () => [client],
      act: async (kind: string, payload: { tabId?: number; selector?: string; fn?: string }) => {
        calls.push(kind);
        if (kind === "open") return { ok: true, url, tabId: 7 };
        expect(payload.tabId).toBe(7);
        if (kind === "click") { await page.locator(payload.selector!).click(); return { ok: true, url }; }
        expect(kind).toBe("evaluate");
        return { ok: true, url, result: await page.evaluate(`(${payload.fn})()`) };
      }
    };
    const userBrowser = new UserBrowserBackend({ getPageControl: () => ({ bridge: transport as never, pluginId: "test", pluginName: "Test" }) });
    const bridge = new BrowserToolBridgeProvider({ browser: { id: "managed", generation: 1 } as BrowserProvider,
      transfers: {} as BrowserTransferCoordinator, artifacts: {} as ArtifactStore, userBrowser, activeMode: () => "user-browser" });
    const opened = await userBrowser.call({ action: "open", url });
    const targetId = opened.data!.targetId;
    const guard = { url, selector: "h1", text: "Inbox" };
    const run = (id: string, title: string) => bridge.callTool("browser", { action: "recipe", targetId,
      site: "recipe.example.test", recipeDraft: { id, steps: [
        { action: "click", selector: "#next", guard },
        { action: "extract", guard: { ...guard, text: title }, extract: { fields: { label: "article" } },
          as: "items", expect: { equals: { label: "Record" } } }
      ], output: "{{items}}" } });
    expect((await run("correct-title", "Inbox")).structuredContent).toMatchObject({
      ok: true, data: { verified: true, output: { records: [{ label: "Record" }] } }
    });
    expect(calls.splice(0)).toEqual(["open", "evaluate", "click", "evaluate"]);
    const changed = await run("changed-title", "Other");
    expect(changed.structuredContent).toMatchObject({ ok: false, failedStep: 1, failureKind: "guard" });
    expect(JSON.stringify(changed)).not.toContain("Record");
    expect(calls.splice(0)).toEqual(["evaluate", "click", "evaluate"]);
    await page.locator("h1[hidden]").evaluate(element => element.removeAttribute("hidden"));
    expect((await run("duplicate-title", "Inbox")).structuredContent).toMatchObject({ ok: false, failedStep: 0, failureKind: "guard" });
    expect(calls).toEqual(["evaluate"]);
    await userBrowser.dispose();
  } finally { await native.close(); }
});

it.skipIf(!process.env.JOKO_BROWSER_EXECUTABLE)("reads a real page's complete large extract in segments without re-extracting or dispatching an action", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-browser-results-"));
  const native = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true }), context = await native.newContext();
  const titles = Array.from({ length: 320 }, (_, index) => `Record ${index} 中文🙂 ${"descriptive text ".repeat(8)}`.trim());
  await context.route("https://results.example.test/**", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: titles.map(title => `<article><h2>${title}</h2></article>`).join("") }));
  const provider = new BrowserProvider({ providerId: "result-test", executablePath: process.env.JOKO_BROWSER_EXECUTABLE!,
    profileDirectories: { sidebar: join(root, "sidebar"), external: join(root, "external") }, targetMode: "sidebar", downloadDirectory: join(root, "downloads"), uploadRoots: [root], launchPersistentContext: async () => context });
  const bridge = new BrowserToolBridgeProvider({ browser: provider, transfers: {} as BrowserTransferCoordinator, artifacts: {} as ArtifactStore });
  try {
    await provider.start(); const lease = provider.acquireAgentLease("prepare-results", 60_000), page = await provider.createPage(lease, "https://results.example.test/"); await provider.releaseAgentLease(lease);
    const result = await bridge.callTool("browser", { action: "extract", targetId: page.id, extract: { from: "article", multiple: true, fields: { title: "h2" }, limit: 320 } });
    const full = (result.structuredContent as any).data.fullResult; expect(full.chars).toBeGreaterThan(16_384);
    let offset: number | null = 0, output = "";
    while (offset !== null) { const value = (await bridge.callTool("browser", { ...full.read, offset, maxChars: 11_111 })).structuredContent as any;
      expect(value.ok).toBe(true); output += value.data.text; offset = value.data.nextOffset; }
    expect(JSON.parse(output).data.records.map((row: { title: string }) => row.title)).toEqual(titles);
    expect(context.pages().filter(page => page.url() === "https://results.example.test/")).toHaveLength(1);
  } finally { await provider.stop().catch(() => undefined); await native.close(); await rm(root, { recursive: true, force: true }); }
}, 30_000);

it.skipIf(!process.env.JOKO_BROWSER_EXECUTABLE)("gives native Browser uploads their registered names and preserves lazy file reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-browser-upload-files-"));
  const native = await chromium.launch({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!, headless: true });
  const context = await native.newContext();
  const url = "https://upload.example.test/";
  const cache = join(root, "sidebar", "joko-upload-cache");
  await mkdir(join(cache, "selection-Orphan"), { recursive: true });
  await mkdir(join(cache, "unowned-directory"));
  await context.route(url, route => route.fulfill({ contentType: "text/html",
    body: '<input id="files" type="file" multiple><input id="single" type="file">' }));
  const provider = new BrowserProvider({ executablePath: process.env.JOKO_BROWSER_EXECUTABLE!,
    profileDirectories: { sidebar: join(root, "sidebar"), external: join(root, "external") },
    targetMode: "sidebar", downloadDirectory: join(root, "downloads"), uploadRoots: [root], launchPersistentContext: async () => context });
  const store = new OperationalStore(join(root, "orchestrator.db"));
  const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"),
    repository: new OperationalArtifactRepository(store), ingestRoots: [root] });
  const repository = new OperationalBrowserState(store);
  const transfers = new BrowserTransferCoordinator({ artifacts, provider, repository });
  const bridge = new BrowserToolBridgeProvider({ browser: provider, transfers, artifacts });
  try {
    await artifacts.initialize();
    await provider.start();
    const lease = provider.acquireAgentLease("prepare-file-inputs");
    const page = await provider.createPage(lease, url);
    await provider.releaseAgentLease(lease);
    const original = context.pages().find(candidate => candidate.url() === url)!;
    await original.locator("#files").evaluate((element: HTMLElement) => {
      element.addEventListener("change", () => {
        element.dataset.changeCount = String(Number(element.dataset.changeCount ?? "0") + 1);
      });
    });
    const first = await artifacts.ingestBytes(Buffer.from("Invoice body"), { fileName: "invoice.txt", mimeType: "text/plain" });
    const second = await artifacts.ingestBytes(Buffer.from("Second file body"), { fileName: "details.txt", mimeType: "text/plain" });
    const call = async (selector: string) => bridge.callTool("browser", {
      action: "upload", targetId: page.id, selector, paths: [first.id, second.id]
    });
    const result = await call("#files");
    expect(result.isError).toBe(false);
    const actual = await original.locator("#files").evaluate(async (input: HTMLInputElement) => ({
      changes: input.dataset.changeCount,
      contents: await Promise.all(Array.from(input.files ?? [], async file => ({ name: file.name, text: await file.text() })))
    }));
    expect(actual).toEqual({ changes: "1", contents: [
      { name: "invoice.txt", text: "Invoice body" }, { name: "details.txt", text: "Second file body" }
    ] });
    const completed = transfers.list({ pageId: page.id, direction: TransferDirection.UPLOAD, state: BrowserTransferState.COMPLETED });
    expect(completed.map(item => item.blob?.blobId).sort()).toEqual([first.id, second.id].sort());
    expect(completed[0]?.completedAt).toEqual(completed[1]?.completedAt);
    await call("#single");
    expect(await original.locator("#single").evaluate((input: HTMLInputElement) => input.files?.length)).toBe(0);
    expect(repository.list("browser").filter(item => item.state === BrowserTransferState.FAILED)).toHaveLength(2);
    expect(await readdir(cache)).not.toContain("selection-Orphan");

    const largeBytes = Buffer.alloc(51 * 1024 * 1024, 0x53);
    largeBytes[largeBytes.length - 1] = 0x74;
    const large = await artifacts.ingestBytes(largeBytes, { fileName: "large report.bin", mimeType: "application/octet-stream" });
    const owner = "upload-owner";
    const takeover = await provider.beginHumanTakeover({ providerId: provider.id, pageId: page.id, generation: provider.generation, owner });
    const documentId = provider.uploadDocumentId(page.id);
    if (documentId === undefined) throw new Error("The upload document is missing.");
    const uploaded = await transfers.upload({ ...large, fileName: "ignored-request-name.bin" }, page.id, "#single", {
      id: owner, documentId, assertCurrent: () => undefined, humanTakeover: takeover
    });
    expect(uploaded).toMatchObject({ state: BrowserTransferState.COMPLETED, blob: { blobId: large.id, fileName: "large report.bin" } });
    await unlink(large.storagePath);
    const delayed = await original.locator("#single").evaluate(async (input: HTMLInputElement) => {
      const file = input.files?.[0];
      if (file === undefined) throw new Error("The native FileList has no registered upload.");
      return { name: file.name, size: file.size, first: new Uint8Array(await file.slice(0, 1).arrayBuffer())[0],
        last: new Uint8Array(await file.slice(-1).arrayBuffer())[0] };
    });
    expect(delayed).toEqual({ name: "large report.bin", size: largeBytes.length, first: 0x53, last: 0x74 });
    await original.close();
    await expect.poll(() => readdir(cache)).toEqual(["unowned-directory"]);
    const replacementLease = provider.acquireAgentLease("prepare-replacement-input");
    const replacement = await provider.createPage(replacementLease, url);
    await provider.releaseAgentLease(replacementLease);
    const remaining = await bridge.callTool("browser", { action: "upload", targetId: replacement.id,
      selector: "#single", paths: [first.id] });
    expect(remaining.isError).toBe(false);
    expect(await readdir(cache)).toHaveLength(2);
    await provider.stop();
    expect(await readdir(cache)).toEqual(["unowned-directory"]);
  } finally {
    await provider.stop().catch(() => undefined);
    await native.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
