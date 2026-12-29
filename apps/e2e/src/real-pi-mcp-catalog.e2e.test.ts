import { createServer } from "node:http";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { McpTransport, OperationMutationSchema, OperationState, PermissionMode, RunState } from "@joko/contracts";
import { expect, it } from "vitest";
import { waitFor } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

it("refreshes the original Pi task's MCP catalog only between turns and never retargets a call in progress", async () => {
  const calls: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const protocols = new Map<string, { server: Server; transport: SSEServerTransport }>();
  const http = createServer((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    if (request.method === "GET" && ["/original", "/replacement"].includes(url.pathname)) {
      const source = url.pathname.slice(1);
      const server = new Server({ name: source, version: "1.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: "inspect", description: source, annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }]
      }));
      server.setRequestHandler(CallToolRequestSchema, async input => {
        calls.push(source + "/" + input.params.name);
        if (source === "original") await held;
        return { content: [{ type: "text", text: source + "-inspection" }] };
      });
      const transport = new SSEServerTransport("/messages", response);
      protocols.set(transport.sessionId, { server, transport });
      void server.connect(transport).catch(() => response.end());
      return;
    }
    const protocol = protocols.get(url.searchParams.get("sessionId") ?? "");
    if (request.method === "POST" && url.pathname === "/messages" && protocol) {
      void protocol.transport.handlePostMessage(request, response).catch(() => response.end());
      return;
    }
    response.writeHead(404); response.end();
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing MCP endpoint.");
  const mcpServerId = "catalogprobe", name = "mcp__catalogprobe__inspect";
  let fixture: RealPiSystemFixture | undefined, requested: string | undefined;
  const declarations = new Set<boolean>(), results: string[] = [];
  try {
    fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, enableInternalServer: true, providerResponder: ({ request }) => {
      const tools = request.body["tools"] as readonly { function?: { name?: string } }[];
      const visible = tools.some(tool => tool.function?.name === name);
      declarations.add(visible);
      if (requested && visible) {
        const callId = requested;
        requested = undefined;
        return { kind: "tool", name, callId, arguments: {} };
      }
      const messages = request.body["messages"] as readonly { role: string; content?: string }[];
      if (messages.at(-1)?.role === "tool") results.push(JSON.stringify(messages.at(-1)?.content));
      return { kind: "text", text: "Inspection complete." };
    } });
    const owner = await fixture.pair("MCP owner");
    const { operation, run } = owner.clients, { store } = fixture.application;
    const task = sessionIdFrom(await submit(operation, owner.connectionId, createSessionMutation({
      backendId: "pi", targetId: "workspace-real-pi", displayName: "Read a catalog",
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, permissionMode: PermissionMode.BYPASS_PERMISSIONS
    })));
    const binding = () => store.getSession(task).descriptor.binding;
    const initial = binding();
    const change = async (payload: MessageInitShape<typeof OperationMutationSchema>["payload"]) => {
      const before = binding();
      const result = await submit(operation, owner.connectionId, create(OperationMutationSchema, { payload }));
      expect(result.state).toBe(OperationState.SUCCEEDED);
      expect(binding()).toEqual(before);
    };
    const set = (version: bigint, source: string, enabled = true) => change({ case: "upsertMcpServer", value: {
      mcpServerId, expectedRevision: { value: version }, server: { transport: McpTransport.HTTP_SSE, enabled,
        displayName: "Catalog probe", transportConfig: { case: "sse", value: { endpoint: "http://127.0.0.1:" + address.port + "/" + source } } }
    } });
    const turn = async (text: string, visible: boolean, renew = true, inspect?: () => Promise<void>) => {
      declarations.clear();
      requested = visible ? "inspect-" + text : undefined;
      const before = binding();
      const runId = queueRunIdFrom(await submit(operation, owner.connectionId, sendInputMutation(task, BigInt(before.generation), text)));
      if (inspect) await inspect();
      await waitFor(async () => (await run.getRun({ runId })).run?.state, state => state === RunState.SUCCEEDED, "Pi catalog turn " + text, 45_000);
      expect(declarations).toEqual(new Set([visible]));
      expect(requested).toBeUndefined();
      expect(binding().nativeSessionId).toBe(initial.nativeSessionId);
      expect(binding().generation).toBe(before.generation + (renew ? 1 : 0));
    };
    await turn("before", false, false);
    await set(0n, "original");
    await turn("added", true, true, async () => {
      await waitFor(async () => calls.length || declarations.has(false), Boolean, "original call", 35_000);
      expect(calls).toEqual(["original/inspect"]);
      await set(1n, "replacement");
      release();
    });
    expect(results.at(-1)).toContain("original-inspection");
    await turn("replaced", true);
    expect(results.at(-1)).toContain("replacement-inspection");
    await set(2n, "replacement", false);
    await turn("disabled", false);
    await set(3n, "replacement");
    await turn("enabled", true);
    await change({ case: "restartMcpServer", value: { mcpServerId } });
    await turn("restarted", true);
    await change({ case: "deleteMcpServer", value: { mcpServerId } });
    await turn("removed", false);
    expect(calls).toEqual(["original/inspect", "replacement/inspect", "replacement/inspect", "replacement/inspect"]);
    expect(store.listRuns({ sessionId: task })).toHaveLength(7);
  } finally {
    release();
    await fixture?.close();
    await Promise.all([...protocols.values()].map(({ server }) => server.close()));
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
  }
}, 180_000);
