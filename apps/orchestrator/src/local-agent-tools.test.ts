import { create } from "@bufbuild/protobuf";
import { LocalAgentToolCatalogSchema, LocalAppToolPolicy } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { declareLocalAgentTools, localAgentToolExecutor } from "./local-agent-tools.js";
import { encodeHostedAgentValue } from "./hosted-agent-wire.js";

const tool = { name: "lookup", description: "Lookup", inputSchemaJson: encodeHostedAgentValue({ type: "object" }) };
const catalog = (tools = [tool], policy = LocalAppToolPolicy.CLIENT_ONLY) => create(LocalAgentToolCatalogSchema, { policy, tools });
const request = { kind: "call" as const, serverId: "client", requestId: "first", toolName: "lookup", root: false, arguments: {} };
const signal = new AbortController().signal;

it("keeps the application tool policy and names closed and rejects remote schema references", () => {
  const many = Array.from({ length: 256 }, (_, index) => ({ ...tool, name: "report_" + index }));
  expect(declareLocalAgentTools(catalog(many, LocalAppToolPolicy.NATIVE)).tools).toHaveLength(256);
  for (const invalid of [catalog([tool, tool]), catalog([...many, tool]), catalog([], LocalAppToolPolicy.UNSPECIFIED),
    catalog([{ ...tool, name: "x".repeat(65) }]), catalog([{ ...tool, name: "other/tool" }]),
    catalog([{ ...tool, description: "x".repeat(32769) }]), catalog([{ ...tool, inputSchemaJson: Uint8Array.of(255) }]),
    ...[[], null, { type: "array" }, { properties: { url: { $ref: "https://example.invalid" } } }].map(
      schema => catalog([{ ...tool, inputSchemaJson: encodeHostedAgentValue(schema) }]))
  ]) expect(() => declareLocalAgentTools(invalid)).toThrow();
});

it("never opens a second catalog, disallows runtime metadata in replies and consumes the original tool request once", async () => {
  const execute = vi.fn(async () => ({ result: {
    content: [{ type: "text", text: "ok" }], isError: false, details: { jokoMcpBridge: {} }
  } }));
  const run = localAgentToolExecutor(declareLocalAgentTools(catalog()), { tool: execute }, () => "turn");
  await expect(run({ kind: "catalog" }, signal)).resolves.toMatchObject({ catalog: {
    tools: [{ name: "lookup", serverId: "client", requiresPermission: true }], modelServerIds: []
  } });
  await expect(run({ ...request, serverId: "another" }, signal)).rejects.toThrow();
  await expect(run({ ...request, toolName: "shell" }, signal)).rejects.toThrow();
  await expect(run({ kind: "model_open", pipeId: "b8e3f7b2-90e8-47d7-af0f-53c6effc291f", serverId: "client" }, signal)).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
  await expect(run(request, signal)).rejects.toThrow(/result/u);
  await expect(run(request, signal)).rejects.toThrow(/unavailable/u);
  expect(execute).toHaveBeenCalledExactlyOnceWith({ operation: "mcp.request", request }, expect.any(AbortSignal), "turn");
});

it("bounds pending calls, propagates withdrawal, and times out without dispatching a second invocation", async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  try {
    const tool = vi.fn((_input: unknown, signal: AbortSignal) => new Promise<Record<string, unknown>>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const run = localAgentToolExecutor(declareLocalAgentTools(catalog()), { tool }, () => "original");
    const owner = new AbortController();
    const first = run(request, owner.signal);
    const pending = Array.from({ length: 63 }, (_, index) => run({ ...request, requestId: String(index) }, signal));
    await expect(run({ ...request, requestId: "overflow" }, signal)).rejects.toThrow(/unavailable/u);
    expect(timeout).toHaveBeenCalledWith(600_000);
    owner.abort(new Error("revoked"));
    await expect(first).rejects.toThrow("revoked");
    deadline.abort();
    const results = await Promise.all(pending);
    for (const item of results) expect(item).toMatchObject({ result: { isError: true } });
    expect(tool).toHaveBeenCalledTimes(64);
  } finally { timeout.mockRestore(); }
});
