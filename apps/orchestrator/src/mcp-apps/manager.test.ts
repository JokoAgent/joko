import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { OperationalStore } from "@joko/store";
import { CredentialVault, type EncryptedCredential } from "../credential-vault.js";
import { McpAppsManager, type McpAppCaptureInput } from "./manager.js";
import { toProtoEvent } from "../proto-mapper.js";
import type { AppServerConfig } from "./connection.js";
import { stateLimits, stateSnapshot, privateViewState } from "./view-state.js";
import type { McpAppRecord } from "./types.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "joko-mcp-app-"));
  const store = new OperationalStore(join(root, "store.db"));
  cleanups.push(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const vault = await CredentialVault.open(join(root, "vault.key"));
  store.upsertBackend({ id: "runtime", displayName: "Runtime", version: "test", health: "healthy", adapterKind: "fixture",
    instanceGeneration: 0, installationState: "installed", authenticationState: "authenticated", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
  store.upsertTarget({ id: "target", backendId: "runtime", displayName: "Workspace", workspaceRoot: root, managed: false, trusted: true });
  store.createSession({ id: "task", backendId: "runtime", targetId: "target", title: "Task", binding: { opaqueRef: "native", generation: 1 },
    pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
  let config: AppServerConfig | undefined = { id: "server", url: "https://mcp.example.test/rpc", transport: "http", headers: { authorization: "private-header" } };
  const options = { store, vault, config: () => config, redact: (value: string) => value.replaceAll("private-header", "[REDACTED]"),
    authorizeTool: vi.fn(async () => {}), sendMessage: vi.fn(async () => {}) };
  const manager = new McpAppsManager(options);
  cleanups.push(() => manager.dispose());
  const input: McpAppCaptureInput = { sessionId: "task", serverId: "server", tool: { name: "form", inputSchema: { type: "object" } },
    resourceUri: "ui://example/form", arguments: { secret: "private-header" }, assertCurrent: () => {} };
  const cards = () => store.listEvents({ sessionId: "task" }).filter(event => event.payload.type === "mcp_app_changed");
  return { store, vault, manager, input, cards, options, setConfig: (value: AppServerConfig | undefined) => { config = value; } };
}

it("sends the same machine-only display hint without private page data on pending, complete and restored cards", async () => {
  const f = await fixture();
  f.setConfig({ id: "server", transport: "plugin", revision: "approved", tools: [f.input.tool],
    pages: [{ uri: f.input.resourceUri, file: "private-page.html", localOnly: true, browserFeatures: ["wasm"] }],
    assertCredentialsCurrent() {}, read: vi.fn(), call: vi.fn() });
  const capture = await f.manager.capture(f.input);
  await capture!.complete({ content: [{ type: "text", text: "Public answer" }] });
  await f.manager.dispose();
  const reopened = new McpAppsManager(f.options);
  cleanups.push(() => reopened.dispose());
  expect(f.cards()).toHaveLength(2);
  for (const event of f.cards()) {
    expect(toProtoEvent(event).payload?.kind).toMatchObject({ case: "mcpAppChanged", value: { card: { localOnly: true } } });
    expect(JSON.stringify(event.payload)).not.toMatch(/ui:|private-page|wasm|private-header/u);
  }
});

it("commits public pending and completed cards while sealing View-only data", async () => {
  const f = await fixture();
  const publications: string[] = [];
  const unsubscribe = f.store.subscribe(event => {
    if (event.payload.type !== "mcp_app_changed") return;
    publications.push(event.payload.card.id);
    expect(f.store.findSetting("session", "task", `runtime.mcp-app-card.${event.payload.card.id}`)).toBeDefined();
  });
  const capture = await f.manager.capture(f.input);
  expect(capture).toBeDefined();
  const first = f.cards()[0]!;
  expect(first.payload).toMatchObject({ type: "mcp_app_changed", card: { pending: true } });
  await capture!.complete({ content: [{ type: "text", text: "Public answer" }], structuredContent: { private: "private-structured" }, _meta: { secret: "private-header", privateView: "view-only" } });
  const last = f.cards().at(-1)!;
  expect(last.payload).toMatchObject({ card: { pending: false, text: "Public answer" } });
  expect(JSON.stringify(f.cards().map(event => event.payload))).not.toMatch(/private-header|private-structured|view-only|ui:\/\//u);
  expect(publications).toHaveLength(2);
  if (first.payload.type !== "mcp_app_changed") throw new Error("Missing card");
  const sealed = f.store.getSetting<EncryptedCredential>("session", "task", `runtime.mcp-app-card.${first.payload.card.id}`).value;
  expect(JSON.stringify(sealed)).not.toContain("view-only");
  const saved = JSON.parse(f.vault.open(sealed, first.payload.card.id));
  expect(saved.record.result._meta).toEqual({ secret: "[REDACTED]", privateView: "view-only" });
  unsubscribe();
});

it("keeps the private configuration revision stable across host restarts", async () => {
  const f = await fixture();
  const revision = f.manager.host.serverRevision(f.options.config()!);
  await f.manager.dispose();
  const restarted = new McpAppsManager(f.options);
  cleanups.push(() => restarted.dispose());
  expect(restarted.host.serverRevision(f.options.config()!)).toBe(revision);
  expect(JSON.stringify(f.store.listSettings().map(setting => setting.value))).not.toContain("private-header");
});

it("seals card-local state across restarts without publishing or crossing session quotas", async () => {
  const f = await fixture();
  const uri = f.input.resourceUri;
  const tool = { ...f.input.tool, _meta: { ui: { resourceUri: uri } } };
  f.setConfig({ id: "server", transport: "plugin", revision: "v1", tools: [tool], pages: [{ uri, file: "form.html" }],
    assertCredentialsCurrent() {}, read: async () => "<h1>Test</h1>", call: async () => ({ content: [] }) });
  const ids: string[] = [];
  for (let i = 0; i < 17; i++) {
    const capture = await f.manager.capture({ ...f.input, tool });
    await capture!.complete({ content: [] });
    const event = f.cards().at(-1)!;
    if (event.payload.type !== "mcp_app_changed") throw new Error("Missing card");
    ids.push(event.payload.card.id);
  }
  const connect = async (manager: McpAppsManager, index: number) => {
    const host = manager.host;
    const { viewId } = await host.open("viewer", "task", ids[index]!, { "cindy/view-state": { forged: true }, viewState: { forged: true } });
    let after = 0;
    const dispatch = (body: object) => host.dispatch("viewer", "task", viewId, { jsonrpc: "2.0", ...body });
    const rpc = async (id: number, method: string, params: object) => {
      await dispatch({ id, method, params });
      while (true) {
        const events = await host.poll("viewer", "task", viewId, after);
        for (const event of events) {
          after = event.seq;
          if (event.message && "id" in event.message && event.message.id === id) return event.message;
          expect(JSON.stringify(event)).not.toContain("private-draft");
        }
      }
    };
    const init = await rpc(1, "ui/initialize", { appInfo: { name: "form", version: "1" },
      appCapabilities: { availableDisplayModes: ["inline"] }, protocolVersion: "2026-01-26" });
    expect(init).toMatchObject({ result: { hostCapabilities: { experimental: { "cindy/view-state": stateLimits } } } });
    if (!("result" in init)) throw new Error("App did not initialize");
    const context = init.result.hostContext as Record<string, unknown>;
    expect(context).not.toHaveProperty("viewState");
    await dispatch({ method: "ui/notifications/initialized" });
    return { state: context["cindy/view-state"], rpc };
  };
  const first = await connect(f.manager, 0);
  expect(first.state).toBeNull();
  await expect(first.rpc(2, "cindy/view-state/set", { state: { text: "private-draft" } })).resolves.toMatchObject({ result: {} });
  await expect(first.rpc(3, "ui/set-view-state", { state: {}, forged: true })).resolves.toMatchObject({ error: { code: -32602 } });
  expect(JSON.stringify(f.store.listSettings().map(row => row.value))).not.toContain("private-draft");
  expect(JSON.stringify(f.cards().map(row => row.payload))).not.toContain("private-draft");
  await f.manager.dispose();
  const restarted = new McpAppsManager(f.options);
  cleanups.push(() => restarted.dispose());
  expect((await connect(restarted, 1)).state).toBeNull();
  const restored = await connect(restarted, 0);
  expect(restored.state).toEqual({ text: "private-draft" });
  await expect(restored.rpc(4, "ui/set-view-state", { state: null })).resolves.toMatchObject({ result: {} });
  expect((await connect(restarted, 0)).state).toBeNull();
  const record: McpAppRecord = { version: 1, arguments: {}, serverId: "server", resourceUri: uri, tool, serverRevision: restarted.host.serverRevision(f.options.config()!) };
  const storage = privateViewState(f.store, f.vault, () => record);
  const full = stateSnapshot({ x: "a".repeat(stateLimits.maxBytes - 8) });
  for (const id of ids.slice(0, 16)) storage.write("task", id, record, full);
  expect(() => storage.write("task", ids[16]!, record, "{}")).toThrow("QUOTA_EXCEEDED");
  storage.write("task", ids[0]!, record, null);
  storage.write("task", ids[16]!, record, full);
  f.store.updateSession("task", { archived: true });
  await expect(restored.rpc(5, "ui/set-view-state", { state: { late: true } })).rejects.toThrow("MCP_APP_CARD_UNAVAILABLE");
  expect(storage.read("task", ids[0]!, record)).toBeNull();
});

it("rejects local grants, malformed, deeply nested and oversized state before storage", () => {
  for (const uri of ["joko-media:clip", "handoff:file", "file:///local", "library:private"])
    expect(() => stateSnapshot({ nested: [{ type: "resource_link", uri }] })).toThrow("LOCAL_REFERENCE");
  expect(() => stateSnapshot({ x: "语".repeat(22000) })).toThrow("TOO_LARGE");
  for (const item of [[], false, { x: Infinity }, { x: Array(8200).fill(1) }, { get x() { throw new Error("getter"); } },
    Array.from({ length: 17 }).reduce<object>(x => ({ x }), {})])
    expect(() => stateSnapshot(item)).toThrow("INVALID");
});

it("keeps the original encrypted card when migrating a retained timeline anchor", async () => {
  const f = await fixture();
  await f.manager.capture(f.input);
  const event = f.cards()[0]!;
  if (event.payload.type !== "mcp_app_changed") throw new Error("Missing card");
  const cardId = event.payload.card.id, key = `runtime.mcp-app-card.${cardId}`;
  const sealed = f.store.getSetting<EncryptedCredential>("session", "task", key).value;
  f.store.setSetting("service", "mcp-app-cards", cardId, sealed);
  f.store.deleteSetting("session", "task", key);
  await f.manager.dispose();
  const restarted = new McpAppsManager(f.options);
  cleanups.push(() => restarted.dispose());
  expect(f.store.getSetting("session", "task", key).value).toEqual(sealed);
  expect(f.store.findSetting("service", "mcp-app-cards", cardId)).toBeUndefined();
});

it("does not publish a late completion after its task is archived", async () => {
  const f = await fixture();
  const capture = await f.manager.capture(f.input);
  f.store.updateSession("task", { archived: true });
  await expect(capture!.complete({ content: [{ type: "text", text: "Late result" }] })).rejects.toThrow("MCP_APP_CARD_UNAVAILABLE");
  expect(f.cards()).toHaveLength(1);
});

it("rejects a late completion after configuration revocation without rebuilding a card", async () => {
  const f = await fixture();
  const capture = await f.manager.capture(f.input);
  f.setConfig(undefined);
  await expect(capture!.complete({ content: [] })).rejects.toThrow("MCP_APP_SERVER_CHANGED");
  expect(f.cards()).toHaveLength(1);
});
