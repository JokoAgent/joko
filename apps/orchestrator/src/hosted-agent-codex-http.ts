import { lookup } from "node:dns/promises";
import { validateHeaderName, validateHeaderValue } from "node:http";
import { isIP } from "node:net";
import { addAbortListener } from "node:events";
import type { Dispatcher } from "undici";
import { createPinnedSourceTransport, type HostedAgentClaudeWebFetchOptions } from "./hosted-agent-claude-web-network.js";
import { HostedAgentExecutorError } from "./hosted-agent-executor.js";

const MAXIMUM_BODY_BYTES = 32 * 1024 * 1024;
const MAXIMUM_HEADERS = 256;
const excludedHeaders = new Set(["host", "connection", "transfer-encoding", "proxy-authorization", "proxy-connection"]);
export interface HostedCodexHttpRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers: readonly { readonly name: string; readonly value: string }[];
  readonly requestId: string;
  readonly streamResponse: boolean;
  readonly body: Uint8Array | undefined;
  readonly timeoutMs: number | undefined;
}
export interface HostedCodexHttpResponse {
  readonly status: number;
  readonly headers: readonly { readonly name: string; readonly value: string }[];
  readonly body: AsyncIterable<Uint8Array>;
  readonly assertCurrent: () => void;
  close(): Promise<void>;
}

export function parseHostedCodexHttpRequest(value: unknown): HostedCodexHttpRequest {
  if (!isRecord(value) || typeof value.method !== "string" || !/^[A-Za-z][A-Za-z0-9._-]{0,31}$/u.test(value.method)
    || typeof value.url !== "string" || value.url.length > 16_384 || /[\u0000-\u0020\u007f]/u.test(value.url)
    || typeof value.requestId !== "string" || !value.requestId || value.requestId.length > 256 || /[\u0000-\u001f]/u.test(value.requestId)
    || value.streamResponse !== undefined && typeof value.streamResponse !== "boolean"
    || value.redirectPolicy !== undefined && value.redirectPolicy !== "stop" && value.redirectPolicy !== "follow") throw invalidRequest();
  let url: URL;
  try { url = new URL(value.url); } catch { throw invalidRequest(); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw invalidRequest();
  url.hash = "";
  const headers = value.headers ?? [];
  if (!Array.isArray(headers) || headers.length > MAXIMUM_HEADERS) throw invalidRequest();
  const written: { readonly name: string; readonly value: string }[] = [];
  let bytes = 0;
  for (const header of headers) {
    if (!isRecord(header) || typeof header.name !== "string" || typeof header.value !== "string" || header.valueEnvVar != null) throw invalidRequest();
    try { validateHeaderName(header.name); validateHeaderValue(header.name, header.value); } catch { throw invalidRequest(); }
    bytes += Buffer.byteLength(header.name) + Buffer.byteLength(header.value);
    if (bytes > 64 * 1024) throw invalidRequest();
    if (!excludedHeaders.has(header.name.toLowerCase())) written.push({ name: header.name, value: header.value });
  }
  const encoded = value.bodyBase64;
  let body: Uint8Array | undefined;
  if (encoded != null) {
    if (typeof encoded !== "string" || encoded.length > Math.ceil(MAXIMUM_BODY_BYTES / 3) * 4) throw invalidRequest();
    const decoded = Buffer.from(encoded, "base64");
    if (decoded.byteLength > MAXIMUM_BODY_BYTES || decoded.toString("base64") !== encoded) throw invalidRequest();
    body = decoded;
  }
  const timeoutMs = value.timeoutMs ?? undefined;
  if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 0)) throw invalidRequest();
  return { method: value.method, url, headers: written, requestId: value.requestId,
    streamResponse: value.streamResponse === true, body, timeoutMs };
}

export async function openHostedCodexHttp(input: HostedCodexHttpRequest, signal: AbortSignal, options: {
  readonly authorize: (request: HostedCodexHttpRequest, addresses: readonly string[], signal: AbortSignal) => Promise<() => void>;
  readonly resolveProxy?: HostedAgentClaudeWebFetchOptions["resolveProxy"];
  readonly environmentProxyForTarget?: HostedAgentClaudeWebFetchOptions["environmentProxyForTarget"];
  readonly lookup?: HostedAgentClaudeWebFetchOptions["lookup"];
}): Promise<HostedCodexHttpResponse> {
  signal.throwIfAborted();
  const { url } = input;
  const hostname = url.hostname.replace(/^\[|\]$/gu, "");
  const addresses = isIP(hostname) ? [hostname] : await cancelable(
    options.lookup?.(hostname) ?? lookup(hostname, { all: true }).then(results => results.map(result => result.address)),
    AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
  if (!addresses.length || addresses.length > 64 || addresses.some(address => isIP(address) === 0)) throw invalidRequest();
  const assertCurrent = await options.authorize(input, addresses, signal);
  const configuredProxy = options.environmentProxyForTarget?.(url);
  const proxy = configuredProxy === undefined
    ? await cancelable(Promise.resolve(options.resolveProxy?.(url.href, { signal })), signal) : configuredProxy;
  assertCurrent(); signal.throwIfAborted();
  const deadline = input.timeoutMs === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(Math.min(input.timeoutMs, 2_147_483_647))]);
  deadline.throwIfAborted();
  const address = addresses[0]!;
  const destination = new URL(url);
  destination.hostname = isIP(address) === 6 ? `[${address}]` : address;
  const dispatcher = createPinnedSourceTransport(url, proxy, address, assertCurrent, deadline);
  try {
    const result = await dispatcher.request({
      origin: destination.origin, path: `${url.pathname}${url.search}`, method: input.method as Dispatcher.HttpMethod,
      body: input.body === undefined ? undefined : Buffer.from(input.body), signal: deadline,
      headers: ["host", url.host, ...input.headers.flatMap(header => [header.name, header.value])],
    });
    assertCurrent(); deadline.throwIfAborted();
    return {
      status: result.statusCode,
      headers: Object.entries(result.headers).flatMap(([name, value]) => value === undefined ? []
        : (Array.isArray(value) ? value : [value]).map(entry => ({ name, value: entry }))),
      body: result.body,
      assertCurrent,
      close: async () => { await dispatcher.destroy(); },
    };
  } catch (error) {
    await dispatcher.destroy().catch(() => undefined);
    throw error;
  }
}

async function cancelable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const canceled = new Promise<never>((_, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try { return await Promise.race([work, canceled]); }
  finally { listener?.[Symbol.dispose](); }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function invalidRequest(): HostedAgentExecutorError { return new HostedAgentExecutorError("INVALID_REQUEST"); }
