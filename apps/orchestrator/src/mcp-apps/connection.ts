import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  ToolListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  PromptListChangedNotificationSchema,
  ResourceUpdatedNotificationSchema,
  LoggingMessageNotificationSchema,
  TaskStatusNotificationSchema,
  CancelledNotificationSchema,
  type Notification,
  type ClientCapabilities,
  type RequestId,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';

type AppServerNotification = Notification;
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { getSharedMcpJsonSchemaValidator } from '../mcp-json-schema-validator.js';
import { MCP_APPS_EXTENSION } from './protocol.js';
import { connectPluginApp, type PluginAppConfig } from './plugin.js';
import { McpInitializeAttempt } from './initialize.js';

export interface AppNetworkServerConfig {
  id: string;
  url: string;
  transport: 'http' | 'sse';
  headers?: Record<string, string>;
  assertCredentialsCurrent?: () => void;
}

export interface AppStdioServerConfig {
  id: string;
  transport: 'stdio';
  runtimeGeneration: number;
  borrow(): AppConnection;
  assertCredentialsCurrent?: () => void;
}

export type AppServerConfig = AppNetworkServerConfig | AppStdioServerConfig | PluginAppConfig;

/** Credentials and the MCP client always stay in Main, never in a View. */
export class AppConnection {
  private createClient(): Client {
    const capabilities = this.peer?.capabilities() ?? {};
    const client = new Client(
      { name: 'Joko', version: '0.1.0' },
      {
        capabilities: {
          ...capabilities,
          extensions: {
            ...capabilities.extensions,
            [MCP_APPS_EXTENSION]: { mimeTypes: [RESOURCE_MIME_TYPE] },
          },
        },
        jsonSchemaValidator: getSharedMcpJsonSchemaValidator(),
      },
    );
    if (this.peer) {
      const peer = this.peer;
      const pending = new Map<RequestId, AbortController>();
      client.fallbackRequestHandler = async (request, extra) => {
        const cancelled = new AbortController();
        pending.set(extra.requestId, cancelled);
        try {
          return await peer.request(request, {
            ...extra,
            signal: AbortSignal.any([extra.signal, cancelled.signal]),
          });
        } finally {
          pending.delete(extra.requestId);
        }
      };
      // SDK 1.29 ignores cancellation of numeric request ID 0. Main owns these
      // forwarded handlers, so cancel by exact ID without changing SDK internals.
      client.setNotificationHandler(CancelledNotificationSchema, (message) => {
        const requestId = message.params.requestId;
        if (requestId !== undefined) pending.get(requestId)?.abort(message.params.reason);
      });
    }
    return client;
  }
  private client?: Client;
  private connecting?: Promise<Client>;
  private closed = false;
  private readonly listeners = new Set<(message: AppServerNotification) => void>();
  get isClosed(): boolean {
    return this.closed;
  }

  constructor(
    readonly config: AppServerConfig,
    private readonly peer?: {
      capabilities(): ClientCapabilities;
      request: NonNullable<Client['fallbackRequestHandler']>;
    },
    private readonly sharedClient?: Client,
  ) {
    if (sharedClient) { this.client = sharedClient; this.connecting = Promise.resolve(sharedClient); this.watch(sharedClient); }
  }

  private watch(client: Client): void {
    for (const schema of [ToolListChangedNotificationSchema, ResourceListChangedNotificationSchema, PromptListChangedNotificationSchema,
      ResourceUpdatedNotificationSchema, LoggingMessageNotificationSchema, TaskStatusNotificationSchema]) {
      client.setNotificationHandler(schema, message => { this.listeners.forEach(listener => listener(message)); });
    }
    client.fallbackNotificationHandler = async message => { this.listeners.forEach(listener => listener(message)); };
  }

