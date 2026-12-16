import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BROWSER_EXTENSION_WIRE_VERSION,
  BrowserExtensionBridge
} from "./bridge.js";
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
  }
): Promise<SimulatedExtension> {
  const port = await bridgePort(bridge);
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string; y: string };
  const publicKeyHeader = Buffer.from(
    JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, ext: true })
  ).toString("base64url");
  const clientId = crypto.randomUUID();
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
    "x-joko-browser-family": "chrome",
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

describe("BrowserExtensionBridge and UserBrowserBackend", () => {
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
    expect(onOpenTask).toHaveBeenCalledWith("task-123");

    const openDenied = await fetch(`http://127.0.0.1:${port}/open-task`, {
      method: "POST",
      headers: ext.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ taskId: "unseen-task" })
    });
    expect(openDenied.status).toBe(403);
  });

  it("routes UserBrowserBackend actions, tab aliases, inline uploads, and boot invalidation", async () => {
    const extensionId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const nativeToken = crypto.randomBytes(32).toString("hex");
    const bridge = new BrowserExtensionBridge({
      hostId: "test-host",
      installedVersion: "0.4.65",
      extensionIds: [extensionId],
      nativeToken,
      ports: [0]
    });
    bridges.push(bridge);
    await bridge.start();
    const port = await bridgePort(bridge);
    const ext = await connectExtension(bridge, { extensionId, nativeToken, installedVersion: "0.4.65" });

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

    // 1. Status reports parity capabilities for 0.4.65.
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
