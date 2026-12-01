import { importedProcessEnvironment } from './process.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ImportedMcpServer } from './types.js';
import { AgentImportError } from './types.js';
import { fingerprint } from './files.js';

interface Connection { client: Client; close(): Promise<void>; idle?: ReturnType<typeof setTimeout> }
interface CachedConnection { pending: Promise<Connection>; inUse: boolean }
const connections = new Map<string, CachedConnection>();
const liveConnections = new Set<{ assertOwner(): void; close(): Promise<void> }>();

/** Deletion invalidates the Partner fence before draining transports, including
 * idle, initializing and uncached parallel clients. Other Partners stay open. */
export async function closeInvalidImportedConnections(): Promise<void> {
  await Promise.all([...liveConnections].map(async connection => {
    try { connection.assertOwner(); } catch { await connection.close(); }
  }));
}

export const IMPORTED_TOOL_LIMIT = 1000;

/** Discovery and takeover must see the same complete, bounded catalog. */
export async function listImportedTools(client: Pick<Client, 'listTools'>, limit = IMPORTED_TOOL_LIMIT): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
    const page = await client.listTools({ cursor }, { timeout: 15_000 });
    if (tools.length + page.tools.length > limit) throw new Error('Connection tool limit exceeded');
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (!cursor) return tools;
  }
  throw new Error('Connection page limit exceeded');
}

function validateImportedMcpUrl(raw: string | undefined): URL {
  if (!raw || raw.length > 2048 || /[\u0000-\u001f\u007f]/u.test(raw)) {
    throw new AgentImportError('CONNECTION_FAILED');
  }
  let url: URL;
  try { url = new URL(raw); } catch { throw new AgentImportError('CONNECTION_FAILED'); }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.hash) {
    throw new AgentImportError('CONNECTION_FAILED');
  }
  return url;
}

async function connectImportedConnection(
  server: ImportedMcpServer,
  environment: Record<string, string>,
  assertOwner: () => void,
  evict: () => void,
): Promise<Connection> {
  if (server.command && server.cwd !== undefined) {
    try {
      if (typeof server.cwd !== 'string' || !path.isAbsolute(server.cwd) || server.cwd.includes('\0') || !(await fs.stat(server.cwd)).isDirectory())
        throw new Error('Invalid working directory');
    } catch { throw new AgentImportError('CONNECTION_FAILED'); }
    assertOwner();
  }
  const client = new Client({ name: 'joko-partner-connections', version: '0.1.0' });
  let transport: StdioClientTransport | SSEClientTransport | StreamableHTTPClientTransport;
  if (server.command) {
    transport = new StdioClientTransport({ command: server.command, args: server.args ?? [], cwd: server.cwd,
      env: importedProcessEnvironment({ ...environment, ...server.env }), stderr: 'ignore' });
  } else {
    const endpoint = validateImportedMcpUrl(server.url);
    const requestInit: RequestInit = { headers: server.headers, redirect: 'error' };
    const boundFetch: typeof fetch = async (input, init) => {
      const target = new URL(input instanceof Request ? input.url : String(input));
      if (target.origin !== endpoint.origin || target.username || target.password || target.hash) {
        throw new AgentImportError('CONNECTION_FAILED');
      }
      assertOwner();
      return fetch(input, { ...init, redirect: 'error' });
    };
    transport = server.transport === 'sse'
      ? new SSEClientTransport(endpoint, {
          requestInit,
          fetch: boundFetch,
          eventSourceInit: {
            fetch: (input, init) => {
              const headers = new Headers(server.headers);
              if (init?.headers !== undefined) {
                new Headers(init.headers).forEach((value, key) => headers.set(key, value));
              }
              return boundFetch(input, { ...init, headers });
            }
          }
        })
      : new StreamableHTTPClientTransport(endpoint, { requestInit, fetch: boundFetch });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> | undefined;
  const close = () => {
    clearInterval(ownerTimer); clearTimeout(connected.idle);
    evict();
    return closing ??= (async () => {
      try { await client.close().catch(() => {}); await transport.close().catch(() => {}); }
      finally { liveConnections.delete(lifetime); }
    })();
  };
  const connected: Connection = { client, close };
  const lifetime = { assertOwner, close };
  liveConnections.add(lifetime);
  // Own the fence for the entire connection lifetime, including cached idle time
  // and initialization. Per-call cancellation still settles the in-flight work.
  const ownerTimer = setInterval(() => {
    try { assertOwner(); } catch {
      void close();
    }
  }, 250);
  ownerTimer.unref();
  try {
    await Promise.race([
      client.connect(transport),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AgentImportError('CONNECTION_TIMEOUT')), 15_000); }),
    ]);
    assertOwner();
    return connected;
  } catch { await close(); throw new AgentImportError('CONNECTION_FAILED'); }
  finally { clearTimeout(timer); }
}

/** Reuse idle connections; concurrent callers own independent cancellable transports. */
export async function withImportedConnection<T>(
  server: ImportedMcpServer,
  environment: Record<string, string>,
  assertOwner: () => void,
  run: (client: Client) => Promise<T>,
  scope?: { identity?: string; signal: AbortSignal },
): Promise<T> {
  assertOwner();
  scope?.signal.throwIfAborted();
  const key = scope?.identity ? fingerprint([scope.identity, server]) : undefined;
  let cached = key ? connections.get(key) : undefined;
  let pending: Promise<Connection>;
  if (cached && !cached.inUse) {
    // Reserve before awaiting initialization so simultaneous callers cannot share
    // a transport that either one may close on cancellation or request failure.
    cached.inUse = true;
    pending = cached.pending;
  } else {
    const cacheable = !!key && !cached;
    if (cacheable && connections.size >= 128) throw new AgentImportError('CONNECTION_LIMIT');
    cached = undefined;
    const evict = () => {
      if (key && cached && connections.get(key) === cached) connections.delete(key);
    };
    pending = connectImportedConnection(server, environment, assertOwner, evict);
    void pending.catch(evict);
    if (cacheable) {
      cached = { pending, inUse: true };
      connections.set(key!, cached);
    }
  }
  const connection = await pending;
  clearTimeout(connection.idle);
  let invalid = false;
  let rejectBoundary: ((error: Error) => void) | undefined;
  const discard = () => {
    invalid = true;
    void connection.close();
    rejectBoundary?.(new AgentImportError('CONNECTION_CANCELLED'));
  };
  const timer = setInterval(() => { try { assertOwner(); } catch { discard(); } }, 250);
  timer.unref();
  scope?.signal.addEventListener('abort', discard, { once: true });
  try {
    assertOwner(); scope?.signal.throwIfAborted();
    const boundary = new Promise<never>((_, reject) => { rejectBoundary = reject; });
    const result = await Promise.race([boundary, Promise.resolve().then(() => {
      assertOwner(); scope?.signal.throwIfAborted();
      return run(connection.client);
    })]);
    assertOwner(); return result;
  } catch {
    discard();
    // Foreign errors can contain headers/tokens; do not return their message.
    throw new AgentImportError('CONNECTION_FAILED');
  } finally {
    clearInterval(timer); scope?.signal.removeEventListener('abort', discard);
    if (!cached || invalid) await connection.close();
    else {
      cached.inUse = false;
      connection.idle = setTimeout(() => {
        void connection.close();
      }, 5 * 60_000);
      connection.idle.unref();
    }
  }
}
