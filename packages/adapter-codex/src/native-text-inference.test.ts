import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeTextInferenceInput } from "@joko/core";
import { CodexBackendAdapter } from "./adapter.js";
import { AppServerHost } from "./host.js";
import { FakeCodexAppServer } from "./testing.js";
import type { JsonObject } from "./protocol.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const effect of cleanups.splice(0)) await effect(); });
function setup() {
  const fake = new FakeCodexAppServer(), host = new AppServerHost({ transportFactory: () => fake.createTransport() });
  const adapter = new CodexBackendAdapter({ id: "local-runtime", instanceGeneration: 3, host });
  cleanups.push(async () => { await adapter.dispose(); await host.shutdown(); });
  const input: NativeTextInferenceInput = { system: "Product facts only", user: "A private help question", timeoutMs: 20_000,
    signal: new AbortController().signal, backendInstanceGeneration: 3, assertCurrent: () => {}, assertModelAllowed: () => {} };
  return { fake, host, adapter, input };
}
async function runningThread(fake: FakeCodexAppServer): Promise<string> {
  await vi.waitFor(() => expect(fake.transport?.requests.some(request => request.method === "turn/start")).toBe(true));
  return [...fake.threads.keys()][0]!;
}

describe("native tool-free text inference", () => {
  it.each(["completed", "failed"])("requires the original terminal turn before releasing memory tidy output (%s)", async status => {
    const { fake, adapter, input } = setup();
    await adapter.listModels();
    const selection = { ...input, providerId: "openai", modelId: "gpt-test", timeoutMs: 12 * 60_000 };
    await expect(adapter.inferNativeText(selection)).rejects.toThrow("input is invalid");
    const pending = adapter.inferNativeText({ ...selection, purpose: "memory_tidy" });
    const settled = vi.fn(); void pending.then(settled, settled);
    const threadId = await runningThread(fake), turnId = String(fake.threads.get(threadId)!.turns[0]!["id"]);
    for (const [id, phase] of [["progress", "commentary"], ["answer", "final_answer"]] as const) {
      await fake.transport!.emitNotification("item/completed", { threadId, turnId, item: { type: "agentMessage", id, phase, text: id } });
    }
    await fake.transport!.emitNotification("turn/completed", { threadId, turn: { id: "another-turn", status: "completed", items: [] } });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();
    await fake.transport!.emitNotification("turn/completed", { threadId, turn: { id: turnId, status, items: [] } });
    if (status === "completed") await expect(pending).resolves.toBe("answer");
    else await expect(pending).rejects.toThrow("no answer");
  });
  it("uses an ephemeral isolated thread with tools, MCP and skills disabled, then interrupts and releases it", async () => {
    const { fake, adapter, input } = setup();
    fake.reviewSkills.push({ name: "local", path: "/private/SKILL.md", enabled: true });
    fake.reviewConfig = { mcp_servers: { external: { command: "external" } } };
    const pending = adapter.inferNativeText(input), threadId = await runningThread(fake);
    const start = fake.transport!.requests.find(request => request.method === "thread/start")!.params as JsonObject;
    expect(start).toMatchObject({ ephemeral: true, approvalPolicy: "never", model: "gpt-5.4-mini", modelProvider: "openai", dynamicTools: [], environments: [], selectedCapabilityRoots: [],
      config: { "features.shell_tool": false, "features.plugins": false, "features.memories": false, "mcp_servers.external.enabled": false,
        "skills.config": [{ path: "/private/SKILL.md", enabled: false }] } });
    await fake.completeTurn(threadId, "Use the General page.");
    await expect(pending).resolves.toBe("Use the General page.");
    expect(fake.transport!.requests.some(request => request.method === "turn/interrupt")).toBe(true);
    expect(fake.transport!.requests.some(request => request.method === "thread/unsubscribe")).toBe(true);
  });

  it("uses the explicitly selected model from the current native Provider catalog", async () => {
    const { fake, adapter, input } = setup();
    await adapter.listModels();
    const assertModelAllowed = vi.fn();
    const pending = adapter.inferNativeText({ ...input, timeoutMs: 90_000, providerId: "openai", modelId: "gpt-test", assertModelAllowed });
    const threadId = await runningThread(fake);
    expect(fake.transport!.requests.find(request => request.method === "thread/start")!.params).toMatchObject({ model: "gpt-test", modelProvider: "openai" });
    expect(fake.transport!.requests.find(request => request.method === "turn/start")!.params).toMatchObject({ threadId, input: [{ type: "text", text: input.user }] });
    await fake.completeTurn(threadId, "Generated using the selected model.");
    await expect(pending).resolves.toBe("Generated using the selected model.");
    expect(assertModelAllowed).toHaveBeenCalledWith("openai", "gpt-test");
  });

  it.each([
    { providerId: "other-provider", modelId: "gpt-test" },
    { providerId: "openai", modelId: "missing-model" },
    { providerId: "openai" },
    { modelId: "gpt-test" }
  ])("does not dispatch a mismatched explicit route: %j", async (selection) => {
    const { fake, adapter, input } = setup();
    await adapter.listModels();
    await expect(adapter.inferNativeText({ ...input, ...selection })).rejects.toThrow("unavailable");
    expect(fake.transport!.requests.some(request => request.method === "thread/start" || request.method === "turn/start")).toBe(false);
  });

  it("rejects a late answer after the selected model is withdrawn from the current catalog", async () => {
    const { fake, adapter, input } = setup();
    await adapter.listModels();
    const pending = adapter.inferNativeText({ ...input, providerId: "openai", modelId: "gpt-test" });
    const rejected = expect(pending).rejects.toThrow("unavailable");
    const threadId = await runningThread(fake);
    fake.modelList = [];
    await adapter.listModels();
    await fake.completeTurn(threadId, "Answer from a withdrawn model.");
    await rejected;
    expect(fake.transport!.requests.some(request => request.method === "turn/interrupt")).toBe(true);
    expect(fake.transport!.requests.some(request => request.method === "thread/unsubscribe")).toBe(true);
  });

  it("does not send the prompt if the selected model is withdrawn while creating its temporary thread", async () => {
    const { fake, host, adapter, input } = setup();
    await adapter.listModels();
    const original = host.request.bind(host);
    vi.spyOn(host, "request").mockImplementation(async (method, params, options) => {
      const response = await original(method, params, options);
      if (method === "thread/start") { fake.modelList = []; await adapter.listModels(); }
      return response;
    });
    await expect(adapter.inferNativeText({ ...input, providerId: "openai", modelId: "gpt-test" })).rejects.toThrow("unavailable");
    expect(fake.transport!.requests.some(request => request.method === "turn/start")).toBe(false);
    expect(fake.transport!.requests.some(request => request.method === "thread/unsubscribe")).toBe(true);
  });

  it("refuses stale instance, disabled model and signed-out dispatch, and cancels on auth revocation", async () => {
    const fixture = setup();
    await expect(fixture.adapter.inferNativeText({ ...fixture.input, backendInstanceGeneration: 2 })).rejects.toBeDefined();
    expect(fixture.fake.transport).toBeUndefined();
    await expect(fixture.adapter.inferNativeText({ ...fixture.input, assertModelAllowed: () => { throw new Error("disabled"); } })).rejects.toThrow("disabled");
    expect(fixture.fake.transport).toBeUndefined();
    fixture.fake.account = null;
    await expect(fixture.adapter.inferNativeText(fixture.input)).rejects.toBeDefined();
    expect(fixture.fake.transport!.requests.some(request => request.method === "thread/start")).toBe(false);
    fixture.fake.account = { type: "chatgpt", email: null, planType: "plus" };
    const pending = fixture.adapter.inferNativeText(fixture.input), assertion = expect(pending).rejects.toBeDefined();
    await runningThread(fixture.fake);
    await fixture.adapter.revokeProviderAuthentication("openai");
    await assertion;
    expect(fixture.fake.transport!.requests.some(request => request.method === "turn/interrupt")).toBe(true);
  });

  it("rechecks the exact caller before prompt dispatch and rejects external tool requests", async () => {
    const fixture = setup();
    let current = true;
    const pending = fixture.adapter.inferNativeText({ ...fixture.input, assertCurrent: () => { if (!current) throw new Error("retired"); } });
    const rejection = expect(pending).rejects.toBeDefined();
    const threadId = await runningThread(fixture.fake);
    current = false;
    await fixture.fake.completeTurn(threadId, "Late answer"); await rejection;
    const request = setup(), active = request.adapter.inferNativeText(request.input), failed = expect(active).rejects.toBeDefined();
    const activeThread = await runningThread(request.fake);
    await expect(request.fake.transport!.requestFromServer("item/commandExecution/requestApproval", { threadId: activeThread, turnId: "turn-1", itemId: "tool" })).resolves.toEqual({ decision: "cancel" });
    await failed;
  });

  it("releases a temporary thread when its owner retires between creation and prompt dispatch", async () => {
    const fixture = setup(); let current = true;
    const original = fixture.host.request.bind(fixture.host);
    vi.spyOn(fixture.host, "request").mockImplementation(async (method, params, options) => {
      const response = await original(method, params, options);
      if (method === "thread/start") current = false;
      return response;
    });
    await expect(fixture.adapter.inferNativeText({ ...fixture.input, assertCurrent: () => { if (!current) throw new Error("retired"); } })).rejects.toThrow("retired");
    expect(fixture.fake.transport!.requests.some(request => request.method === "turn/start")).toBe(false);
    expect(fixture.fake.transport!.requests.some(request => request.method === "thread/unsubscribe")).toBe(true);
  });
});
