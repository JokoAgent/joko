import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { WebSocket } from "ws";
import { OperationalStore } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearSecretPages, markSecretEntered } from "../input-handoff/secretTaint.js";
import { CredentialManager } from "../credential-manager.js";
import { CredentialVault } from "../credential-vault.js";
import { ExtensionCatalogManager } from "../extension-catalog.js";
import { BROWSER_PAGE_CONTROL_PERMISSION_ID, EXTENSION_NODE_PERMISSION_ID, parseExtensionRuntime } from "../extension-surface-manifest.js";
import { PiResourceManager } from "../resource-manager.js";
import { mkdtemp } from "../test-paths.js";
import { createBrowserNativeBinding } from "./native-binding.js";
import { BrowserPageControlHost } from "./page-control.js";

import {
  BROWSER_EXTENSION_WIRE_VERSION,
  BrowserExtensionBridge,
  type BrowserLaunchHint
} from "./bridge.js";
import { BrowserToolBridgeProvider, type BrowserUserKnowledgeLayer } from "../browser-tool-bridge.js";
import { UserBrowserBackend } from "./user-browser-backend.js";

const bridges: BrowserExtensionBridge[] = [];
const sockets: WebSocket[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    ws.terminate();
  }
  for (const bridge of bridges.splice(0)) {
    await bridge.close();
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

interface SimulatedExtension {
  readonly clientId: string;
  readonly extensionId: string;
  readonly origin: string;
  readonly publicKeyHeader: string;
  readonly bootId: string;
  readonly session: string;
  readonly sign: (challenge: string) => string;
  readonly headers: (extra?: Record<string, string>) => Record<string, string>;
}

async function bridgePort(bridge: BrowserExtensionBridge): Promise<number> {
  const status = await bridge.status();
  if (!status.ok) throw new Error(status.message);
  return status.port;
}

async function connectExtension(
  bridge: BrowserExtensionBridge,
  options: {
    readonly extensionId: string;
    readonly nativeToken: string;
    readonly installedVersion?: string;
    readonly bootId?: string;
    readonly clientId?: string;
    readonly family?: "edge" | "chrome" | "safari" | "";
    readonly beforeBinding?: () => Promise<void>;
  }
): Promise<SimulatedExtension> {
  const port = await bridgePort(bridge);
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string; y: string };
  const publicKeyHeader = Buffer.from(
    JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, ext: true })
  ).toString("base64url");
  const clientId = options.clientId ?? crypto.randomUUID();
  const bootId = options.bootId ?? crypto.randomUUID();
  const origin = `chrome-extension://${options.extensionId}`;
  const sign = (challenge: string) =>
    crypto.sign("sha256", Buffer.from(challenge), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");

  const baseHeaders = (extra: Record<string, string> = {}) => ({
    "x-joko-browser-extension": options.extensionId,
    "x-joko-browser-origin": origin,
    "x-joko-browser-client": clientId,
    "x-joko-browser-key": publicKeyHeader,
    "x-joko-browser-version": BROWSER_EXTENSION_WIRE_VERSION,
    "x-joko-browser-installed-version": options.installedVersion ?? "0.4.65",
    "x-joko-browser-family": options.family ?? "chrome",
    "x-joko-browser-boot": bootId,
    ...extra
  });

  // 1. First /health call receives challenge and reports native_binding_required.
  const firstRes = await fetch(`http://127.0.0.1:${port}/health`, { headers: baseHeaders() });
  expect(firstRes.status).toBe(200);
  const first = (await firstRes.json()) as {
    ok: boolean;
    challenge: string;
    pairing_required: boolean;
    native_binding_required: boolean;
  };
  expect(first.ok).toBe(true);
  expect(first.pairing_required).toBe(true);
  expect(first.native_binding_required).toBe(true);

  // 2. Second /health call proves possession of EC P-256 private key.
  const proofRes = await fetch(`http://127.0.0.1:${port}/health`, {
    headers: baseHeaders({ "x-joko-browser-proof": sign(first.challenge) })
  });
  expect(proofRes.status).toBe(200);
  const proved = (await proofRes.json()) as { ok: boolean; pairing_required: boolean; native_binding_required: boolean };
  expect(proved.ok).toBe(true);
  expect(proved.native_binding_required).toBe(true);

  await options.beforeBinding?.();

  // 3. Native host calls /native/bind with constant-time Bearer token.
  const bindRes = await fetch(`http://127.0.0.1:${port}/native/bind`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${options.nativeToken}`
    },
    body: JSON.stringify({ clientId, origin, publicKey: publicKeyHeader })
  });
  expect(bindRes.status).toBe(200);

  // 4. Third /health call receives an authenticated session token + ws-v1 capability.
  const readyRes = await fetch(`http://127.0.0.1:${port}/health`, { headers: baseHeaders() });
  expect(readyRes.status).toBe(200);
  const ready = (await readyRes.json()) as {
    ok: boolean;
    pairing_required: boolean;
    native_binding_required: boolean;
    session: string;
    capabilities: string[];
  };
  expect(ready.pairing_required).toBe(false);
  expect(ready.native_binding_required).toBe(false);
  expect(ready.session).toBeTruthy();
  expect(ready.capabilities).toContain("ws-v1");

  return {
    clientId,
    extensionId: options.extensionId,
    origin,
    publicKeyHeader,
    bootId,
    session: ready.session,
    sign,
    headers: (extra = {}) => baseHeaders({ "x-joko-browser-session": ready.session, ...extra })
  };
}

function testControl(now?: () => number) {
  const extensionId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const nativeToken = crypto.randomBytes(32).toString("hex");
  const bridge = new BrowserExtensionBridge({
    hostId: "test-host", installedVersion: "0.4.76", extensionIds: [extensionId],
    nativeToken, ports: [0], ...(now ? { now } : {})
  });
  bridges.push(bridge);
  const control = { bridge, pluginId: "test-browser", pluginName: "Browser" };
  return { bridge, extensionId, nativeToken, control, getPageControl: () => control };
}

describe("BrowserExtensionBridge and UserBrowserBackend", () => {
  it("limits automatic authentication to eligible profiles and does not extend it on heartbeat", async () => {
    let now = 1;
    const { bridge, extensionId, getPageControl } = testControl(() => now);
    const startBrowser = vi.fn(async () => {});
    const backend = new UserBrowserBackend({
      getPageControl, startBrowser, reconnectWaitMs: 0, startupWaitMs: 0, getDeviceName: () => "  local\r\nhost  "
    });
    const port = await bridgePort(bridge);
    const id = crypto.randomUUID();
    const hello = async (client = id, extension = extensionId, protocol = BROWSER_EXTENSION_WIRE_VERSION) => {
      const result = await fetch(`http://127.0.0.1:${port}/health`, { headers: {
        "x-joko-browser-extension": extension, "x-joko-browser-client": client, "x-joko-browser-version": protocol
      } });
      expect(await result.json()).toMatchObject({ ok: true, pairing_required: true });
    };
    await hello(crypto.randomUUID(), "other");
    await hello(crypto.randomUUID(), extensionId, "0.3.8");
    expect((await backend.call({ action: "doctor" })).data?.reason).toBe("pairing-required");
    await hello();
    expect((await backend.call({ action: "status" })).data).toMatchObject({
      ready: false, deviceName: "local host", reason: "authenticating", clients: []
    });
    expect(await backend.call({ action: "start" })).toMatchObject({
      ok: false, message: expect.stringMatching(/local host.*authentication/iu)
    });
    now += 4_999;
    await hello();
    expect((await backend.call({ action: "status" })).data?.reason).toBe("authenticating");
    now += 1;
    await hello();
    expect((await backend.call({ action: "status" })).data?.reason).toBe("pairing-required");
    expect(await backend.call({ action: "start" })).toMatchObject({ ok: false, message: expect.stringContaining("pairing") });
    now += 35_000;
    await hello();
    expect((await backend.call({ action: "status" })).data?.reason).toBe("authenticating");
    expect(startBrowser).not.toHaveBeenCalled();
    expect(bridge.connectedClients()).toHaveLength(0);
  });

  it("allows five seconds for automatic authentication in passive status without restarting the browser", async () => {
    const { bridge, extensionId, nativeToken, getPageControl } = testControl();
    await connectExtension(bridge, { extensionId, nativeToken });
    const status = await bridge.status();
    if (!status.ok) throw new Error(status.message);
    const pending = { ...status, extension_connected: false, clients: status.clients.map(client => ({
      ...client, connected: false, trusted: false, authenticationPending: true
    })) };
    const startBrowser = vi.fn(async () => {});
    const backend = new UserBrowserBackend({ getPageControl, startBrowser, getDeviceName: () => "workstation" });
    const poll = vi.spyOn(bridge, "status").mockResolvedValue(pending);
    vi.useFakeTimers();
    try {
      const ready = backend.call({ action: "doctor" });
      await vi.advanceTimersByTimeAsync(3_000);
      poll.mockResolvedValue(status);
      await vi.advanceTimersByTimeAsync(250);
      await expect(ready).resolves.toMatchObject({ ok: true, data: { ready: true, connected: true } });
      poll.mockResolvedValue(pending);
      const started = Date.now();
      const stalled = backend.call({ action: "status" });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(1);
      await expect(stalled).resolves.toMatchObject({ data: {
        ready: false, reason: "authenticating", message: expect.stringMatching(/workstation.*authentication timed out/iu)
      } });
      expect(Date.now() - started).toBe(5_000);
      const capped = new UserBrowserBackend({ getPageControl, startBrowser, reconnectWaitMs: 125 });
      const early = capped.call({ action: "status" });
      await vi.advanceTimersByTimeAsync(125);
      await expect(early).resolves.toMatchObject({ data: { ready: false, reason: "authenticating" } });
      expect(startBrowser).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); poll.mockRestore(); }
  });

  it("waits for the initial native binding in actions and diagnosis without starting a second browser", async () => {
    const { bridge, extensionId, nativeToken, getPageControl } = testControl();
    const startBrowser = vi.fn(async () => {});
    const backend = new UserBrowserBackend({
      getPageControl, startBrowser, startupWaitMs: 2_000, getDeviceName: () => "workstation"
    });
    const results: ReturnType<typeof backend.call>[] = [];
    const ext = await connectExtension(bridge, { extensionId, nativeToken, installedVersion: "0.4.39",
      beforeBinding: async () => {
        expect(bridge.connectedClients()).toHaveLength(0);
        for (const action of ["start", "status", "doctor"]) results.push(backend.call({ action }));
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    });
    const [started, status, doctor] = await Promise.all(results);
    expect(started).toMatchObject({ ok: true, data: { ready: true } });
    for (const result of [status, doctor]) {
      expect(result?.data).toMatchObject({
        ready: true, deviceName: "workstation", connected: true, updateNote: expect.stringContaining("0.4.43"),
        clients: [{ id: ext.clientId, fullFeatures: false }]
      });
      const json = JSON.stringify(result);
      for (const secret of [nativeToken, ext.publicKeyHeader, ext.session]) expect(json).not.toContain(secret);
    }
    expect(startBrowser).not.toHaveBeenCalled();
  });

  it("shares one background wake through authentication and keeps concurrent diagnosis passive", async () => {
    const { getPageControl, bridge, extensionId, nativeToken } = testControl();
    let wake!: () => void;
    const started = new Promise<void>(resolve => { wake = resolve; });
    const inspectBrowserState = vi.fn(async () => ({ running: true, hasWindow: true, hasVisibleWindow: false }));
    const startBrowser = vi.fn(async () => { wake(); });
    const getLauncher = vi.fn(() => ({ inspectBrowserState, startBrowser }));
    const backend = new UserBrowserBackend({ getPageControl, getLauncher, reconnectWaitMs: 200, startupWaitMs: 1_000 });
    const results = [backend.call({ action: "start" }), backend.call({ action: "start" })];
    await Promise.race([started, Promise.all(results)]);
    expect(startBrowser).toHaveBeenCalledTimes(1);
    expect(inspectBrowserState.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(getLauncher).toHaveBeenCalledTimes(1);
    results.push(backend.call({ action: "doctor" }));
    await connectExtension(bridge, { extensionId, nativeToken });
    for (const result of await Promise.all(results)) expect(result).toMatchObject({ ok: true, data: { ready: true } });
    expect(startBrowser).toHaveBeenCalledTimes(1);
  });

  it("allows a later unnamed request to wake a profile waiter and rechecks binding during discovery", async () => {
    const { getPageControl, bridge, extensionId, nativeToken } = testControl();
    const id = crypto.randomUUID();
    let inspected!: () => void;
    const listed = new Promise<void>(resolve => { inspected = resolve; });
    const startBrowser = vi.fn(async () => { await connectExtension(bridge, { extensionId, nativeToken, clientId: id }); });
    const backend = new UserBrowserBackend({
      getPageControl, startBrowser, reconnectWaitMs: 0, startupWaitMs: 2_000,
      inspectBrowserState: async () => { inspected(); return { running: false }; }
    });
    const named = backend.call({ action: "start", profile: id });
    await listed;
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(startBrowser).not.toHaveBeenCalled();
    const unnamed = backend.call({ action: "start" });
    for (const result of await Promise.all([named, unnamed])) expect(result.data?.ready).toBe(true);
    expect(startBrowser).toHaveBeenCalledTimes(1);

    const other = testControl();
    const already = new UserBrowserBackend({
      getPageControl: other.getPageControl, startBrowser, startupWaitMs: 0,
      inspectBrowserState: async () => {
        await connectExtension(other.bridge, { extensionId: other.extensionId, nativeToken: other.nativeToken });
        return { running: false };
      }
    });
    expect((await already.call({ action: "start" })).data?.ready).toBe(true);
    expect(startBrowser).toHaveBeenCalledTimes(1);
  });

  it("rechecks the visible window, connection and original grant before launching", async () => {
    const { getPageControl } = testControl();
    const startBrowser = vi.fn(async () => {});
    const inspectBrowserState = vi.fn(async () => ({ running: true, hasWindow: true }))
      .mockResolvedValueOnce({ running: false, hasWindow: false });
    const backend = new UserBrowserBackend({
      getPageControl, startBrowser, inspectBrowserState, reconnectWaitMs: 0, startupWaitMs: 0
    });
    expect(await backend.call({ action: "start" })).toMatchObject({ ok: false, message: expect.stringContaining("already running") });
    expect(startBrowser).not.toHaveBeenCalled();
    let current = true;
    const revoked = new UserBrowserBackend({
      getPageControl, startBrowser, reconnectWaitMs: 0, startupWaitMs: 0,
      inspectBrowserState: async () => { current = false; return { running: false }; }
    });
    expect((await revoked.call({ action: "start" }, () => { if (!current) throw new Error("cancelled"); })).ok).toBe(false);
    expect(startBrowser).not.toHaveBeenCalled();
  });

  it("skips rejected or passive requests and enforces a cooldown only after a real failed launch", async () => {
    const { getPageControl, bridge, extensionId, nativeToken } = testControl();
    let now = 0;
    const startBrowser = vi.fn(async () => {});
    const backend = new UserBrowserBackend({
      getPageControl, startBrowser, reconnectWaitMs: 0, startupWaitMs: 0, launchCooldownMs: 60_000, now: () => now
    });
    for (const action of ["status", "profiles", "stop", "doctor", "unknown"]) await backend.call({ action });
    await backend.call({ action: "start", profile: "named" });
    await backend.call({ action: "start", proxyServer: "localhost" });
    await backend.call({ action: "open", url: "file:///local" });
    await backend.call({ action: "navigate", url: "https://example.test", targetId: "gone" });
    await backend.call({ action: "act", targetId: "gone", loginProbe: true });
    expect(startBrowser).not.toHaveBeenCalled();
    expect((await backend.call({ action: "start" })).ok).toBe(false);
    now = 59_999;
    expect((await backend.call({ action: "start" })).message).toContain("recently");
    expect(startBrowser).toHaveBeenCalledTimes(1);
    now = 60_000;
    await backend.call({ action: "start" });
    expect(startBrowser).toHaveBeenCalledTimes(2);
    await connectExtension(bridge, { extensionId, nativeToken });
    expect((await backend.call({ action: "status" })).data?.ready).toBe(true);
    expect(startBrowser).toHaveBeenCalledTimes(2);
  });

  it.each(["restart", "rebind", "gone", "redacted", "close", "complete", "partial", "live"])(
    "clears only original task marks after the extension changes (%s)", async mode => {
      const { getPageControl, bridge, extensionId, nativeToken } = testControl();
      const ext = await connectExtension(bridge, { extensionId, nativeToken });
      const url = "https://example.test/work";
      const backend = new UserBrowserBackend({ getPageControl });
      const act = vi.spyOn(bridge, "act").mockImplementation(async action => {
        if (action === "open") return { ok: true, url, tabId: 7 };
        if (action === "tabs") return { ok: true, truncated: mode === "partial", tabs: mode === "redacted" ? [{ id: 7, redacted: true }] : [] };
        if (action === "focus" && mode === "gone") return { ok: false, error: "CHROME_ERROR", cause: "TAB_OR_WINDOW_GONE" };
        return { ok: true };
      });
      const taskId = "original";
      const opened = await backend.call({ action: "open", taskId, url });
      const targetId = opened.data?.targetId as string;
      expect(targetId).toBeTruthy();
      if (mode === "restart") {
        await fetch(`http://127.0.0.1:${bridge.listeningPort}/health`, { headers: ext.headers({ "x-joko-browser-boot": crypto.randomUUID() }) });
      } else if (mode === "rebind") {
        await connectExtension(bridge, { extensionId, nativeToken, clientId: ext.clientId, bootId: ext.bootId });
      } else if (mode === "gone") {
        const failed = await backend.call({ action: "focus", targetId, taskId });
        expect(failed.data).toMatchObject({ error: "CHROME_ERROR", cause: "TAB_OR_WINDOW_GONE" });
      } else if (mode === "close") {
        expect((await backend.call({ action: "close", taskId, targetId })).ok).toBe(true);
      } else if (mode !== "live") {
        expect((await backend.call({ action: "tabs" })).ok).toBe(true);
      }
      await backend.clearSessionMarks(taskId);
      await backend.clearSessionMarks(taskId);
      const unmarks = act.mock.calls.filter(([action]) => action === "unmark");
      const valid = mode === "live" || mode === "partial";
      expect(unmarks.length).toBe(valid ? 1 : 0);
      if (valid) expect(unmarks[0]).toMatchObject(["unmark", { browser: ext.clientId, tabId: 7 }, { taskId }]);
      else {
        expect((await backend.call({ action: "focus", targetId })).ok).toBe(false);
        expect(backend.capturePageReader(targetId)).toBeUndefined();
      }
    }
  );

  it("retires queued tab work and refuses a late unmark across a new native binding", async () => {
    const { bridge, extensionId, nativeToken } = testControl();
    const first = await connectExtension(bridge, { extensionId, nativeToken });
    const originalClient = bridge.connectedClients()[0]!;
    const pending = bridge.act("tabs", { browser: first.clientId, limit: 1 });
    await vi.waitFor(async () => expect(await bridge.status()).toMatchObject({ pending: 1 }));
    const replacement = await connectExtension(bridge, { extensionId, nativeToken, clientId: first.clientId, bootId: first.bootId });
    expect(await pending).toMatchObject({ ok: false, error: "BROWSER_RESTARTED", execution: "not_executed" });
    expect(await bridge.act("unmark", { browser: first.clientId, tabId: 7 }, { taskId: "old", originalClient }))
      .toMatchObject({ ok: false, execution: "not_executed" });
    const polled = await fetch(`http://127.0.0.1:${bridge.listeningPort}/poll?nowait=1`, { headers: replacement.headers() });
    expect(await polled.json()).toMatchObject({ job: null });
  });

  it("preflights the selected extension capabilities before opening the first batch tab", async () => {
    const { getPageControl, bridge, extensionId, nativeToken } = testControl();
    const limited = await connectExtension(bridge, { extensionId, nativeToken, installedVersion: "0.4.39" });
    const full = await connectExtension(bridge, { extensionId, nativeToken, installedVersion: "0.4.65" });
    const tools = new BrowserToolBridgeProvider({
      browser: { id: "browser", generation: 1, targetMode: "external" } as never,
      transfers: {} as never, artifacts: {} as never,
      activeMode: () => "user-browser", userBrowser: new UserBrowserBackend({ getPageControl })
    });
    const url = "https://example.test/";
    const jobs = vi.spyOn(bridge, "act").mockResolvedValue({ ok: true, url, tabId: 7 });
    for (const [profile, step] of [
      [full.clientId, { action: "cdp", commands: [{ method: "DOM.getDocument" }] }],
      [limited.clientId, { action: "screenshot" }],
      [limited.clientId, { action: "requests" }],
      [limited.clientId, { action: "act", request: { kind: "drag", startRef: "a", endRef: "b" } }],
      [limited.clientId, { action: "act", request: { kind: "close" } }]
    ] as const) {
      await expect(tools.callTool("browser", { action: "batch", profile, steps: [{ action: "open", url }, step] }))
        .rejects.toThrow(/batch step 1.*extension/i);
    }
    expect(jobs).not.toHaveBeenCalled();
  });

  it("uses the chosen extension among two bound profiles for a batch and its final snapshot", async () => {
    const { getPageControl, bridge, extensionId, nativeToken } = testControl();
    await connectExtension(bridge, { extensionId, nativeToken });
    const chosen = await connectExtension(bridge, { extensionId, nativeToken, installedVersion: "0.4.65" });
    const backend = new UserBrowserBackend({ getPageControl });
    const tools = new BrowserToolBridgeProvider({
      browser: { id: "browser", generation: 1, targetMode: "external" } as never,
      transfers: {} as never, artifacts: {} as never,
      activeMode: () => "user-browser", userBrowser: backend
    });
    const url = "https://example.test/receipt";
    const jobs = vi.spyOn(bridge, "act").mockImplementation(async action => {
      if (action === "open") return { ok: true, url, tabId: 7 };
      if (action === "tabs") return { ok: true, tabs: [{ id: 7, url }] };
      if (action === "click") return { ok: true, url };
      if (action === "snapshot") return { ok: true, url, text: "Submitted once" };
      if (action === "evaluate") return { ok: true, url, result: { password: false, code: false } };
      throw new Error("Unexpected extension action " + action);
    });
    const result = await tools.callTool("browser", {
      action: "batch", profile: chosen.clientId, afterSnapshot: { selector: "#receipt", maxChars: 500 },
      steps: [{ action: "open", url }, { action: "act", request: { kind: "click", selector: "#submit" } }]
    });
    expect(result.structuredContent).toMatchObject({ ok: true, data: { completed: 2, steps: [
      { ok: true, action: "open" },
      { ok: true, action: "act", data: { afterSnapshot: { ok: true, snapshot: "Submitted once", url } } }
    ] } });
    const writesAndReads = jobs.mock.calls.filter(([action]) => action !== "tabs");
    expect(writesAndReads.map(([action, req]) => [action, req])).toMatchObject([
      ["open", { browser: chosen.clientId }],
      ["click", { browser: chosen.clientId, tabId: 7 }],
      ["snapshot", { browser: chosen.clientId, tabId: 7, selector: "#receipt", maxChars: 500 }],
      ["evaluate", { browser: chosen.clientId, tabId: 7 }]
    ]);
  });

  it.each(["active", "guard", "extract", "expect", "rebind", "changed", "private", "older"] as const)(
    "pins recipe trials and their save receipts to the verified extension tab (%s)", async mode => {
      const { getPageControl, bridge, extensionId, nativeToken } = testControl();
      const ext = await connectExtension(bridge, { extensionId, nativeToken, installedVersion: mode === "older" ? "0.4.39" : "0.4.65" });
      const backend = new UserBrowserBackend({ getPageControl });
      const site = "example.test", url = "https://example.test/work";
      const recipes: Readonly<Record<string, unknown>>[] = [];
      const save = vi.fn<BrowserUserKnowledgeLayer["save"]>(async input => {
        input.assertCurrent?.();
        recipes.push(input.recipe);
      });
      const resolvePageId = vi.fn(() => { throw new Error("The managed browser was accessed."); });
      const tools = new BrowserToolBridgeProvider({
        browser: { id: "browser", generation: 1, targetMode: "external", resolvePageId } as never,
        transfers: {} as never, artifacts: {} as never,
        activeMode: () => "user-browser", userBrowser: backend, userKnowledge: { recipes, save }
      });
      let listingUrl = url;
      const act = vi.spyOn(bridge, "act").mockImplementation(async action => {
        if (action === "open") return { ok: true, url, tabId: 7 };
        if (action === "tabs") return { ok: true, tabs: [{ id: 7, url: listingUrl }] };
        if (action === "click") return { ok: true, url };
        if (action === "evaluate") {
          const result = act.mock.calls.some(([kind]) => kind === "click")
            ? mode === "extract" ? { ok: false } : { ok: true, records: [{ title: mode === "expect" ? "Wrong" : "Inbox" }] }
            : mode !== "guard";
          return { ok: true, url, result };
        }
        throw new Error("Unexpected recipe action " + action);
      });
      const guard = { url, selector: "h1", text: "Inbox" };
      const recipeDraft = { id: "inbox-view", access: "read", match: ["inspect inbox"], steps: [
        { action: "navigate", url },
        { action: "click", selector: "#next", guard },
        { action: "extract", guard, extract: { fields: { title: "h1" } }, expect: { equals: { title: "Inbox" } }, as: "items" }
      ], output: "{{items}}" };
      const call = (options: Record<string, unknown>) => tools.callTool("browser", { site, ...options });
      if (mode === "private") markSecretEntered(url);
      const run = await call({ action: "recipe", recipeDraft, profile: ext.clientId });
      expect(resolvePageId).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      if (mode === "older") {
        expect(run.structuredContent).toMatchObject({ ok: false, failureKind: "input", message: expect.stringMatching(/extension/iu) });
        expect(act).not.toHaveBeenCalled();
        return;
      }
      const steps = act.mock.calls.filter(([kind]) => kind !== "tabs");
      if (mode === "guard" || mode === "private") {
        expect(run.structuredContent).toMatchObject({ ok: false, failureKind: "guard", failedStep: 1 });
        expect(steps.map(([kind]) => kind)).toEqual(mode === "private" ? ["open"] : ["open", "evaluate"]);
        return;
      }
      expect(steps.map(([kind]) => kind)).toEqual(["open", "evaluate", "click", "evaluate"]);
      for (const [, payload] of steps.slice(1)) expect(payload).toMatchObject({ browser: ext.clientId, tabId: 7 });
      if (mode === "extract" || mode === "expect") {
        expect(run.structuredContent).toMatchObject({ ok: false, failureKind: mode === "extract" ? "guard" : "expect", failedStep: 2 });
        await expect(call({ action: "saveRecipe", recipeDraft })).rejects.toThrow(/validate/iu);
        return;
      }
      expect(run.structuredContent).toMatchObject({ ok: true, data: { verified: true, output: { records: [{ title: "Inbox" }] } } });
      if (mode === "changed") listingUrl = "https://example.test/other";
      if (mode === "rebind") await connectExtension(bridge, { extensionId, nativeToken, clientId: ext.clientId, bootId: ext.bootId });
      if (mode !== "active") {
        await expect(call({ action: "saveRecipe", recipeDraft })).rejects.toThrow(/original|changed|target|profile/iu);
        expect(save).not.toHaveBeenCalled();
        return;
      }
      expect((await call({ action: "saveRecipe", recipeDraft })).structuredContent).toMatchObject({ ok: true, data: { saved: true } });
      expect(save).toHaveBeenCalledOnce();
      expect(recipes[0]).toMatchObject({ validation: { profile: expect.stringMatching(/^user-browser:/u), state: "active" } });
      const guide = (profile: string) => call({ action: "siteguide", intent: "inbox", profile });
      expect((await guide(ext.clientId)).structuredContent).toMatchObject({ data: { recipes: [{ id: recipeDraft.id }] } });
      const visit = await call({ action: "navigate", url, profile: ext.clientId });
      expect(visit.structuredContent).toMatchObject({ data: { recipeSuggestions: [{ id: recipeDraft.id }] } });
      const second = await connectExtension(bridge, { extensionId, nativeToken });
      expect((await guide(second.clientId)).structuredContent).toMatchObject({ data: { recipes: [] } });
      act.mockClear();
      await expect(call({ action: "recipe", recipeId: recipeDraft.id, profile: second.clientId })).rejects.toThrow(/profile/iu);
      expect(act).not.toHaveBeenCalled();
    }
  );

  it("waits for all page conditions before evaluating a bounded predicate in the original tab", async () => {
    const { getPageControl, bridge, extensionId, nativeToken } = testControl();
    const ext = await connectExtension(bridge, { extensionId, nativeToken });
    let count = 0, revoked = false, now = 0;
    const url = "https://example.test/loaded";
    const backend = new UserBrowserBackend({ getPageControl, now: () => now });
    const dispatch = vi.spyOn(bridge, "act").mockImplementation(async action => {
      if (action === "open") return { ok: true, url, tabId: 7 };
      if (action === "wait") return { ok: true, url };
      return { ok: true, url, result: ++count === 2 ? "ready" : false };
    });
    const targetId = (await backend.call({ action: "open", url })).data!.targetId as string;
    const check = () => { if (revoked) throw new Error("Permission changed."); };
    const wait = (conditions: Record<string, unknown>) => backend.call({
      action: "act", taskId: "original-task", targetId, request: { kind: "wait", ...conditions }
    }, check);
    const fn = "() => document.title";
    const conditions = { selector: "#next", text: "Next item", textGone: "Loading", loadState: "load", timeoutMs: 1800 };
    dispatch.mockClear();
    expect(await wait({ fn, ...conditions })).toMatchObject({ ok: true, data: { kind: "wait", targetId, result: "ready" } });
    expect(dispatch.mock.calls.map(([kind]) => kind)).toEqual(["wait", "evaluate", "evaluate"]);
    expect(dispatch.mock.calls[0]![1]).toMatchObject(conditions);
    for (const [, payload, options] of dispatch.mock.calls) {
      expect(payload).toMatchObject({ browser: ext.clientId, tabId: 7 });
      expect(options).toMatchObject({ taskId: "original-task", originalClient: { boot: ext.bootId } });
    }
    dispatch.mockClear();
    expect((await wait({ timeoutMs: 250 })).ok).toBe(false);
    expect((await wait({ ...conditions, fn: "() => document.cookie" })).ok).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    dispatch.mockImplementationOnce(async () => { now += 501; return { ok: true, result: false }; });
    expect(await wait({ fn, timeoutMs: 500 })).toMatchObject({ ok: false, message: expect.stringMatching(/timed out/iu) });
    expect(dispatch.mock.calls.map(([kind]) => kind)).toEqual(["evaluate"]);
    dispatch.mockClear();
    dispatch.mockImplementationOnce(async () => { revoked = true; return { ok: true }; });
    expect((await wait({ fn, ...conditions })).ok).toBe(false);
    expect(dispatch.mock.calls.map(([kind]) => kind)).toEqual(["wait"]);
  });

  it("limits extension error details and gives a non-retryable debugger capability explanation", async () => {
    const { getPageControl, bridge, extensionId, nativeToken } = testControl();
    const ext = await connectExtension(bridge, { extensionId, nativeToken });
    const backend = new UserBrowserBackend({ getPageControl });
    vi.spyOn(bridge, "act").mockResolvedValue({
      ok: false, error: "DEBUGGER_NOT_ALLOWED", cause: "should-not-be-returned", message: "enable it",
      clients: bridge.connectedClients(), execution: "not_executed"
    });
    const failed = await backend.call({ action: "open", url: "https://example.test" });
    expect(failed.message).toMatch(/do not retry.*external/iu);
    expect(failed.data).toMatchObject({ error: "DEBUGGER_NOT_ALLOWED", execution: "not_executed", clients: [{ id: ext.clientId }] });
    expect(failed.data).not.toHaveProperty("cause");
    expect(JSON.stringify(failed)).not.toContain("publicKey");
    expect(JSON.stringify(failed)).not.toContain(ext.origin);
  });

  it("retains a proven browser family without granting trust or following an unsigned heartbeat", async () => {
    let now = 0;
    const nativeToken = crypto.randomBytes(32).toString("hex");
    const extensionId = "a".repeat(32);
    const changed = vi.fn<(hint: BrowserLaunchHint | null) => void>();
    const createBridge = (native = true) => {
      const result = new BrowserExtensionBridge({
        hostId: "test", installedVersion: "0.4.76", extensionIds: [extensionId],
        ...(native ? { nativeToken } : {}), ports: [0], now: () => now, onLaunchHintChanged: changed
      });
      bridges.push(result);
      return result;
    };
    const bridge = createBridge();
    const edge = await connectExtension(bridge, { extensionId, nativeToken, family: "edge", beforeBinding: async () => {
      expect(bridge.preferredLaunchBrowser()).toBeUndefined();
      expect(changed).not.toHaveBeenCalled();
    } });
    expect(bridge.preferredLaunchBrowser()).toBe("edge");
    const port = await bridgePort(bridge);
    await fetch(`http://127.0.0.1:${port}/health`, { headers: edge.headers({ "x-joko-browser-family": "chrome" }) });
    await connectExtension(bridge, { extensionId, nativeToken, family: "chrome" });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(bridge.preferredLaunchBrowser()).toBe("edge");
    const hint = changed.mock.calls[0]![0]!;
    expect(hint).toMatchObject({ id: edge.clientId, origin: edge.origin, nativeBound: true, browser: "edge" });
    const restarted = createBridge();
    for (const invalid of [{ origin: "chrome-extension://unknown" }, { publicKey: "bad" }, { id: "" }, { browser: "safari" }]) {
      restarted.restoreLaunchHint({ ...hint, ...invalid });
      expect(restarted.preferredLaunchBrowser()).toBeUndefined();
    }
    restarted.restoreLaunchHint(hint);
    expect(restarted.preferredLaunchBrowser()).toBe("edge");
    expect(await restarted.status()).toMatchObject({ clients: [], extension_connected: false });
    expect((await fetch(`http://127.0.0.1:${restarted.listeningPort}/poll?nowait=1`, { headers: edge.headers() })).status).toBe(409);
    const manual = createBridge(false);
    manual.restoreLaunchHint(hint);
    expect(manual.preferredLaunchBrowser()).toBeUndefined();
    manual.setTrustedClients([{ ...hint, publicKey: "other" }]);
    expect(manual.preferredLaunchBrowser()).toBeUndefined();
    manual.setTrustedClients([hint]);
    expect(manual.preferredLaunchBrowser()).toBe("edge");
    manual.setTrustedClients([]);
    expect(manual.preferredLaunchBrowser()).toBeUndefined();
    now += 35_000;
    await connectExtension(bridge, { extensionId, nativeToken, family: "" });
    expect(bridge.preferredLaunchBrowser()).toBeUndefined();
    expect(changed).toHaveBeenLastCalledWith(null);
  });

  it("enforces EC P-256 proof + native token binding, upgrades WebSocket tickets, and delivers jobs", async () => {
    const extensionId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const nativeToken = crypto.randomBytes(32).toString("hex");
    const onOpenTask = vi.fn(async () => true);
    const bridge = new BrowserExtensionBridge({
      hostId: "test-host",
      installedVersion: "0.4.65",
      extensionIds: [extensionId],
      nativeToken,
      onOpenTask,
      ports: [0]
    });
    bridges.push(bridge);
    await bridge.start();
    const port = await bridgePort(bridge);
    expect(port).toBeGreaterThan(0);

    // Rejects wrong native token cleanly.
    const badBind = await fetch(`http://127.0.0.1:${port}/native/bind`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${"0".repeat(64)}`
      },
      body: JSON.stringify({ clientId: crypto.randomUUID(), origin: `chrome-extension://${extensionId}`, publicKey: "bad" })
    });
    expect(badBind.status).toBe(403);

    const ext = await connectExtension(bridge, { extensionId, nativeToken });

    // Acquire a single-use WS ticket and open /ws.
    const ticketRes = await fetch(`http://127.0.0.1:${port}/ws/ticket`, {
      method: "POST",
      headers: ext.headers()
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ok: true; ticket: string };

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { origin: ext.origin }
    });
    sockets.push(ws);
    const wsMessages: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "auth", clientId: ext.clientId, session: ext.session, ticket }));
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        wsMessages.push(msg);
        if (msg.type === "auth_ok") resolve();
      });
      ws.once("error", reject);
    });

    // Reusing the same single-use ticket must fail (4403 or HTTP upgrade rejected).
    const replayWs = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { origin: ext.origin }
    });
    sockets.push(replayWs);
    const replayOutcome = await new Promise<number | string>((resolve) => {
      replayWs.once("open", () =>
        replayWs.send(JSON.stringify({ type: "auth", clientId: ext.clientId, session: ext.session, ticket }))
      );
      replayWs.once("close", (code) => resolve(code));
      replayWs.once("error", (err) => resolve(err.message));
    });
    expect(replayOutcome === 4403 || typeof replayOutcome === "string").toBe(true);

    // Enqueue a job via bridge.act; WS receives job_available, extension polls/acks/reports result.
    const jobPromise = bridge.act("tabs", {}, { taskId: "task-123" });
    await vi.waitFor(() => {
      expect(wsMessages.some((m) => m.type === "job_available")).toBe(true);
    });

    const pollRes = await fetch(`http://127.0.0.1:${port}/poll?nowait=1`, { headers: ext.headers() });
    const { job } = (await pollRes.json()) as { job: { id: string; action: string; taskId?: string } };
    expect(job.action).toBe("tabs");
    expect(job.taskId).toBe("task-123");

    const ackRes = await fetch(`http://127.0.0.1:${port}/ack`, {
      method: "POST",
      headers: ext.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ id: job.id })
    });
    expect(ackRes.status).toBe(200);

    // Include one public URL and one restricted chrome:// URL -> restricted URL must be redacted by policy!
    const resultRes = await fetch(`http://127.0.0.1:${port}/result`, {
      method: "POST",
      headers: ext.headers({ "content-type": "application/json" }),
      body: JSON.stringify({
        id: job.id,
        result: {
          ok: true,
          tabs: [
            { id: 10, url: "https://example.com/docs", title: "Example Docs", status: "complete" },
            { id: 11, url: "chrome://settings/passwords", title: "Passwords", status: "complete" }
          ]
        }
      })
    });
    expect(resultRes.status).toBe(200);

    const outcome = await jobPromise;
    expect(outcome.ok).toBe(true);
    const tabs = outcome.tabs as Array<Record<string, unknown>>;
    expect(tabs[0]).toMatchObject({ id: 10, url: "https://example.com/docs", title: "Example Docs" });
    expect(tabs[1]).toEqual({ id: 11, redacted: true, status: "complete" });

    // /open-task succeeds for recent taskId and rejects unknown taskId.
    const openOk = await fetch(`http://127.0.0.1:${port}/open-task`, {
      method: "POST",
      headers: ext.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ taskId: "task-123" })
    });
    expect(openOk.status).toBe(200);
    expect(onOpenTask).toHaveBeenCalledWith("task-123", expect.any(Function));

    const openDenied = await fetch(`http://127.0.0.1:${port}/open-task`, {
      method: "POST",
      headers: ext.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ taskId: "unseen-task" })
    });
    expect(openDenied.status).toBe(403);
    bridge.retireTask("task-123");
    const retired = await fetch(`http://127.0.0.1:${port}/open-task`, {
      method: "POST",
      headers: ext.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ taskId: "task-123" })
    });
    expect(retired.status).toBe(403);
    expect(onOpenTask).toHaveBeenCalledOnce();
  });

  it.each([false, true])("registers the inspected plugin only after both grants and retires the bridge on revocation (occupied %s)", { timeout: 30_000 }, async occupied => {
    const root = await mkdtemp(path.join(os.tmpdir(), "joko-browser-plugin-"));
    tempDirs.push(root);
    const store = new OperationalStore(path.join(root, "store.db"));
    const source = path.join(root, "plugin"), registration = path.join(root, "registration");
    const extensionId = "c".repeat(32);
    const name = "ai.joko.test.browser";
    const declaration = { pageControl: true, extensionIds: [extensionId], nativeHost: { name, binary: "bin" } };
    const runtime = { html: "ui/index.html", node: { entry: "worker.mjs", methods: ["status"] },
      tools: [{ name: "status", description: "Browser information", inputSchema: { type: "object" } }],
      browserExtension: declaration };
    const manifest = { entry: "extension.ts", runtime };
    expect(() => parseExtensionRuntime({ ...runtime, node: undefined })).toThrow(/Node worker/u);
    expect(() => parseExtensionRuntime({ ...runtime, browserExtension: { ...declaration, extensionIds: ["*"] } })).toThrow();
    expect(() => parseExtensionRuntime({ ...runtime, browserExtension: { ...declaration, nativeHost: { name, binary: "../bin" } } })).toThrow();
    store.upsertBackend({ id: "pi", displayName: "Pi", version: "1.5.2", health: "healthy", adapterKind: "pi",
      instanceGeneration: 1, installationState: "installed", authenticationState: "not_required", models: [], tools: [], diagnostics: [],
      capabilities: new Map([["runtime.resources", { key: "runtime.resources", supported: true, options: ["package"] }]]) });
    const resources = new PiResourceManager({ store, managedRoot: path.join(root, "resources") });
    const credentials = new CredentialManager({ vault: await CredentialVault.open(path.join(root, "vault.key")), storagePath: path.join(root, "credentials.json") });
    const catalog = new ExtensionCatalogManager({ store, credentials });
    const profile = path.join(root, "private-profile");
    const onChange = vi.fn();
    const openTask = vi.fn(async (_id: string, current: () => boolean) => current());
    const host = new BrowserPageControlHost({
      store, onChange, onOpenTask: openTask, catalog, resources, directory: path.join(root, "staging"), hostId: "isolated-node",
      createBridge: options => new BrowserExtensionBridge({ ...options, ports: [0] }),
      createBinding: options => createBrowserNativeBinding({ ...options, platform: "linux", arch: "x64", root: registration, profiles: [profile] })
    });
    const backend = new UserBrowserBackend({ getPageControl: () => host.current(), getUnavailableReason: () => host.unavailableReason() });
    try {
      await credentials.initialize();
      await resources.initialize();
      catalog.initialize();
      await fs.mkdir(profile);
      await fs.mkdir(path.join(source, "bin/linux-x64"), { recursive: true });
      await fs.mkdir(path.join(source, "ui"));
      await fs.writeFile(path.join(source, "bin/linux-x64/joko-browser-native"), "fixture-native-host");
      await fs.writeFile(path.join(source, "package.json"), JSON.stringify({ name: "@joko-test/page-control", version: "0.4.65",
        pi: { extensions: [manifest.entry] }, joko: { extensionSurfaces: { schemaVersion: 1, extensions: [manifest] } } }));
      await fs.writeFile(path.join(source, manifest.entry), "export default function setup() {}\n");
      await fs.writeFile(path.join(source, runtime.html), "<!doctype html><title>Browser plugin</title>");
      await fs.writeFile(path.join(source, runtime.node.entry), "export {};\n");
      const discovered = await resources.discoverPackage({ backendId: "pi", scope: "managed", source: { kind: "local", path: source } });
      await resources.approve(discovered.id, discovered.discoveredRevision, "connection-owner");
      await resources.install(discovered.id);
      const resource = await resources.setEnabled(discovered.id, true);
      let plugin = catalog.reconcile([resource], []).entries.find(item => item.runtime?.browserExtension)!;
      const approve = (fields: string[]) => {
        plugin = catalog.beginSetup(plugin.id, plugin.revision);
        const attemptId = plugin.setup.attemptId!;
        for (const fieldId of fields) plugin = catalog.submitSetupInteraction({
          extensionId: plugin.id, attemptId, fieldId, value: true, expectedRevision: plugin.revision
        });
        plugin = catalog.completeSetup(plugin.id, attemptId, plugin.revision);
      };
      approve([BROWSER_PAGE_CONTROL_PERMISSION_ID]);
      await host.configure("");
      expect(host.plugins()).toEqual([]);
      expect(host.current()).toBeNull();
      await host.configure(null);
      approve([BROWSER_PAGE_CONTROL_PERMISSION_ID, EXTENSION_NODE_PERMISSION_ID]);
      const selected = host.plugins()[0]!;
      expect(selected.extensionId).toBe(plugin.id);
      await host.configure("f".repeat(64));
      expect(host.unavailableReason()).toBe("plugin-selection-required");
      expect(host.current()).toBeNull();
      const file = path.join(profile, "NativeMessagingHosts", name + ".json");
      if (occupied) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, JSON.stringify({ path: "other-host" }));
      }
      await host.configure(selected.key);
      if (occupied) {
        const first = host.conflict!;
        expect(first).toEqual({ reviewId: expect.any(String), hostName: name, pageControlKey: selected.key });
        expect(host.current()).toBeNull();
        await host.configure(selected.key);
        const second = host.conflict!;
        expect(second.reviewId).not.toBe(first.reviewId);
        await expect(host.takeOver(selected.key, first.reviewId, () => {})).rejects.toThrow("expired");
        expect(await fs.readFile(file, "utf8")).toBe(JSON.stringify({ path: "other-host" }));
        const replacement = JSON.stringify({ path: "other-host", allowed_origins: ["other"] });
        await fs.writeFile(file, replacement);
        await expect(host.takeOver(selected.key, second.reviewId, () => {})).rejects.toThrow("could not be switched");
        expect(await fs.readFile(file, "utf8")).toBe(replacement);
        const third = host.conflict!;
        await expect(host.takeOver(selected.key, third.reviewId, () => { throw new Error("revoked"); })).rejects.toThrow("revoked");
        expect(await fs.readFile(file, "utf8")).toBe(replacement);
        await host.takeOver(selected.key, third.reviewId, () => {});
        expect(host.conflict).toBeUndefined();
        await expect(host.takeOver(selected.key, third.reviewId, () => {})).rejects.toThrow("expired");
      }
      const control = host.current();
      expect(control?.pluginId).toBe(plugin.id);
      const bridge = control!.bridge;
      const installed = JSON.parse(await fs.readFile(file, "utf8")) as { path: string; allowed_origins: string[] };
      expect(installed.allowed_origins).toEqual(["chrome-extension://" + extensionId + "/"]);
      expect(await fs.readFile(installed.path, "utf8")).toBe("fixture-native-host");
      const connection = path.join(path.dirname(installed.path), "connections", bridge.listeningPort + ".json");
      const { token } = JSON.parse(await fs.readFile(connection, "utf8")) as { token: string };
      expect(await backend.call({ action: "status" })).toMatchObject({ data: { configured: true, connected: false } });
      onChange.mockClear();
      const live = await connectExtension(bridge, { extensionId, nativeToken: token, family: "edge" });
      expect(onChange).toHaveBeenCalledTimes(2);
      expect(await backend.call({ action: "status" })).toMatchObject({ data: { plugin: plugin.id, connected: true } });
      await fetch(`http://127.0.0.1:${bridge.listeningPort}/health`, { headers: live.headers() });
      expect(onChange).toHaveBeenCalledTimes(2);
      const list = bridge.act("tabs", { browser: live.clientId, limit: 1 }, { taskId: "linked" });
      const endpoint = `http://127.0.0.1:${bridge.listeningPort}`;
      const headers = live.headers({ "content-type": "application/json" });
      const poll = await fetch(endpoint + "/poll", { headers });
      expect(await poll.json()).toMatchObject({ job: { action: "tabs", taskId: "linked" } });
      const back = () => fetch(endpoint + "/open-task", { method: "POST", headers, body: JSON.stringify({ taskId: "linked" }) });
      expect((await back()).status).toBe(200);
      expect(openTask).toHaveBeenCalledExactlyOnceWith("linked", expect.any(Function));
      await backend.clearSessionMarks("linked");
      expect(await list).toMatchObject({ ok: false, error: "TASK_CLOSED" });
      expect((await back()).status).toBe(403);
      const hints = store.listSettingsByKeyPrefix("service", "orchestrator", "browser_launch_hint.v1.");
      expect(hints).toHaveLength(1);
      expect(JSON.stringify(hints[0]!.value)).not.toContain(token);
      expect(JSON.stringify(hints[0]!.value)).not.toContain(live.session);
      await host.configure(selected.key);
      expect(host.current()?.bridge).toBe(bridge);
      await host.configure(null);
      expect(host.current()).toBeNull();
      expect(bridge.listeningPort).toBe(0);
      await host.configure(selected.key);
      const next = host.current()!.bridge;
      expect(next).not.toBe(bridge);
      expect(next.preferredLaunchBrowser()).toBe("edge");
      expect(await backend.call({ action: "status" })).toMatchObject({ data: { configured: true, connected: false } });
      const stored = hints[0]!;
      store.setSetting("service", "orchestrator", stored.key, { ...stored.value as object, source: "another-approval" });
      await host.configure(null);
      await host.configure(selected.key);
      expect(host.current()!.bridge.preferredLaunchBrowser()).toBeUndefined();
      await catalog.revokeSetup(plugin.id, plugin.revision, () => {});
      expect(host.current()).toBeNull();
      await host.configure(selected.key);
      expect(await backend.call({ action: "status" })).toMatchObject({ data: { configured: false } });
      expect(bridge.listeningPort).toBe(0);
      await expect(fs.stat(connection)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await host.close(); await backend.dispose(); store.close(); }
  });

  it.each(["0.4.65", "0.4.76"])("routes UserBrowserBackend actions, tab aliases, inline uploads, and boot invalidation on %s", async installedVersion => {
    const extensionId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const nativeToken = crypto.randomBytes(32).toString("hex");
    const bridge = new BrowserExtensionBridge({
      hostId: "test-host",
      installedVersion,
      extensionIds: [extensionId],
      nativeToken,
      ports: [0]
    });
    bridges.push(bridge);
    await bridge.start();
    const port = await bridgePort(bridge);
    const ext = await connectExtension(bridge, { extensionId, nativeToken, installedVersion });

    // Create an upload fixture file inside an allowed upload root.
    const uploadRoot = await fs.mkdtemp(path.join(os.tmpdir(), "joko-ub-upload-"));
    tempDirs.push(uploadRoot);
    const sampleFile = path.join(uploadRoot, "report.txt");
    await fs.writeFile(sampleFile, "hello browser upload");

    const backend = new UserBrowserBackend({
      getPageControl: () => ({ bridge, pluginId: "user-browser", pluginName: "Joko Browser" }),
      uploadRoots: [uploadRoot],
      reconnectWaitMs: 250
    });

    // Helper worker that serves one extension poll/ack/result cycle.
    const serveOnce = async (handler: (job: { id: string; action: string; payload: Record<string, unknown> }) => Record<string, unknown>) => {
      const pollRes = await fetch(`http://127.0.0.1:${port}/poll`, { headers: ext.headers() });
      const { job } = (await pollRes.json()) as { job: { id: string; action: string; payload: Record<string, unknown> } | null };
      expect(job).not.toBeNull();
      await fetch(`http://127.0.0.1:${port}/ack`, {
        method: "POST",
        headers: ext.headers({ "content-type": "application/json" }),
        body: JSON.stringify({ id: job!.id })
      });
      const result = handler(job!);
      await fetch(`http://127.0.0.1:${port}/result`, {
        method: "POST",
        headers: ext.headers({ "content-type": "application/json" }),
        body: JSON.stringify({ id: job!.id, result })
      });
    };

    // 1. Status reports the connected extension capabilities.
    const status = await backend.call({ action: "status" });
    expect(status.ok).toBe(true);
    expect(status.data).toMatchObject({
      backend: "user-browser",
      connected: true,
      capabilities: expect.objectContaining({ screenshot: true, upload: true, evaluate: true })
    });

    // 2. Open creates a tab and assigns a stable alias/targetId.
    const openWorker = serveOnce((job) => {
      expect(job.action).toBe("open");
      expect(job.payload.url).toBe("https://example.com/form");
      return { ok: true, tabId: 42, url: "https://example.com/form", title: "Form Page" };
    });
    const opened = await backend.call({ action: "open", url: "https://example.com/form", label: "work" });
    await openWorker;
    expect(opened.ok).toBe(true);
    const targetId = opened.data?.targetId as string;
    expect(targetId).toBeTruthy();

    const scrollWorker = serveOnce(job => {
      expect(job.action).toBe("scroll");
      expect(job.payload).toMatchObject({ tabId: 42, direction: "down", pixels: 600, deltaX: 0, deltaY: 600 });
      return { ok: true };
    });
    const simple = await backend.call({ action: "act", targetId, request: { kind: "scroll" } });
    await scrollWorker;
    expect(simple).toMatchObject({ ok: true, data: { targetId, direction: "down", deltaY: 600 } });
    expect(simple.data).not.toHaveProperty("scrolled");
    const detailed = { action: "act", targetId, request: { kind: "scroll", selector: "#rows", deltaX: -120.3, deltaY: 8 } };
    if (installedVersion === "0.4.65") {
      expect(await backend.call(detailed)).toMatchObject({ ok: false, message: expect.stringContaining("0.4.76") });
    } else {
      const areaWorker = serveOnce(job => {
        expect(job.action).toBe("scroll");
        expect(job.payload).toMatchObject({ tabId: 42, selector: "#rows", direction: "left", pixels: 120, deltaX: -120, deltaY: 8 });
        return { ok: true, scroll: { x: -40, movedX: -40, movedY: 0, atLeft: true, atTop: 1, y: "2", text: "private" }, target: "element" };
      });
      const area = await backend.call(detailed);
      await areaWorker;
      expect(area).toMatchObject({ ok: true, data: { direction: "left", scrolled: true, target: "element" } });
      expect(area.data?.scroll).toEqual({ x: -40, movedX: -40, movedY: 0, atLeft: true });
    }

    if (installedVersion === "0.4.76") {
      expect(await backend.call({ action: "close", targetId, temporary: Symbol("different read") }))
        .toMatchObject({ ok: false, message: expect.stringContaining("temporary tab changed") });
      expect(await backend.call({ action: "read", targetId, timeoutMs: 40 }))
        .toMatchObject({ ok: false, data: { error: "BROWSER_TIMEOUT" } });
      const fallbackWorker = (async () => {
        await serveOnce(job => {
          expect(job.action).toBe("evaluate");
          expect(job.payload.tabId).toBe(42);
          return { ok: false, error: "EVAL_BLOCKED_BY_PAGE" };
        });
        await serveOnce(job => {
          expect(job.action).toBe("extract");
          expect(job.payload).toMatchObject({ selector: "#content", fields: { text: { selector: ":self" } } });
          return { ok: true, record: { text: "  Alpha    \n\n\nBeta  " }, truncated: true };
        });
      })();
      const pageText = await backend.call({ action: "read", targetId, pageText: { selector: "#content", offset: 7, maxChars: 4 } });
      await fallbackWorker;
      expect(pageText).toMatchObject({ ok: true, data: { targetId, result: { length: 11, text: "Beta", capped: true, found: true } } });

      const verifyOriginal = backend.capturePageReader(targetId)!;
      const verifyWorker = serveOnce(job => {
        expect(job.action).toBe("tabs");
        return { ok: true, tabs: [{ id: 42, url: "https://example.com/form" }] };
      });
      await expect(verifyOriginal()).resolves.toBeUndefined();
      await verifyWorker;
      for (const tab of [{ id: 42, redacted: true }, { id: 42, url: "https://example.com/changed" }, { id: 43, url: "https://example.com/form" }]) {
        const changed = serveOnce(() => ({ ok: true, tabs: [tab] }));
        await expect(verifyOriginal()).rejects.toThrow(/extension tab changed/);
        await changed;
      }

      const failedWorker = serveOnce(job => {
        expect(job.action).toBe("evaluate");
        return { ok: false, error: "POLICY_DENIED", message: "Reading is blocked", reason: "This profile cannot read here." };
      });
      const failure = await backend.call({ action: "read", targetId });
      await failedWorker;
      expect(failure).toMatchObject({ ok: false, data: { error: "POLICY_DENIED", reason: "This profile cannot read here." } });

      const extractWorker = serveOnce(job => {
        expect(job.action).toBe("extract");
        expect(job.payload).toMatchObject({ multiple: true, from: ".item", limit: 5,
          fields: { name: { selector: ":self" }, link: { selector: "a", attr: "href" } } });
        return { ok: true, records: [{ name: "One", link: "https://example.com/one" }] };
      });
      const extract = await backend.call({ action: "extract", targetId,
        extract: { from: ".item", multiple: true, limit: 5, fields: { name: ":scope", link: { type: "href", selector: "a" } } } });
      await extractWorker;
      expect(extract).toMatchObject({ ok: true, data: { count: 1, records: [{ name: "One", link: "https://example.com/one" }] } });

      const loginWorker = (async () => {
        await serveOnce(() => ({ ok: false, error: "EVAL_BLOCKED_BY_PAGE" }));
        await serveOnce(job => {
          expect(job.payload.fields).toEqual({ password: { selector: "input[type=password]", attr: "type" },
            code: { selector: 'input[autocomplete="one-time-code"]', attr: "autocomplete" } });
          return { ok: true, record: { password: "password", code: null } };
        });
      })();
      const probe = await backend.call({ action: "act", targetId, loginProbe: true, request: { kind: "evaluate", fn: "() => true" } });
      await loginWorker;
      expect(probe).toMatchObject({ ok: true, data: { result: { password: true, code: false } } });
      try {
        const lateWorker = serveOnce(() => {
          markSecretEntered("https://example.com/form");
          return { ok: true, result: { text: "private handoff data" } };
        });
        const late = await backend.call({ action: "read", targetId });
        await lateWorker;
        expect(late).toMatchObject({ ok: false, data: { error: "PRIVATE_INPUT" } });
        expect(JSON.stringify(late)).not.toContain("private handoff data");
        expect(await backend.call({ action: "extract", targetId, extract: { fields: { content: "#content" } } }))
          .toMatchObject({ ok: false, data: { error: "PRIVATE_INPUT" } });
      } finally { clearSecretPages(); }
    }

    // 3. Inline upload resolves the local file from uploadRoots and delivers base64 payload to the extension.
    const uploadWorker = serveOnce((job) => {
      expect(job.action).toBe("upload");
      expect(job.payload.tabId).toBe(42);
      const files = job.payload.files as Array<{ name: string; data: string }>;
      expect(files).toHaveLength(1);
      expect(files[0]!.name).toBe("report.txt");
      expect(Buffer.from(files[0]!.data, "base64").toString("utf8")).toBe("hello browser upload");
      return { ok: true, uploaded: ["report.txt"] };
    });
    const uploaded = await backend.call({
      action: "upload",
      targetId,
      paths: [sampleFile],
      inputRef: "e1"
    });
    await uploadWorker;
    expect(uploaded.ok).toBe(true);

    // 4. Rejects upload outside allowed uploadRoots without even dispatching a job.
    const outsideUpload = await backend.call({
      action: "upload",
      targetId,
      paths: [path.join(os.tmpdir(), "not-in-allowed-root.txt")],
      inputRef: "e1"
    });
    expect(outsideUpload.ok).toBe(false);

    // 5. Boot change invalidates cached tab aliases cleanly.
    const nextBoot = crypto.randomUUID();
    await fetch(`http://127.0.0.1:${port}/health`, {
      headers: ext.headers({ "x-joko-browser-boot": nextBoot })
    });
    const staleTabs = await backend.call({ action: "snapshot", targetId });
    expect(staleTabs.ok).toBe(false);
  });
});
