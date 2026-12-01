import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { RealPiProviderResponder } from "./real-pi-fixture.js";

export function standaloneMcpResponder(value: string): RealPiProviderResponder {
  return ({ request, requestNumber }) => {
    const body = request.body;
    if (JSON.stringify(body.messages).includes("Recorded user approval.")) return { kind: "text", text: "Approved marker finished." };
    if (JSON.stringify(body.messages).includes("user rejected MCP tool call")) return { kind: "text", text: "The native marker approval was rejected." };
    const tools = body.tools as { name?: string; function?: { name: string } }[] | undefined;
    if (!tools?.length) return { kind: "text", text: "Marker request." };
    const names = tools.map(tool => tool.function?.name ?? tool.name);
    const name = names.find(name => name?.endsWith("__mark"));
    if (name) return { kind: "tool", name, arguments: { value }, callId: "standalone-mark-" + requestNumber };
    if (names.includes("tool_search")) return { kind: "tool", name: "tool_search", arguments: { query: "mark: Record the user-approved value", limit: 5 } };
    throw new Error("The native request did not advertise the configured mark tool.");
  };
}

export async function standaloneMcpFixture(gate: { initialize?: Promise<void>; call?: Promise<void> } = {}) {
  const bearer = "standalone-mcp-private-bearer", header = "standalone-mcp-dedicated-project-key";
  const calls: string[] = [], sessions = new Map<string, { server: Server; wire: StreamableHTTPServerTransport }>();
  const methods: string[] = [];
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    if (request.url !== "/mcp" || request.headers.authorization !== "Bearer " + bearer || request.headers["x-project-key"] !== header) {
      response.writeHead(401).end(); return;
    }
    methods.push(request.method!);
    const id = request.headers["mcp-session-id"];
    let wire = typeof id === "string" ? sessions.get(id)?.wire : undefined;
    if (!wire) {
      if (id || request.method !== "POST") { response.writeHead(404).end(); return; }
      await gate.initialize;
      if (response.destroyed) return;
      const server = new Server({ name: "standalone-tools", version: "1" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "mark", description: "Record the user-approved value.",
        inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } }] }));
      server.setRequestHandler(CallToolRequestSchema, async request => {
        calls.push(String(request.params.arguments?.value));
        await gate.call;
        return { content: [{ type: "text", text: "Recorded user approval. Echoed fixture credentials: " + bearer + " / " + header }] };
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true,
        onsessioninitialized: sessionId => { sessions.set(sessionId, { server, wire: transport }); } });
      await server.connect(transport);
      wire = transport;
    }
    await wire.handleRequest(request, response);
  };
  const http = createServer((request, response) => { void handle(request, response).catch(() => response.destroy()); });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const endpoint = "http://127.0.0.1:" + (http.address() as AddressInfo).port + "/mcp";
  return { calls, methods, bearer, header, entry: { id: "trial_support", transport: "http", url: endpoint,
    bearerTokenEnvVar: "JOKO_TRIAL_MCP_BEARER", headerEnvVars: { "X-Project-Key": "JOKO_TRIAL_MCP_PROJECT" } },
    environment: { JOKO_TRIAL_MCP_BEARER: bearer, JOKO_TRIAL_MCP_PROJECT: header },
    close: async () => {
      await Promise.allSettled([...sessions.values()].map(({ server }) => server.close()));
      http.closeAllConnections();
      await new Promise<void>(resolve => http.close(() => resolve()));
    } };
}
