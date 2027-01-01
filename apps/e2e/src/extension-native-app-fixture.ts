import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { toJsonString } from "@bufbuild/protobuf";
import { Code, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { buildTaskSettingsLink, DeviceKind, InteractionState, McpAppCardSchema, McpAppNativeOperation, McpAppNativeService, McpAppOperation, McpAppService,
  OperationState, PermissionDecisionKind, RunState } from "@joko/contracts";
import type { Page } from "playwright-core";
import { expect } from "vitest";
import { createE2eClients, type PairedClient } from "./connect-clients.js";
import { installLibraryExtension, writeLibraryPackageCatalog } from "./extension-library-system-fixture.js";
import { waitFor } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, resolvePermissionMutation, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { openPackagedPluginTask, pluginOperation } from "./packaged-extension-task.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture, startLocalProvider,
  type CapturedProviderRequest, type RealPiProviderResponder } from "./real-pi-fixture.js";

// (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))
const addition = new Uint8Array([0,97,115,109,1,0,0,0,1,7,1,96,2,127,127,1,127,3,2,1,0,7,7,1,3,97,100,100,0,0,10,9,1,7,0,32,0,32,1,106,11]);

const initialize = { id: 1, method: "ui/initialize", params: { appInfo: { name: "Measure", version: "1" },
  appCapabilities: { availableDisplayModes: ["inline"] }, protocolVersion: "2026-01-26" } };
const viewScript = `
const post = fields => parent.postMessage({ jsonrpc: "2.0", ...fields }, "*");
const answer = document.querySelector("output"), button = document.querySelector("button");
const settings = document.querySelector("#settings");
settings.onclick = () => post({ id: 2, method: "ui/open-link", params: { url: settings.dataset.url } });
let worker, features, count = 0;
async function measure(values) {
  if (!features?.worker || !features.wasm || features.version !== 1) throw Error("Features unavailable");
  const response = await fetch("./add.wasm", { cache: "no-store" });
  if (!response.ok || response.headers.get("content-type") !== "application/wasm") throw Error("Module unavailable");
  const module = await WebAssembly.compile(await response.arrayBuffer());
  const source = URL.createObjectURL(new Blob([
    "onmessage = ({ data }) => postMessage(new WebAssembly.Instance(data.module).exports.add(data.a, data.b));"
  ], { type: "text/javascript" }));
  try { worker = new Worker(source); } finally { URL.revokeObjectURL(source); }
  worker.onerror = () => { answer.textContent = "Worker failed"; };
  worker.onmessage = event => { answer.textContent = values.sessionId + " " + event.data; button.disabled = false; };
  button.onclick = () => {
    button.disabled = true;
    worker.postMessage({ module, a: values.left, b: values.right + count++ });
  };
  button.onclick();
}
addEventListener("message", event => {
  if (event.source !== parent || event.data?.jsonrpc !== "2.0") return;
  const message = event.data;
  if (message.id === 1 && message.result) {
    features = message.result.hostCapabilities?.experimental?.["joko/browser-features"];
    post({ method: "ui/notifications/initialized" });
  } else if (message.method === "ui/notifications/tool-result") {
    measure(message.params.structuredContent).catch(error => { answer.textContent = error.message; });
  } else if (message.method === "ui/resource-teardown") {
    worker?.terminate();
    post({ id: message.id, result: {} });
  }
});
post(${JSON.stringify(initialize)});
`;

async function installMeasurement(root: string, owner: PairedClient) {
  const catalogDirectory = join(root, "local-app-catalog");
  await writeLibraryPackageCatalog(catalogDirectory, { localApp: true });
  const dir = join(catalogDirectory, "packages", "library-surface");
  const server = (await owner.clients.connection.getServerInfo({})).server!;
  const link = buildTaskSettingsLink({ page: "import", deviceId: server.serverId });
  const runtime = join(dir, "runtime"), page = join(dir, "measure");
  await Promise.all([mkdir(runtime), mkdir(page)]);
  await Promise.all([
    writeFile(join(runtime, "index.html"), '<script defer src="tool.js"></script>'),
    writeFile(join(runtime, "tool.js"), 'joko.tools.register("measure", async ({ sessionId }) => ({ ok: true, result: { sessionId, left: 19, right: 23 } }));'),
    writeFile(join(page, "index.html"), '<!doctype html><meta charset="utf-8"><output>Loading</output><button disabled>Add one</button><button id="settings" data-url="' + link + '">Open import settings</button><script defer src="view.js"></script>'),
    writeFile(join(page, "view.js"), viewScript),
    writeFile(join(page, "add.wasm"), addition)
  ]);
  const { extensionId } = await installLibraryExtension({ catalogDirectory }, owner);
  return async () => {
    const current = (await owner.clients.extension.getExtension({ extensionId })).extension!;
    expect(current.enabled).toBe(true);
    await pluginOperation(owner, { case: "setExtensionEnabled", value: { extensionId, expectedRevision: current.revision, enabled: false } });
  };
}

