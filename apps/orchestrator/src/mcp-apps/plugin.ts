import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListResourcesRequestSchema, ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema, ReadResourceRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { ExtensionAppPage } from "../extension-surface-manifest.js";
import { toolVisibleTo } from "./protocol.js";
import { getSharedMcpJsonSchemaValidator } from "../mcp-json-schema-validator.js";
import type { McpAppRecord } from "./types.js";

/** Private runtime authority. Neither package paths nor the Extension worker
 * connection are part of the tool result or public card. */
export interface PluginAppConfig {
  id: string;
  transport: "plugin";
  revision: string;
  tools: Tool[];
  pages: readonly ExtensionAppPage[];
  assertCredentialsCurrent(): void;
  read(uri: string, signal: AbortSignal, nativeAssets?: boolean): Promise<string>;
  readAsset?(uri: string, relative: string, signal: AbortSignal): Promise<{ body: Buffer; mimeType: string }>;
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<NonNullable<McpAppRecord["result"]>>;
}

export async function readPluginPage(config: PluginAppConfig, uri: string, signal: AbortSignal, nativeAssets = false) {
  config.assertCredentialsCurrent();
  const page = config.pages.find(item => item.uri === uri);
  if (!page) throw new Error("MCP_APP_RESOURCE_UNAVAILABLE");
  const text = await config.read(page.uri, signal, nativeAssets);
  signal.throwIfAborted();
  config.assertCredentialsCurrent();
  return { contents: [{ uri: page.uri, mimeType: RESOURCE_MIME_TYPE, text,
    _meta: { "cindy/host-fullscreen-button": page.hostFullscreenButton, "cindy/initial-height": page.initialHeight,
      ui: { csp: page.csp, prefersBorder: page.prefersBorder } } }] };
}

export async function connectPluginApp(config: PluginAppConfig) {
  config.assertCredentialsCurrent();
  const [client, peer] = InMemoryTransport.createLinkedPair();
  const server = new Server({ name: config.id, version: "1" }, { capabilities: { tools: {}, resources: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    config.assertCredentialsCurrent();
    return { tools: config.tools };
  });
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    config.assertCredentialsCurrent();
    return { resources: config.pages.map(({ uri }) => ({ uri, name: uri, mimeType: RESOURCE_MIME_TYPE })) };
  });
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
    config.assertCredentialsCurrent();
    return { resourceTemplates: [] };
  });
  server.setRequestHandler(ReadResourceRequestSchema, ({ params }, { signal }) => readPluginPage(config, params.uri, signal));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    config.assertCredentialsCurrent();
    const tool = config.tools.find(item => item.name === params.name);
    if (!tool || !toolVisibleTo(tool, "app") || params.task) throw new Error("MCP_APP_TOOL_NOT_VISIBLE");
    const validator = getSharedMcpJsonSchemaValidator();
    const check = validator.getValidator(tool.inputSchema as Parameters<typeof validator.getValidator>[0]);
    if (!check(params.arguments ?? {}).valid) throw new Error("MCP_APP_INVALID_ARGUMENTS");
    const result = await config.call(params.name, params.arguments ?? {}, signal);
    signal.throwIfAborted();
    config.assertCredentialsCurrent();
    return result;
  });
  await server.connect(peer);
  return client;
}