  private async transport(config: AppNetworkServerConfig | PluginAppConfig, client: Client, attempt: McpInitializeAttempt): Promise<Transport> {
    if (config.transport === 'plugin') return connectPluginApp(config);
    const url = new URL(config.url);
    const requestInit = { headers: config.headers, redirect: 'error' as const };
    const request: typeof fetch = async (input, init) => {
      const target = new URL(input instanceof Request ? input.url : String(input));
      if (target.origin !== url.origin || target.username || target.password || target.hash)
        throw new Error('MCP_APP_INVALID_SERVER_DESTINATION');
      this.config.assertCredentialsCurrent?.();
      return attempt.request(redirect => fetch(input, { ...init, redirect }));
    };
    const transport: Transport =
      config.transport === 'sse'
        ? new SSEClientTransport(url, {
            requestInit,
            fetch: request,
            eventSourceInit: {
              fetch: (input, init) => {
                const headers = new Headers(config.headers);
                if (init?.headers !== undefined) {
                  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
                }
                return request(input, { ...init, headers });
              },
            },
          })
        : new StreamableHTTPClientTransport(url, { requestInit, fetch: request });
    // SDK 1.29 defers notification handlers but handles results immediately.
    // Yield between ordered frames so a progress frame sharing a network
    // chunk with its result runs before that result removes its handler.
    const start = transport.start.bind(transport);
    transport.start = async () => {
      const deliver = transport.onmessage;
      let delivery = Promise.resolve();
      transport.onmessage = (message, extra) => {
        delivery = delivery.then(() => { if (!this.closed && this.client === client) deliver?.(message, extra); }).catch(error => {
          transport.onerror?.(error instanceof Error ? error : new Error('MCP_APP_MESSAGE_FAILED'));
        });
      };
      await start();
    };
    return transport;
  }

  async getClient(signal?: AbortSignal): Promise<Client> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error('MCP_APP_CONNECTION_CLOSED');
    this.config.assertCredentialsCurrent?.();
    if (!this.connecting) {
      const config = this.config;
      if (config.transport === 'stdio') throw new Error('MCP_APP_ORIGINAL_STDIO_RUNTIME_UNAVAILABLE');
      const client = this.createClient();
      this.client = client;
      // A transport loss retires only this attempt. A later independent request
      // may connect again; requests already sent are never replayed here.
      const retire = () => {
        if (this.client !== client) return;
        this.client = undefined;
        this.connecting = undefined;
      };
      client.onclose = retire;
      const attempt = new McpInitializeAttempt();
      this.connecting = this.transport(config, client, attempt).then(async transport => {
        if (this.closed || this.client !== client) {
          await transport.close();
          throw new Error('MCP_APP_CONNECTION_CLOSED');
        }
        await client.connect(transport, { timeout: 30_000 });
        attempt.finish();
        if (this.closed || this.client !== client) throw new Error('MCP_APP_CONNECTION_CLOSED');
        this.watch(client);
        return client;
      }).catch(async (error) => {
        const failure = attempt.failure(error);
        retire();
        await client.close().catch(() => {});
        throw failure;
      });
    }
    if (!signal) return this.connecting;
    const connecting = this.connecting;
    // Initialization is shared. Cancel only this waiter, leaving peers and the
    // bounded connection attempt intact; observe late failures after cancellation.
    return new Promise<Client>((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      connecting.then(
        (client) => {
          signal.removeEventListener('abort', abort);
          resolve(client);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', abort);
          reject(error);
        },
      );
      if (signal.aborted) abort();
    });
  }

  async tools(signal?: AbortSignal): Promise<Tool[]> {
    const client = await this.getClient(signal);
    const tools: Tool[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, { signal });
      tools.push(...page.tools);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('MCP_APP_INVALID_PAGINATION');
      if (cursor) seen.add(cursor);
      if (seen.size > 100 || tools.length > 10_000) throw new Error('MCP_APP_TOOL_LIST_TOO_LARGE');
    } while (cursor);
    return tools;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.listeners.clear();
    if (!this.sharedClient) await this.client?.close();
  }

  listen(listener: (message: AppServerNotification) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async resource(uri: string, signal?: AbortSignal) {
    const client = await this.getClient(signal);
    const result = await client.readResource({ uri }, { signal });
    if (result.contents.some((item) => item.uri === uri && item._meta?.ui !== undefined))
      return { result };
    let cursor: string | undefined;
    const seen = new Set<string>();
    // Metadata may live on resources/list. servers without listing still support read.
    try {
      do {
        const page = await client.listResources(cursor ? { cursor } : undefined, { signal });
        const resource = page.resources.find((item) => item.uri === uri);
        if (resource) return { result, meta: resource._meta?.ui };
        cursor = page.nextCursor;
        if (cursor && (seen.has(cursor) || seen.size >= 100))
          throw new Error('MCP_APP_INVALID_PAGINATION');
        if (cursor) seen.add(cursor);
      } while (cursor);
    } catch {
      /* Resource reads do not require list support. */
    }
    return { result };
  }
}