const responder: RealPiProviderResponder = ({ request, requestNumber }) => {
  const tools = request.body["tools"] as { function?: { name?: string } }[] | undefined;
  const name = tools?.find(tool => tool.function?.name?.endsWith("__measure"))?.function?.name;
  return requestNumber === 1 && name ? { kind: "tool", name, arguments: {}, callId: "local-measure" }
    : { kind: "text", text: "Measurement received." };
};

async function measure(owner: PairedClient, sessionId: string, page?: Page) {
  const session = (await owner.clients.session.getSession({ sessionId })).session!;
  const { clients, connectionId } = owner;
  const runId = queueRunIdFrom(await submit(clients.operation, connectionId,
    sendInputMutation(sessionId, session.nativeBinding!.runtimeGeneration, "Open my local measurement")));
  const approval = await waitFor(async () => (await clients.interaction.listInteractions({ sessionId })).interactions
    .find(item => item.runId === runId && item.state === InteractionState.PENDING && item.request.case === "permission"),
  item => item !== undefined, "original local App tool approval", 25_000);
  if (approval?.request.case !== "permission") throw new Error("Missing local App approval.");
  expect(approval.request.value.allowedDecisions).toContain(PermissionDecisionKind.ALLOW_ONCE);
  const { interactionId, generation } = approval;
  if (page) {
    const once = page.locator(".decision-options .decision-option").filter({ has: page.getByText("Allow once", { exact: true }) });
    await once.click({ timeout: 15_000 });
  } else {
    const granted = await submit(clients.operation, connectionId,
      resolvePermissionMutation({ connectionId, interactionId, generation, decision: PermissionDecisionKind.ALLOW_ONCE }));
    expect(granted.state, granted.error?.message).toBe(OperationState.SUCCEEDED);
  }
  const resolved = await waitFor(() => clients.interaction.getInteraction({ interactionId }),
    item => item.interaction?.state === InteractionState.RESOLVED, "original App tool receipt");
  expect(resolved.interaction?.resolution?.decision).toMatchObject({ case: "permission", value: { decision: PermissionDecisionKind.ALLOW_ONCE } });
  const settled = await waitFor(() => owner.clients.run.getRun({ runId }),
    current => !!current.run && [RunState.SUCCEEDED, RunState.FAILED, RunState.CANCELLED, RunState.ABORTED].includes(current.run.state),
    "original plugin measurement", 45_000);
  expect(settled.run?.state, settled.run?.error?.message).toBe(RunState.SUCCEEDED);
  const { events } = await owner.clients.session.listSessionTimeline({ sessionId, limit: 100 });
  const cards = events.flatMap(({ payload }) => payload?.kind.case === "mcpAppChanged" && payload.kind.value.card ? [payload.kind.value.card] : []);
  expect(cards.some(card => card.pending && card.localOnly)).toBe(true);
  expect(new Set(cards.map(row => row.cardId)).size).toBe(1);
  const finished = cards.find(card => !card.pending);
  expect(finished).toMatchObject({ localOnly: true, sessionId, cancelled: false, isError: false });
  for (const card of cards) expect(toJsonString(McpAppCardSchema, card)).not.toMatch(/add\.wasm|<script|ui:\/\/measure|view\.js/u);
  return finished!.cardId;
}

function transport(origin: string, owner: PairedClient) {
  return createConnectTransport({ baseUrl: origin, httpVersion: "1.1",
    interceptors: [next => request => { request.header.set("authorization", "Bearer " + owner.authKey); return next(request); }] });
}

