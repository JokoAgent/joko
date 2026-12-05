import { lookup } from "node:dns/promises";
import { isPublicAddress } from "@joko/messaging/wechat";
import { createSocks5Dispatcher } from "@joko/outbound-network";
import { Agent, ProxyAgent, buildConnector, fetch as proxyFetch, type Dispatcher } from "undici";

export interface OutboundStreamingFetchOptions {
  readonly resolveProxy?: (target: string, options: { readonly signal?: AbortSignal }) => Promise<string | null | undefined> | string | null | undefined;
  readonly environmentProxyForTarget: (target: URL) => string | null | undefined;
  readonly publicDestination?: true;
  readonly resolveAddresses?: (host: string) => Promise<readonly string[]>;
}

/** A download keeps its proxy transport until its body is consumed or retired. */
export function createOutboundStreamingFetch(options: OutboundStreamingFetchOptions): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const target = input instanceof Request ? input.url : input.toString();
    const url = new URL(target);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    signal?.throwIfAborted();
    const pinnedAddress = options.publicDestination ? await publicAddress(url, options.resolveAddresses, signal) : undefined;
    const environmentProxy = options.environmentProxyForTarget(url);
    const proxy = environmentProxy === undefined
      ? await withAbort(options.resolveProxy?.(target, { ...(signal == null ? {} : { signal }) }), signal)
      : environmentProxy;
    signal?.throwIfAborted();
    if (!proxy && pinnedAddress === undefined) return await fetch(input, init);
    const dispatcher = streamDispatcher(url, proxy, pinnedAddress, signal);
    const headers = pinnedAddress === undefined ? undefined : new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers?.set("host", url.host);
    let upstream: Awaited<ReturnType<typeof proxyFetch>>;
    try {
      upstream = await proxyFetch(input as Parameters<typeof proxyFetch>[0], {
        ...(init as Parameters<typeof proxyFetch>[1]), dispatcher,
        ...(headers === undefined ? {} : { headers: [...headers] }),
        ...(pinnedAddress === undefined || init?.redirect === "manual" ? {} : { redirect: "error" })
      });
    } catch (error) {
      await dispatcher.close().catch(() => undefined);
      throw error;
    }
    if (upstream.body === null) {
      await dispatcher.close().catch(() => undefined);
      return new Response(null, { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers as unknown as HeadersInit });
    }
    const reader = upstream.body.getReader();
    let settled = false;
    const settle = async () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      reader.releaseLock();
      await dispatcher.close().catch(() => undefined);
    };
    const abort = () => { void reader.cancel(signal?.reason).catch(() => undefined).finally(settle); };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (signal?.aborted) signal.throwIfAborted();
          if (chunk.done) { controller.close(); await settle(); }
          else controller.enqueue(chunk.value);
        } catch (error) {
          controller.error(error);
          await settle();
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => undefined);
        await settle();
      }
    }, { highWaterMark: 0 });
    return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers as unknown as HeadersInit });
  }) as typeof fetch;
}

async function publicAddress(url: URL, resolver: OutboundStreamingFetchOptions["resolveAddresses"], signal?: AbortSignal | null): Promise<string> {
  if (url.protocol !== "https:" || url.port || url.username || url.password) throw new Error("Extension transfers require an HTTPS destination.");
  const timeout = AbortSignal.timeout(10_000);
  const lifetime = signal == null ? timeout : AbortSignal.any([signal, timeout]);
  const hostname = url.hostname.replace(/^\[|\]$/gu, "");
  const addresses = await withAbort(resolver === undefined
    ? lookup(hostname, { all: true }).then(results => results.map(result => result.address))
    : resolver(hostname), lifetime);
  if (!addresses.length || addresses.some(address => !isPublicAddress(address))) throw new Error("Extension transfers require a public destination.");
  return addresses[0]!;
}

function streamDispatcher(url: URL, proxy: string | null | undefined, pinnedAddress: string | undefined, signal: AbortSignal | null | undefined): Dispatcher {
  if (!proxy) {
    const connect = buildConnector();
    return new Agent({ connect: (target, callback) => connect({ ...target, hostname: pinnedAddress!, servername: url.hostname }, callback) });
  }
  const protocol = new URL(proxy).protocol;
  if (protocol === "socks5:" || protocol === "socks5h:") {
    return createSocks5Dispatcher(proxy, { ...(signal == null ? {} : { signal }), ...(pinnedAddress === undefined ? {} : { pinnedAddress }) });
  }
  if (protocol !== "http:" && protocol !== "https:") throw new Error("The outbound proxy protocol is unsupported.");
  if (pinnedAddress === undefined) return new ProxyAgent(proxy);
  const address = pinnedAddress.includes(":") ? `[${pinnedAddress}]` : pinnedAddress;
  return new ProxyAgent({ uri: proxy, requestTls: { servername: url.hostname } }).compose(dispatch => (options, handler) => {
    if (new URL(String(options.origin)).origin !== url.origin) throw new Error("The extension transfer destination changed.");
    // CONNECT uses the numeric authority. The inner HTTP request and TLS still name the approved origin.
    return dispatch({ ...options, origin: `https://${address}` }, handler);
  });
}

async function withAbort<T>(value: T | PromiseLike<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (signal == null) return await value;
  signal.throwIfAborted();
  let retire!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    retire = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Outbound proxy resolution was aborted."));
    signal.addEventListener("abort", retire, { once: true });
  });
  try { return await Promise.race([Promise.resolve(value), aborted]); }
  finally { signal.removeEventListener("abort", retire); }
}
