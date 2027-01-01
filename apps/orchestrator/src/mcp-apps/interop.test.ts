import { createServer, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { App } from "@modelcontextprotocol/ext-apps";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ListToolsResultSchema, ReadResourceRequestSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, expect, it, vi } from "vitest";
import { AppConnection } from "./connection.js";
import type { PluginAppConfig } from "./plugin.js";
import { PluginViewRetention } from "../plugin-view-retention.js";
import { launchExtensionBrowser } from "../extension-browser.js";
import { McpAppsHost } from "./host.js";
import { SdkMcpClientFactory } from "../mcp-router.js";
import type { McpAppMessageGuard } from "./message.js";
import type { McpAppRecord } from "./types.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

class ViewTransport implements Transport {
  readonly links: { id: string; url: string }[] = [];
  onmessage?: Transport["onmessage"];
  onerror?: Transport["onerror"];
  onclose?: Transport["onclose"];
  #closed = false;
  #after = 0;
  constructor(readonly host: McpAppsHost, readonly viewId: string, readonly caller = "viewer", readonly sessionId = "task") {}
  async start(): Promise<void> { void this.#poll(); }
  async send(message: JSONRPCMessage): Promise<void> { await this.host.dispatch(this.caller, this.sessionId, this.viewId, message); }
  async close(): Promise<void> { this.#closed = true; this.onclose?.(); }
  async #poll(): Promise<void> {
    while (!this.#closed) {
      try {
        const events = await this.host.poll(this.caller, this.sessionId, this.viewId, this.#after);
        for (const event of events) {
          this.#after = event.seq;
          if (!this.#closed && event.openLink) this.links.push(event.openLink);
          if (!this.#closed && event.message !== undefined) this.onmessage?.(event.message);
        }
      } catch (error) { if (!this.#closed) { this.onerror?.(error as Error); this.#closed = true; this.onclose?.(); } return; }
    }
  }
}

async function fixture(shared = false) {
  const connections = new Map<string, { transport: SSEServerTransport; protocol: Server }>();
  const responses = new Set<ServerResponse>();
  const called: string[] = [];
  const tools = [
    { name: "form", title: "Example form", inputSchema: { type: "object" as const }, _meta: { ui: { resourceUri: "ui://example/form" } } },
    { name: "app_only", inputSchema: { type: "object" as const }, _meta: { ui: { visibility: ["app"] } } },
    { name: "model_only", inputSchema: { type: "object" as const }, _meta: { ui: { visibility: ["model"] } } }
  ];
  const http = createServer((request, response) => {
    responses.add(response); response.on("close", () => responses.delete(response));
    if (request.method === "GET" && request.url === "/events") {
      let callCount = 0;
      const protocol = new Server({ name: "independent-server", version: "1" }, { capabilities: { tools: {}, resources: {} } });
      protocol.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
      protocol.setRequestHandler(ReadResourceRequestSchema, async request => ({ contents: [{ uri: request.params.uri,
        mimeType: "text/html;profile=mcp-app", text: `<!doctype html><title>Example form</title><div data-call-count="${callCount}"></div>`, _meta: { ui: { prefersBorder: false } } }] }));
      protocol.setRequestHandler(CallToolRequestSchema, async request => { callCount++; called.push(request.params.name); return {
        content: [{ type: "text", text: request.params.name }], _meta: { privateView: true }
      }; });
      const transport = new SSEServerTransport("/messages", response);
      connections.set(transport.sessionId, { transport, protocol });
      void protocol.connect(transport).catch(() => response.end());
    } else if (request.method === "POST") {
      const id = new URL(request.url ?? "", "http://localhost").searchParams.get("sessionId");
      const connection = id === null ? undefined : connections.get(id);
      if (connection === undefined) { response.writeHead(404).end(); return; }
      void connection.transport.handlePostMessage(request, response).catch(() => response.end());
    } else response.writeHead(404).end();
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  if (address === null || typeof address === "string") throw new Error("Missing fixture address");
  cleanup.push(async () => {
    await Promise.allSettled([...connections.values()].map(connection => connection.protocol.close()));
    for (const response of responses) response.end();
    http.closeAllConnections(); await new Promise<void>(resolve => http.close(() => resolve()));
  });
  const config = { id: "server", url: `http://127.0.0.1:${address.port}/events`, transport: "sse" as const };
  const model = shared ? await new SdkMcpClientFactory().connect({ config: { id: "server", displayName: "Example", transport: "sse", endpoint: config.url,
    enabled: true, credentialBindings: [] }, generation: 1, credentials: {}, onClose: () => {}, onError: () => {} }) : undefined;
  if (model) { cleanup.push(() => model.close()); await model.callTool("form", {}); }
  const authorizeTool = vi.fn(async (_sessionId: string, _serverId: string, _tool: unknown, _args: unknown, _signal: AbortSignal) => {});
  let messageGuard: McpAppMessageGuard | undefined;
  const sendMessage = vi.fn(async (_sessionId: string, _record: McpAppRecord, _content: unknown[], guard: McpAppMessageGuard) => {
    await guard(); messageGuard = guard;
  });
  let allowed = true;
  let record: McpAppRecord;
  const unavailable = new Set<string>();
  const configurations = new Map([[config.id, config]]);
  const cards = new Map<string, McpAppRecord>();
  const host = new McpAppsHost({ owner: () => owner, config: serverId => {
    if (unavailable.has(serverId)) throw new Error("MCP header credential is unavailable");
    return configurations.get(serverId);
  }, readCard: async (sessionId, cardId) => {
    const found = cardId === "card" ? record : cards.get(cardId);
    if (!allowed || sessionId !== "task" || !found) throw new Error("MCP_APP_CARD_UNAVAILABLE");
    return found;
  }, writeCard: async (_sessionId, cardId, next) => {
    if (!allowed) throw new Error("MCP_APP_CARD_UNAVAILABLE");
    if (cardId === "card") record = next; else cards.set(cardId, next);
  },
    authorizeTool, sendMessage });
  const owner = {};
  record = { version: 1, serverId: config.id, serverRevision: host.serverRevision(config), tool: tools[0]!,
    resourceUri: "ui://example/form", arguments: { input: "Whole input" }, connectionId: host.registerConnection(model?.appConnection ?? new AppConnection(config)) };
  cleanup.push(() => host.reset());
  const document = await host.open("viewer", "task", "card", { platform: "desktop", theme: "dark", locale: "zh-CN" });
  const inputs = vi.fn(), results = vi.fn(), app = new App({ name: "independent-view", version: "1" }, { availableDisplayModes: ["inline", "fullscreen"] }, { autoResize: false });
  app.ontoolinput = inputs; app.ontoolresult = results; app.onteardown = async () => ({});
  const transport = new ViewTransport(host, document.viewId);
  cleanup.push(async () => { await transport.close(); await app.close(); });
  await app.connect(transport);
  await vi.waitFor(() => expect(inputs).toHaveBeenCalledWith({ arguments: { input: "Whole input" } }));
  return { app, host, inputs, results, document, links: transport.links, authorizeTool, called, sendMessage, model,
    complete: async () => host.updateResult("task", "card", { ...record, result: {
      content: [{ type: "text", text: "Public result" }], structuredContent: { value: 7 }, _meta: { privateView: true } } }),
    revoke: () => { allowed = false; }, messageGuard: () => messageGuard,
    configurationUnavailable: (serverId: string) => unavailable.add(serverId),
    addServer: (id: string) => {
      const next = { ...config, id };
      configurations.set(id, next);
      cards.set(id, { ...record, serverId: id, serverRevision: host.serverRevision(next), connectionId: host.registerConnection(new AppConnection(next)) });
    } };
}

it("requires a fresh exact view grant for each task, settings or group navigation through the SDK", async () => {
  const { host, config, replace } = pluginFixture();
  const caller = "window:desktop:original";
  const document = await host.open(caller, "task", "card", {}, "open-package", true);
  const app = new App({ name: "chart", version: "1" }, {}, { autoResize: false });
  const transport = new ViewTransport(host, document.viewId, caller);
  cleanup.push(async () => { await transport.close(); await app.close(); });
  await app.connect(transport);
  const links = transport.links;
  for (const url of ["joko://task/target?message=reply&server=computer", "joko://settings-link/providers?device=computer",
    "joko://partner-group/network%3Ajoin%3Aroom?server=computer&message=reply&sequence=17&thread=root", "https://example.org/help"]) {
    const pending = app.openLink({ url });
    await vi.waitFor(() => expect(links).toHaveLength(1));
    const link = links.shift()!;
    expect(link.url).toBe(url);
    const claim = (value: string) => host.authorizeLink(caller, "task", document.viewId, link.id, value);
    await expect(claim(url + "x")).rejects.toThrow("MCP_APP_INVALID_LINK");
    await expect(host.authorizeLink("other", "task", document.viewId, link.id, url)).rejects.toThrow();
    await expect(claim(url)).resolves.toMatchObject({ authorized: true, validForMs: expect.any(Number) });
    await expect(claim(url)).rejects.toThrow("MCP_APP_LINK_ALREADY_AUTHORIZED");
    host.linkResult(caller, "task", document.viewId, link.id, true);
    await expect(pending).resolves.toBeDefined();
    await expect(claim(url)).rejects.toThrow("MCP_APP_LINK_UNAVAILABLE");
  }
  for (const url of ["joko://app/#/settings", "joko://task/other?profile=secret", "joko://task/other?event=one",
    "joko://task/other?server=1&server=2", "joko://task/a?message=%FF", "joko://task/a?message=one#fragment",
    "joko://settings-link/providers?device=node&action=save", "joko://partner-group/network%3Ajoin%3Aroom?server=node&message=x&sequence=1&thread=x"]) {
    await expect(app.openLink({ url })).rejects.toThrow("MCP_APP_INVALID_LINK");
  }
  expect(links).toHaveLength(0);
  const url = "joko://task/another";
  const failed = app.openLink({ url }).catch(error => error);
  await vi.waitFor(() => expect(links).toHaveLength(1));
  replace({ ...config, revision: "replaced" });
  await expect(host.authorizeLink(caller, "task", document.viewId, links[0]!.id, url)).rejects.toThrow("MCP_APP_SERVER_CHANGED");
  expect(() => host.linkResult(caller, "task", document.viewId, links[0]!.id, true)).toThrow("MCP_APP_SERVER_CHANGED");
  await app.close();
  expect(await failed).toBeInstanceOf(Error);
});

it("denies public app navigation to an ordinary MCP server with an open view", async () => {
  const { app, links } = await fixture();
  for (const url of ["joko://task/target", "joko://settings-link/providers?device=node",
    "joko://partner-group/network%3Ajoin%3Aroom?server=node&message=reply&sequence=17&thread=root"]) {
    await expect(app.openLink({ url })).rejects.toThrow("MCP_APP_INVALID_LINK");
  }
  expect(links).toHaveLength(0);
});

it("keeps healthy Apps available when a different server loses its configured credentials", async () => {
  const f = await fixture();
  f.addServer("healthy");
  f.configurationUnavailable("server");
  const healthy = await f.host.open("viewer", "task", "healthy", {});
  expect(healthy.viewId).not.toBe(f.document.viewId);
  await expect(f.host.poll("viewer", "task", f.document.viewId, 0)).rejects.toThrow("MCP_APP_VIEW_UNAVAILABLE");
  f.configurationUnavailable("healthy");
  await expect(f.host.teardown("viewer", "task", healthy.viewId)).resolves.toBeUndefined();
});

it("keeps the model tool and App resource on the same upstream MCP session", async () => {
  const f = await fixture(true);
  expect(f.document.html).toContain('data-call-count="1"');
  await f.app.callServerTool({ name: "app_only", arguments: {} });
  const resource = await f.model!.readResource("ui://example/form", new AbortController().signal);
  expect(resource.contents[0]).toMatchObject({ text: expect.stringContaining('data-call-count="2"') });
  expect(f.called).toEqual(["form", "app_only"]);
});

it("reopens a stdio App on its configured process without replaying the tool or closing the process", async () => {
  const uri = "ui://stdio/app";
  const program = `
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js';
const server = new Server({name:'stdio-fixture',version:'1'}, {capabilities:{tools:{},resources:{}}});
const uri = ${JSON.stringify(uri)};
let calls = 0;
server.setRequestHandler(ListToolsRequestSchema, async () => ({tools:[
  {name:'form',inputSchema:{type:'object'},_meta:{ui:{resourceUri:uri}}},
  {name:'ordinary',inputSchema:{type:'object'}}
]}));
server.setRequestHandler(CallToolRequestSchema, async ({params}) => ({content:[{type:'text',text:params.name+':'+(++calls)}]}));
server.setRequestHandler(ReadResourceRequestSchema, async () => ({contents:[{uri,mimeType:'text/html;profile=mcp-app',
  text:'<!doctype html><title>Original process</title><div data-count="'+calls+'"></div>'}]}));
await server.connect(new StdioServerTransport());`;
  const runtime = await new SdkMcpClientFactory().connect({ config: { id: "stdio-app", displayName: "Stdio App", enabled: true,
    transport: "stdio", command: process.execPath, args: ["--input-type=module", "--eval", program],
    cwd: fileURLToPath(new URL("../..", import.meta.url)), credentialBindings: [] }, generation: 3,
    credentials: {}, onClose() {}, onError() {} });
  cleanup.push(() => runtime.close());
  const connection = runtime.appConnection;
  expect(connection?.config.transport).toBe("stdio");
  if (!connection || connection.config.transport !== "stdio") throw new Error("Missing original stdio App connection");
  const config = connection.config, owner = {};
  let current = config, record: McpAppRecord;
  const host = new McpAppsHost({ owner: () => owner, config: () => current,
    readCard: async () => record, writeCard: async (_session, _id, next) => { record = next; },
    authorizeTool: async () => {}, sendMessage: async () => {} });
  cleanup.push(() => host.reset());
  const tool = (await connection.tools()).find(item => item.name === "form")!;
  const result = await runtime.callTool(tool.name, {});
  expect(result.content).toEqual([{ type: "text", text: "form:1" }]);
  record = { version: 1, serverId: config.id, serverRevision: host.serverRevision(config), resourceUri: uri,
    tool, arguments: {}, result: { ...result, content: [...result.content] }, connectionId: "previous-host-connection" };

  const first = await host.open("viewer", "task", "card", {});
  expect(first.html).toContain('data-count="1"');
  await host.teardown("viewer", "task", first.viewId);
  expect(connection.isClosed).toBe(false);
  expect((await runtime.callTool("ordinary", {})).content).toEqual([{ type: "text", text: "ordinary:2" }]);
  const second = await host.open("viewer", "task", "card", {});
  expect(second.html).toContain('data-count="2"');
  current = { ...config, runtimeGeneration: 4 };
  await expect(host.poll("viewer", "task", second.viewId, 0)).rejects.toThrow("MCP_APP_SERVER_CHANGED");
});

function pluginFixture(retention?: PluginViewRetention) {
  const uri = "ui://plugin/chart";
  const owner = {}, authorizeTool = vi.fn(async () => {});
  const read = vi.fn(async () => "<h1>Original chart</h1>");
  const call = vi.fn(async () => ({ content: [{ type: "text", text: "saved" }] }));
  const config: PluginAppConfig = { id: "extension-test-runtime", transport: "plugin", revision: "original",
    tools: [
      { name: "chart", inputSchema: { type: "object" }, _meta: { ui: { resourceUri: uri } } },
      { name: "save", inputSchema: { type: "object", properties: { value: { type: "number" } }, required: ["value"] },
        _meta: { ui: { visibility: ["app"] } } },
      { name: "private", inputSchema: { type: "object" }, _meta: { ui: { visibility: ["model"] } } }
    ], pages: [{ uri, file: "ui/chart/index.html", assetRoot: "ui", prefersBorder: false, initialHeight: 800, hostFullscreenButton: false }], assertCredentialsCurrent() {}, read, call };
  const asset = vi.fn(async (): Promise<{ body: Buffer; mimeType: string }> => ({ body: Buffer.from("body{}"), mimeType: "text/css" }));
  config.readAsset = asset;
  let current = config, record: McpAppRecord;
  const host = new McpAppsHost({ retention, owner: () => owner, config: (id, session) => id === config.id && session === "task" ? current : undefined,
    readCard: async () => record, writeCard: async () => {}, authorizeTool, sendMessage: async () => {} });
  cleanup.push(() => host.reset());
  record = { version: 1, serverId: config.id, serverRevision: host.serverRevision(config), resourceUri: uri,
    tool: config.tools[0]!, arguments: { id: 8 }, result: { content: [{ type: "text", text: "current" }] } };
  return { host, read, call, authorizeTool, asset, uri, config, replace: (replacement: PluginAppConfig) => { current = replacement; } };
}

it("keeps local pages and their browser features on the authorized desktop even when another caller claims a native window", async () => {
  const { host, config, read, replace, asset } = pluginFixture();
  const local = { ...config.pages[0]!, localOnly: true, browserFeatures: ["worker", "wasm"] as const };
  replace({ ...config, pages: [local] });
  for (const caller of ["device:phone", "window:desktop:remote", "viewer"]) {
    await expect(host.open(caller, "task", "card", { platform: "desktop" }, "open", true))
      .rejects.toThrow("MCP_APP_LOCAL_ONLY");
  }
  expect(read).not.toHaveBeenCalled();
  let active = true;
  const caller = "window:desktop:original";
  const doc = await host.open(caller, "task", "card", {}, "open", true, () => active);
  expect(doc.csp).toContain("worker-src blob:");
  expect(doc.csp).toContain("'wasm-unsafe-eval'");
  expect(doc.csp).not.toContain("'unsafe-eval'");
  expect(read).toHaveBeenCalledTimes(1);
  const app = new App({ name: "chart", version: "1" }, {}, { autoResize: false });
  const transport = new ViewTransport(host, doc.viewId, caller);
  cleanup.push(async () => { await transport.close(); await app.close(); });
  await app.connect(transport);
  expect(app.getHostCapabilities()?.experimental).toMatchObject({ "joko/browser-features": { version: 1, worker: true, wasm: true } });
  await transport.close();
  active = false;
  await expect(host.readAsset(caller, "task", doc.viewId, "theme.css", new AbortController().signal))
    .rejects.toThrow("MCP_APP_LOCAL_ONLY");
  expect(asset).not.toHaveBeenCalled();
  await expect(host.assertViewAuthorized(caller, "task", doc.viewId)).rejects.toThrow("MCP_APP_LOCAL_ONLY");
});

it("checks private resource reads independently of the visible plugin page and denies a late response", async () => {
  const { host, config, uri, read, replace } = pluginFixture();
  const secret = "ui://plugin/local";
  replace({ ...config, pages: [{ ...config.pages[0]!, browserFeatures: ["worker"] },
    { uri: secret, file: "ui/private.html", localOnly: true }] });
  for (const local of [false, true]) {
    const caller = local ? "window:home:" : "window:other:";
    const active = local;
    const doc = await host.open(caller, "task", "card", {}, "open", true, () => active);
    expect(doc.csp).toContain(local ? "worker-src blob:" : "worker-src 'none'");
    expect(doc.csp).not.toContain("wasm-unsafe-eval");
    const app = new App({ name: "chart", version: "1" }, {}, { autoResize: false });
    const transport = new ViewTransport(host, doc.viewId, caller);
    cleanup.push(async () => { await transport.close(); await app.close(); });
    await app.connect(transport);
    if (!local) expect(app.getHostCapabilities()?.experimental?.["joko/browser-features"]).toBeUndefined();
    const resources = await app.listServerResources({});
    expect(resources.resources.map(resource => resource.uri)).toEqual(local ? [uri, secret] : [uri]);
    read.mockClear();
    if (!local) {
      await expect(app.readServerResource({ uri: secret })).rejects.toThrow("MCP_APP_LOCAL_ONLY");
      expect(read).not.toHaveBeenCalled();
    } else {
      await expect(app.readServerResource({ uri: secret })).resolves.toMatchObject({ contents: [{ uri: secret }] });
    }
    await transport.close();
  }
  let active = true;
  read.mockImplementationOnce(async () => { active = false; return "<h1>Retired</h1>"; });
  await expect(host.open("window:home:pending", "task", "card", {}, "pending", true, () => active))
    .rejects.toThrow("MCP_APP_LOCAL_ONLY");
});

it("withholds a local resource completed after revocation while leaving ordinary pages readable", async () => {
  const { host, config, uri, read, replace } = pluginFixture();
  const secret = "ui://plugin/local";
  replace({ ...config, pages: [...config.pages, { uri: secret, file: "ui/private.html", localOnly: true }] });
  let active = true;
  const caller = "window:desktop:original";
  const doc = await host.open(caller, "task", "card", {}, "open", true, () => active);
  const app = new App({ name: "chart", version: "1" }, {}, { autoResize: false });
  const transport = new ViewTransport(host, doc.viewId, caller);
  cleanup.push(async () => { await transport.close(); await app.close(); });
  await app.connect(transport);
  read.mockImplementationOnce(async () => { active = false; return "<h1>Private data</h1>"; });
  await expect(app.readServerResource({ uri: secret })).rejects.toThrow("MCP_APP_LOCAL_ONLY");
  await expect(app.readServerResource({ uri })).resolves.toMatchObject({ contents: [{ uri, text: "<h1>Original chart</h1>" }] });
  expect((await app.listServerResources({})).resources.map(item => item.uri)).toEqual([uri]);
});

it.skipIf(!process.env.JOKO_BROWSER_EXECUTABLE)("enforces per-page worker and WebAssembly grants inside an isolated browser frame", async () => {
  const { host, config, read, replace } = pluginFixture();
  const script = `<body><script>
    (async () => {
      let wasm = false;
      try {
        await WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0]));
        wasm = true;
      } catch {}
      const source = URL.createObjectURL(new Blob(['postMessage("ready")'], { type: "text/javascript" }));
      const worker = await new Promise(resolve => {
        try {
          const instance = new Worker(source);
          instance.onmessage = event => { instance.terminate(); resolve(event.data === "ready"); };
          instance.onerror = () => { instance.terminate(); resolve(false); };
        } catch { resolve(false); }
      });
      URL.revokeObjectURL(source);
      document.body.dataset.result = JSON.stringify({ worker, wasm, origin: self.origin });
    })();
  </script></body>`;
  read.mockResolvedValue(script);
  const browser = await launchExtensionBrowser(process.env.JOKO_BROWSER_EXECUTABLE!);
  try {
    for (const [features, local] of [
      [["worker", "wasm"], false], [["worker"], true], [["wasm"], true], [["worker", "wasm"], true]
    ] as const) {
      replace({ ...config, pages: [{ ...config.pages[0]!, browserFeatures: features }] });
      const caller = "window:desktop:policy";
      const document = await host.open(caller, "task", "card", {}, "open", true, () => local);
      const page = await browser.newPage();
      const url = "https://app.example.test/view";
      await page.route(url, route => route.fulfill({ contentType: "text/html", body: document.html,
        headers: { "content-security-policy": document.csp } }));
      await page.setContent('<iframe sandbox="allow-scripts" src="' + url + '"></iframe>');
      const result = await page.frameLocator("iframe").locator("body[data-result]").getAttribute("data-result", { timeout: 5000 });
      expect(JSON.parse(result!)).toEqual({ worker: local && features.some(f => f === "worker"),
        wasm: local && features.some(f => f === "wasm"), origin: "null" });
      await page.close();
      await host.teardown(caller, "task", document.viewId);
    }
  } finally { await browser.close(); }
}, 30_000);

it("suspends a live plugin card in the background without replaying hidden work on return", async () => {
  const { host, call, asset, replace, config } = pluginFixture();
  const caller = "window:desktop:original";
  const doc = await host.open(caller, "task", "card", {}, "open-package", true);
  expect(doc.backgroundRetention).toBe(true);
  const suspend = () => host.setSuspended(caller, "task", doc.viewId, true, { windowHidden: true, offscreenAgeMs: 0 });
  await expect(suspend()).rejects.toThrow("MCP_APP_VIEW_UNAVAILABLE");
  const app = new App({ name: "chart", version: "1" }, {}, { autoResize: false });
  const transport = new ViewTransport(host, doc.viewId, caller);
  cleanup.push(async () => { await transport.close(); await app.close(); });
  await app.connect(transport);
  await expect.poll(() => app.getHostContext()?.["cindy/host-controls"]).toBeDefined();
  let complete!: (value: { body: Buffer; mimeType: string }) => void;
  asset.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
  const staleAsset = host.readAsset(caller, "task", doc.viewId, "theme.css", new AbortController().signal);
  await vi.waitFor(() => expect(asset).toHaveBeenCalledOnce());
  await suspend();
  await expect(host.readAsset(caller, "task", doc.viewId, "theme.css", new AbortController().signal))
    .rejects.toThrow("MCP_APP_RESOURCE_UNAVAILABLE");
  expect(asset).toHaveBeenCalledOnce();
  const denied = expect(app.callServerTool({ name: "save", arguments: { value: 4 } })).rejects.toThrow("MCP_APP_VIEW_UNAVAILABLE");
  await new Promise(resolve => setImmediate(resolve));
  expect(call).not.toHaveBeenCalled();
  await expect(host.setSuspended("window:desktop:other", "task", doc.viewId, false)).rejects.toThrow("MCP_APP_VIEW_UNAVAILABLE");
  await host.setSuspended(caller, "task", doc.viewId, false);
  await denied;
  complete({ body: Buffer.from("stale"), mimeType: "text/css" });
  await expect(staleAsset).rejects.toThrow("MCP_APP_RESOURCE_UNAVAILABLE");
  expect((await host.readAsset(caller, "task", doc.viewId, "theme.css", new AbortController().signal)).body.toString()).toBe("body{}");
  expect(call).not.toHaveBeenCalled();
  await app.callServerTool({ name: "save", arguments: { value: 5 } });
  expect(call).toHaveBeenCalledExactlyOnceWith("save", { value: 5 }, expect.any(AbortSignal));
  await suspend();
  replace({ ...config, revision: "replaced" });
  await expect(host.setSuspended(caller, "task", doc.viewId, false)).rejects.toThrow("MCP_APP_SERVER_CHANGED");
});

it("shares two background slots with plugin pages and releases a resumed card's slot", async () => {
  const retention = new PluginViewRetention(), { host } = pluginFixture(retention);
  const first = { since: 1, lastInteraction: 0, close: vi.fn() };
  const page = { since: 2, lastInteraction: 1, close: vi.fn() };
  retention.retain(first);
  retention.retain(page);
  const caller = "window:desktop:original";
  const doc = await host.open(caller, "task", "card", {});
  await host.setSuspended(caller, "task", doc.viewId, true,
    { windowHidden: false, offscreenAgeMs: 0, interactionAgeMs: 50 });
  expect(first.close).toHaveBeenCalledOnce();
  expect(page.close).not.toHaveBeenCalled();
  await host.setSuspended(caller, "task", doc.viewId, false);
  expect(retention.retain(first)).toBeUndefined();
  await host.assertViewAuthorized(caller, "task", doc.viewId);
});

it("limits retained plugin cards across windows and expires the original offscreen deadline without client teardown", async () => {
  const { host } = pluginFixture();
  const open = async (label: string) => {
    const caller = "window:desktop:" + label;
    const doc = await host.open(caller, "task", "card", {});
    return {
      hold: (interactionAgeMs: number, offscreenAgeMs = 0) =>
        host.setSuspended(caller, "task", doc.viewId, true, { windowHidden: false, offscreenAgeMs, interactionAgeMs }),
      check: () => host.assertViewAuthorized(caller, "task", doc.viewId),
      resume: () => host.setSuspended(caller, "task", doc.viewId, false)
    };
  };
  const recent = await open("recent"), old = await open("old"), third = await open("third");
  vi.useFakeTimers();
  try {
    await recent.hold(100, 100);
    await old.hold(10_000);
    await third.hold(200);
    await expect(old.check()).rejects.toThrow("MCP_APP_VIEW_UNAVAILABLE");
    await vi.advanceTimersByTimeAsync(4_899);
    await recent.hold(0);
    await recent.check();
    await third.resume();
    await vi.advanceTimersByTimeAsync(101);
    await expect(recent.check()).rejects.toThrow("MCP_APP_VIEW_UNAVAILABLE");
    await third.check();
  } finally { vi.useRealTimers(); }
});

it("reopens the original plugin App and keeps its app-only tools on the authorized task and revision", async () => {
  const { host, read, call, authorizeTool, asset, uri, config, replace } = pluginFixture();
  await expect(host.open("viewer", "wrong-task", "card", {})).rejects.toThrow("MCP_APP_SERVER_CHANGED");
  expect(read).not.toHaveBeenCalled();
  const first = await host.open("viewer", "task", "card", {});
  expect(first).toMatchObject({ html: "<h1>Original chart</h1>", prefersBorder: false });
  expect(first.csp).toContain("script-src 'self' 'unsafe-inline' data:");
  await expect(host.readAsset("viewer", "task", first.viewId, "theme.css", new AbortController().signal)).rejects.toThrow();
  expect(asset).not.toHaveBeenCalled();
  await host.teardown("viewer", "task", first.viewId);
  const second = await host.open("viewer", "task", "card", {});
  expect(read).toHaveBeenCalledTimes(2);
  const app = new App({ name: "chart", version: "1" }, {}, { autoResize: false });
  const transport = new ViewTransport(host, second.viewId);
  cleanup.push(async () => { await transport.close(); await app.close(); });
  await app.connect(transport);
  await expect.poll(() => app.getHostContext()?.["cindy/host-controls"]).toEqual({ fullscreenButton: false, initialHeight: 720 });
  const list = await app.request({ method: "tools/list" }, ListToolsResultSchema);
  expect(list.tools.map(t => t.name)).toEqual(["chart", "save"]);
  await expect(app.callServerTool({ name: "private" })).rejects.toThrow("MCP_APP_TOOL_NOT_VISIBLE");
  await expect(app.callServerTool({ name: "save", arguments: { value: "invalid" } })).rejects.toThrow("MCP_APP_INVALID_ARGUMENTS");
  await expect(app.readServerResource({ uri: "ui://plugin/other" })).rejects.toThrow("MCP_APP_RESOURCE_UNAVAILABLE");
  expect(read).toHaveBeenCalledTimes(2);
  expect(call).not.toHaveBeenCalled();
  authorizeTool.mockRejectedValueOnce(new Error("DENIED"));
  await expect(app.callServerTool({ name: "save", arguments: { value: 1 } })).rejects.toThrow("DENIED");
  expect(call).not.toHaveBeenCalled();
  await host.setSuspended("viewer", "task", second.viewId, true);
  await expect(host.setSuspended("other", "task", second.viewId, false)).rejects.toThrow("MCP_APP_VIEW_UNAVAILABLE");
  const held = app.callServerTool({ name: "save", arguments: { value: 2 } });
  await new Promise(resolve => setImmediate(resolve));
  expect(call).not.toHaveBeenCalled();
  await host.setSuspended("viewer", "task", second.viewId, false);
  await expect(held).resolves.toMatchObject({ content: [{ text: "saved" }] });
  expect(call).toHaveBeenCalledExactlyOnceWith("save", { value: 2 }, expect.any(AbortSignal));
  const native = await host.open("window:fixture:desktop", "task", "card", {}, "open-package", true);
  expect(native.packageEntry).toBe("chart/index.html");
  expect(native.csp).toContain("connect-src 'self'");
  const readAsset = (caller = "window:fixture:desktop") =>
    host.readAsset(caller, "task", native.viewId, "theme.css", new AbortController().signal);
  await expect(readAsset("other")).rejects.toThrow();
  expect(asset).not.toHaveBeenCalled();
  expect((await readAsset()).body.toString()).toBe("body{}");
  expect(asset).toHaveBeenCalledExactlyOnceWith(uri, "theme.css", expect.any(AbortSignal));
  const large = Buffer.alloc(4 * 1024 * 1024);
  asset.mockResolvedValue({ body: large, mimeType: "text/css" });
  for (let i = 0; i < 7; i++) expect((await readAsset()).body.length).toBe(large.length);
  await expect(readAsset()).rejects.toThrow("MCP_APP_RESOURCE_TOO_LARGE");
  let finishAsset!: (value: { body: Buffer; mimeType: string }) => void;
  asset.mockReturnValueOnce(new Promise(resolve => { finishAsset = resolve; }));
  const pending = readAsset();
  await vi.waitFor(() => expect(asset).toHaveBeenCalledTimes(10));
  replace({ ...config, revision: "replacement" });
  finishAsset({ body: Buffer.from("stale"), mimeType: "text/css" });
  await expect(pending).rejects.toThrow("MCP_APP_SERVER_CHANGED");
  await expect(host.open("viewer", "task", "card", {})).rejects.toThrow("MCP_APP_SERVER_CHANGED");
  expect(read).toHaveBeenCalledTimes(3);
});

it("negotiates with the official View SDK and delivers complete inputs before private results", async () => {
  const f = await fixture();
  expect(f.document).toMatchObject({ prefersBorder: false, html: expect.stringContaining("Example form"), csp: expect.stringContaining("connect-src 'none'") });
  expect(f.results).not.toHaveBeenCalled();
  await f.complete();
  await vi.waitFor(() => expect(f.results).toHaveBeenCalledWith({ content: [{ type: "text", text: "Public result" }], structuredContent: { value: 7 }, _meta: { privateView: true } }));
  const catalog = await f.app.request({ method: "tools/list" }, ListToolsResultSchema);
  expect(catalog.tools.map(tool => tool.name)).toEqual(["form", "app_only"]);
  await expect(f.app.callServerTool({ name: "model_only" })).rejects.toThrow("MCP_APP_TOOL_NOT_VISIBLE");
  await f.app.callServerTool({ name: "app_only", arguments: { value: 1 } });
  expect(f.called).toEqual(["app_only"]);
  expect(f.authorizeTool).toHaveBeenCalledWith("task", "server", expect.objectContaining({ name: "app_only" }), { value: 1 }, expect.any(AbortSignal));
});

it("retains external model context until accepted, and revokes queued message authority on teardown", async () => {
  const f = await fixture();
  await f.app.updateModelContext({ content: [{ type: "text", text: "External context" }], structuredContent: { selected: 2 } });
  const captured = await f.host.modelContext("task");
  expect(captured.text).toContain("External context");
  await captured.assertCurrent();
  await f.app.sendMessage({ role: "user", content: [{ type: "text", text: "/raw-command" }] });
  expect(f.sendMessage).toHaveBeenCalledOnce();
  expect(f.messageGuard()?.signal.aborted).toBe(false);
  await f.host.teardown("viewer", "task", f.document.viewId);
  expect(f.messageGuard()?.signal.aborted).toBe(true);
  await expect(f.messageGuard()!()).rejects.toThrow();
  await captured.assertCurrent();
  captured.consume();
  expect((await f.host.modelContext("task")).text).toBe("");
});

it("rejects cross-caller, cross-task and revoked View requests before asking permission", async () => {
  const f = await fixture();
  await expect(f.host.dispatch("other-viewer", "task", f.document.viewId, { jsonrpc: "2.0", method: "ping", id: 1 })).rejects.toThrow("MCP_APP_VIEW_UNAVAILABLE");
  await expect(f.host.open("viewer", "other-task", "card", {})).rejects.toThrow("MCP_APP_CARD_UNAVAILABLE");
  f.revoke();
  await expect(f.app.callServerTool({ name: "app_only" })).rejects.toThrow();
  expect(f.authorizeTool).not.toHaveBeenCalled();
  expect(f.called).toEqual([]);
});