export async function verifyLocalAppService(externalBrowserExecutable: string) {
  const pi = await RealPiSystemFixture.start({ externalBrowserExecutable, enableInternalServer: true, providerResponder: responder, workspaceTrusted: true });
  try {
    const desktop = pi.application.connections.issueTrustedDesktopConnection({ desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(),
      defaultDeviceName: "Local Desktop", platform: "linux", appVersion: "0.1.0", desktopHostAuthKey: randomBytes(32).toString("base64url") });
    pi.application.connections.confirmTrustedDesktopConnection(desktop.connection.id, desktop.authKey);
    const owner = { authKey: desktop.authKey, connectionId: desktop.connection.id, deviceId: desktop.connection.deviceId,
      clients: createE2eClients(pi.baseUrl, desktop.authKey, 60_000) };
    const other = await pi.pair("Other Desktop", DeviceKind.DESKTOP);
    const disable = await installMeasurement(pi.rootDirectory, owner);
    const createTask = () => pluginOperation(owner, createSessionMutation({ targetId: "workspace-real-pi", backendId: "pi",
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, displayName: "Measurement" }).payload);
    const sessionId = sessionIdFrom(await createTask());
    const cardId = await measure(owner, sessionId);
    const view = { operation: McpAppOperation.OPEN, sessionId, cardId, uiOwnerId: randomUUID(), openId: randomUUID(),
      contextJson: JSON.stringify({ platform: "desktop" }) };
    const open = { operation: McpAppNativeOperation.OPEN, view, supportsPackageAssets: true };
    const local = transport(pi.baseUrl, owner);
    const native = createClient(McpAppNativeService, local);
    await expect(createClient(McpAppService, local).operate(view)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(createClient(McpAppNativeService, transport(pi.baseUrl, other)).operate(open)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    const another = sessionIdFrom(await createTask());
    await expect(native.operate({ ...open, view: { ...view, sessionId: another } })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    const { document } = await native.operate(open);
    expect(document?.packageEntry).toBe("index.html");
    expect(document?.csp).toContain("worker-src blob:");
    expect(document?.csp).toContain("'wasm-unsafe-eval'");
    expect(document?.csp).not.toContain("'unsafe-eval'");
    const channel = { ...view, viewId: document!.viewId };
    const send = (payload: object) => native.operate({ operation: McpAppNativeOperation.MESSAGE, view: channel,
      messageJson: JSON.stringify({ jsonrpc: "2.0", ...payload }) });
    let after = 0n;
    const receive = (condition: { id: number } | { method: string }) => waitFor(async () => {
      const { eventsJson } = await native.operate({ operation: McpAppNativeOperation.POLL, view: channel, after });
      const events: { seq: number; message?: { id?: number; method?: string } }[] = JSON.parse(eventsJson);
      if (events.length) after = BigInt(events.at(-1)!.seq);
      return events.find(({ message }) => "id" in condition ? message?.id === condition.id : message?.method === condition.method)?.message;
    }, item => item !== undefined, "original local App handshake", 15_000);
    await send(initialize);
    expect(await receive({ id: 1 })).toMatchObject({ result: { hostCapabilities: {
      experimental: { "joko/browser-features": { version: 1, worker: true, wasm: true } }
    } } });
    await send({ method: "ui/notifications/initialized" });
    expect(await receive({ method: "ui/notifications/tool-result" })).toMatchObject({
      params: { structuredContent: { sessionId, left: 19, right: 23 } }
    });
    const url = buildTaskSettingsLink({ page: "import", deviceId: pi.application.serverId });
    await send({ id: 8, method: "ui/open-link", params: { url } });
    const action = await waitFor(async () => {
      const { eventsJson } = await native.operate({ operation: McpAppNativeOperation.POLL, view: channel, after });
      const events: { seq: number; openLink?: { id: string; url: string } }[] = JSON.parse(eventsJson);
      if (events.length) after = BigInt(events.at(-1)!.seq);
      return events.find(event => event.openLink)?.openLink;
    }, item => !!item, "the original plugin link", 8000);
    expect(action?.url).toBe(url);
    const claim = { operation: McpAppNativeOperation.AUTHORIZE_LINK, view: channel, linkId: action!.id, url };
    await expect(native.operate({ ...claim, url: url + "x" })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await native.operate(claim)).linkValidForMs).toBeGreaterThan(0);
    await expect(native.operate(claim)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await native.operate({ operation: McpAppNativeOperation.LINK_RESULT, view: channel, linkId: action!.id, success: true });
    expect(await receive({ id: 8 })).toMatchObject({ result: {} });
    const read = (assetPath: string, uiOwnerId = view.uiOwnerId) => native.operate({ operation: McpAppNativeOperation.READ_ASSET,
      view: { ...view, viewId: document!.viewId, uiOwnerId }, assetPath });
    const module = await read("add.wasm");
    expect(module.assetMimeType).toBe("application/wasm");
    expect(module.asset).toEqual(addition);
    expect(Buffer.from((await read("view.js")).asset).toString("utf8")).toBe(viewScript);
    await expect(read("add.wasm", randomUUID())).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(read("../runtime/tool.js")).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await disable();
    await expect(read("add.wasm")).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(send({ id: 2, method: "tools/list", params: {} })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(native.operate({ ...open, view: { ...view, openId: randomUUID() } })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(pi.providerRequests).toHaveLength(2);
  } finally { await pi.close(); }
}

export async function verifyPackagedLocalApp(profile: string, page: Page, owner: PairedClient) {
  const disable = await installMeasurement(profile, owner);
  // The mounted composer can request a prediction from the same endpoint
  // after the tool settles. Isolate the App turn in this temporary profile.
  await pluginOperation(owner, { case: "updatePromptRecommendationSettings", value: { patch: { enabled: false } } });
  const requests: CapturedProviderRequest[] = [];
  const server = await startLocalProvider(requests, undefined, undefined, [], responder);
  try {
    const endpoint = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1";
    const sessionId = await openPackagedPluginTask(page, owner, endpoint, "Local measurement");
    await measure(owner, sessionId, page);
    const verifyRequests = () => {
      const last = requests.map(request => (request.body["messages"] as Array<{ role: string; tool_call_id?: string }>).at(-1));
      expect(requests, JSON.stringify(last.map(message => message?.role))).toHaveLength(2);
      expect(last).toMatchObject([{ role: "user" }, { role: "tool", tool_call_id: "local-measure" }]);
    };
    verifyRequests();
    const outer = page.locator(".mcp-app-card__frame");
    const inner = page.frameLocator(".mcp-app-card__frame").frameLocator("iframe");
    const output = inner.locator("output");
    const read = (value: number) => waitFor(() => output.textContent({ timeout: 15_000 }),
      text => text === sessionId + " " + value, "original worker calculation", 20_000);
    const verifySurface = async () => {
      await read(42);
      const surface = await outer.getAttribute("src");
      expect(surface).toMatch(/^joko-mcp-app:\/\/[a-f0-9-]+\/sandbox$/u);
      const host = new URL(surface!).hostname;
      expect(await output.evaluate(element => element.ownerDocument.location.href))
        .toBe(`joko-mcp-app://${host}-view/assets/index.html`);
      return surface;
    };
    const surface = await verifySurface();
    await inner.getByRole("button", { name: "Add one" }).click();
    await read(43);
    const leave = async () => {
      await page.evaluate(() => { location.hash = "/settings/import"; });
      await outer.waitFor({ state: "detached" });
    };
    const reopen = async () => {
      await page.evaluate(id => { location.hash = "/tasks/" + encodeURIComponent(id); }, sessionId);
      await page.locator('.timeline[data-timeline-session-id="' + sessionId + '"]').waitFor();
    };
    await inner.getByRole("button", { name: "Open import settings" }).click();
    await page.waitForURL(url => url.hash === "#/settings/import");
    await outer.waitFor({ state: "detached" });
    await reopen();
    expect(await verifySurface()).not.toBe(surface);
    verifyRequests();
    await disable();
    await leave();
    await reopen();
    await page.locator(".mcp-app-card [role=alert]").waitFor({ timeout: 30_000 });
    expect(await outer.count()).toBe(0);
    verifyRequests();
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close(error => error ? reject(error) : resolve());
    });
  }
}
