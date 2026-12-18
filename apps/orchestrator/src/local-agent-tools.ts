import { create } from "@bufbuild/protobuf";
import { LocalAppToolPolicy, LocalAgentToolCatalogSchema, type LocalAgentToolCatalog } from "@joko/contracts";
import type { PiMcpToolDescriptor } from "@joko/adapter-pi";
import { z } from "zod";
import type { HostedAgentExchange } from "./hosted-agent-exchange.js";
import { hostedMcpRequestSchema, type HostedMcpRequest } from "./hosted-agent-mcp-wire.js";
import { decodeHostedAgentValue, encodeHostedAgentValue, HostedAgentWireError } from "./hosted-agent-wire.js";

export interface LocalAgentTools {
  readonly policy: "client-only" | "native";
  readonly tools: readonly PiMcpToolDescriptor[];
}

// Only data, never a remote schema resolver, transport, permission hint or
// override of a built-in runtime tool. Keep the shape safe for each adapter.
function checkSchema(value: unknown, depth = 0): void {
  if (depth > 64 || typeof value === "number" && !Number.isFinite(value)) throw new HostedAgentWireError();
  if (Array.isArray(value)) { for (const entry of value) checkSchema(entry, depth + 1); return; }
  if (!value || typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value)) {
    if (key === "__proto__" || (key === "$ref" || key === "$dynamicRef") && (typeof nested !== "string" || !nested.startsWith("#"))) {
      throw new HostedAgentWireError();
    }
    checkSchema(nested, depth + 1);
  }
}

export function declareLocalAgentTools(input: LocalAgentToolCatalog): LocalAgentTools {
  const policy = input.policy === LocalAppToolPolicy.CLIENT_ONLY ? "client-only"
    : input.policy === LocalAppToolPolicy.NATIVE ? "native" : undefined;
  if (!policy || input.tools.length > 256) throw new HostedAgentWireError();
  const names = new Set<string>();
  const tools = input.tools.map(({ name, description, inputSchemaJson }) => {
    if (!/^[a-zA-Z0-9_-]{1,64}$/u.test(name) || names.has(name) || description.length > 32768 || description.includes("\0")) {
      throw new HostedAgentWireError();
    }
    names.add(name);
    const schema = decodeHostedAgentValue(inputSchemaJson, 8 * 1024 * 1024);
    if (!schema || typeof schema !== "object" || Array.isArray(schema)
      || "type" in schema && schema.type !== "object") throw new HostedAgentWireError();
    checkSchema(schema);
    return { serverId: "client", name, description, inputSchema: { ...schema, type: "object" }, requiresPermission: true };
  });
  return { policy, tools };
}

const forwarded = z.strictObject({
  policy: z.enum(["native", "client-only"]),
  tools: z.array(z.strictObject({ serverId: z.literal("client"), name: z.string(), description: z.string(),
    inputSchema: z.unknown(), requiresPermission: z.literal(true) })).max(256)
});

// Old peers reject this strict open field. A current execution owner rebuilds
// the declaration instead of trusting an adapter descriptor from the relay.
export function decodeRelayedApplicationTools(value: unknown): LocalAgentTools {
  const result = forwarded.safeParse(value);
  if (!result.success) throw new HostedAgentWireError();
  return declareLocalAgentTools(create(LocalAgentToolCatalogSchema, {
    policy: result.data.policy === "native" ? LocalAppToolPolicy.NATIVE : LocalAppToolPolicy.CLIENT_ONLY,
    tools: result.data.tools.map(tool => ({
      name: tool.name, description: tool.description, inputSchemaJson: encodeHostedAgentValue(tool.inputSchema)
    }))
  }));
}

const response = z.strictObject({ result: z.strictObject({
  content: z.array(z.strictObject({ type: z.literal("text"), text: z.string().max(4 * 1024 * 1024) })).length(1),
  isError: z.boolean()
}) });

/** One native run, one immutable tool catalog. Replies use its ordinary
 * authenticated poll/reply channel, including cancellation and replay checks. */
export function localAgentToolExecutor(scope: LocalAgentTools, exchange: Pick<HostedAgentExchange, "tool">, operation: () => string) {
  const names = new Set(scope.tools.map(tool => tool.name));
  const used = new Set<string>();
  let pending = 0;
  return async (raw: HostedMcpRequest, signal: AbortSignal): Promise<Record<string, unknown>> => {
    signal.throwIfAborted();
    const request = hostedMcpRequestSchema.parse(raw);
    if (request.kind === "catalog") return { catalog: { tools: scope.tools, modelServerIds: [] } };
    if (request.kind !== "call" || request.serverId !== "client" || !names.has(request.toolName)
      || pending >= 64 || used.has(request.requestId) || used.size >= 65_536) {
      throw new Error("The local application tool call is unavailable.");
    }
    used.add(request.requestId);
    pending++;
    const deadline = AbortSignal.timeout(10 * 60_000);
    const active = AbortSignal.any([signal, deadline]);
    try {
      const reply = await exchange.tool({ operation: "mcp.request", request }, active, operation());
      active.throwIfAborted();
      const parsed = response.safeParse(reply);
      if (!parsed.success) throw new Error("Invalid local application tool result.");
      return parsed.data;
    } catch (error) {
      if (!deadline.aborted || signal.aborted) throw error;
      return { result: { isError: true, content: [{ type: "text", text: "The application did not reply in time. The tool was not retried." }] } };
    } finally { pending--; }
  };
}
