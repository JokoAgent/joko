import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { CLAUDE_HOSTED_EXECUTOR_SERVER, createClaudeHostedTools } from "@joko/adapter-claude-code";
import { assertHostedExecution, type HostedExecution } from "@joko/core";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export type AcpHttpServer = {
  type: "http"; name: string; url: string; headers: { name: string; value: string }[];
};

/** Provides the task computer's existing native file/shell tools over the transport negotiated by ACP. */
export async function openAcpWorkspaceMcp(hosted: HostedExecution, authority: AbortSignal): Promise<{
  server: AcpHttpServer; close: () => Promise<void>;
}> {
  const tools = createClaudeHostedTools(hosted), lifetime = new AbortController();
  const active = AbortSignal.any([authority, lifetime.signal]), token = "Bearer " + randomBytes(32).toString("base64url");
  const expected = Buffer.from(token), maximum = 16 * 1024 * 1024;
  let retainedBytes = 0, pending = 0;
  const listener = createServer((request, response) => { void serve(request, response); });
  listener.requestTimeout = 0;
  listener.headersTimeout = 10_000;
  const assertCurrent = () => { active.throwIfAborted(); assertHostedExecution(hosted); };
  const close = async () => {
    lifetime.abort();
    listener.closeAllConnections();
    if (listener.listening) await new Promise<void>(resolve => listener.close(() => resolve()));
  };
  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("cache-control", "no-store");
    const supplied = Buffer.from(request.headers.authorization ?? "");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { response.writeHead(403).end(); return; }
    if (request.url !== "/mcp" || request.method !== "POST") { response.writeHead(405, { allow: "POST" }).end(); return; }
    if (active.aborted || pending >= 32) { response.writeHead(503).end(); return; }
    const disconnected = new AbortController(), signal = AbortSignal.any([active, disconnected.signal]);
    response.once("close", () => { if (!response.writableEnded) disconnected.abort(); });
    const server = new Server({ name: CLAUDE_HOSTED_EXECUTOR_SERVER, version: "1" }, { capabilities: { tools: {} } });
    let bytes = 0; pending++;
    try {
      assertCurrent();
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        signal.throwIfAborted(); const data = Buffer.from(chunk);
        bytes += data.length; retainedBytes += data.length;
        if (bytes > maximum || retainedBytes > 4 * maximum) { response.writeHead(413).end(); return; }
        chunks.push(data);
      }
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      server.setRequestHandler(ListToolsRequestSchema, async () => {
        assertCurrent(); return { tools: tools.map(tool => ({ name: tool.name, description: tool.description,
          inputSchema: { ...tool.inputSchema, type: "object" as const } })) };
      });
      server.setRequestHandler(CallToolRequestSchema, async (call, extra) => {
        assertCurrent();
        const tool = tools.find(item => item.name === call.params.name);
        if (!tool) throw new Error("The requested workspace tool is unavailable.");
        const result = await tool.call(call.params.arguments ?? {}, { toolUseId: randomUUID(), signal: AbortSignal.any([signal, extra.signal]) });
        assertCurrent(); return CallToolResultSchema.parse(result);
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    } catch { if (!response.headersSent && !response.destroyed) response.writeHead(400).end(); }
    finally { retainedBytes -= bytes; pending--; await server.close().catch(() => {}); }
  }
  try {
    assertCurrent(); await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", () => { listener.removeListener("error", reject); resolve(); });
    });
    assertCurrent(); const address = listener.address();
    if (!address || typeof address === "string") throw new Error("The task workspace tool listener is unavailable.");
    return { server: { type: "http", name: CLAUDE_HOSTED_EXECUTOR_SERVER, url: `http://127.0.0.1:${address.port}/mcp`,
      headers: [{ name: "Authorization", value: token }] }, close };
  } catch (error) { await close(); throw error; }
}
