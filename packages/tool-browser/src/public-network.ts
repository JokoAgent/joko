import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

import { isBlockedProxyAddress, isBlockedProxyHostname, normalizeProxyHostname } from "./proxy-network-policy.js";

export function isPublicBrowserHostname(value: string): boolean {
  const host = normalizeProxyHostname(value);
  return !isBlockedProxyHostname(host) && (isIP(host) === 0 || isPublicBrowserAddress(host));
}

function isPublicBrowserAddress(value: string): boolean {
  return !isBlockedProxyAddress(value) && ipaddr.process(value).range() === "unicast";
}

export async function resolveBrowserPublicAddress(url: URL, signal: AbortSignal): Promise<LookupAddress> {
  signal.throwIfAborted();
  const hostname = normalizeProxyHostname(url.hostname);
  if (!isPublicBrowserHostname(hostname)) throw new Error("Browser resources require a public network host.");
  const family = isIP(hostname);
  if (family !== 0) return { address: hostname, family };

  const addresses = await new Promise<LookupAddress[]>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void lookup(hostname, { all: true })
      .then(resolve, () => reject(new Error("The Browser resource host could not be resolved.")))
      .finally(() => signal.removeEventListener("abort", abort));
  });
  signal.throwIfAborted();
  if (addresses.length === 0 || addresses.some(address => !isPublicBrowserAddress(address.address))) {
    throw new Error("Browser resources require a public network host.");
  }
  return addresses[0]!;
}

export interface BrowserPublicResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

export async function requestPublicBrowserResource(
  url: URL,
  options: { readonly maximumBytes: number; readonly signal: AbortSignal; readonly assertCurrent: () => void;
    readonly method?: "GET" | "HEAD"; readonly origin?: "null"; readonly identifyApplication?: boolean }
): Promise<BrowserPublicResponse> {
  if (url.protocol !== "https:" && url.protocol !== "http:" || url.username || url.password) {
    throw new Error("Browser resources require a public HTTP(S) URL.");
  }
  const pinned = await resolveBrowserPublicAddress(url, options.signal);
  const hostname = normalizeProxyHostname(url.hostname);
  options.assertCurrent();
  options.signal.throwIfAborted();
  return await new Promise<BrowserPublicResponse>((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)({
      hostname: pinned.address, port: url.port || undefined, path: `${url.pathname}${url.search}`,
      ...(url.protocol === "https:" && isIP(hostname) === 0 ? { servername: hostname } : {}),
      headers: { host: url.host, "accept-encoding": "identity", ...(options.origin === undefined ? {} : { origin: options.origin }),
        ...(options.identifyApplication && { "user-agent": "Joko" }) },
      method: options.method ?? "GET", agent: false, signal: options.signal
    }, async response => {
      const { headers, statusCode: status = 502 } = response;
      if (status < 200 || status >= 300 || options.method === "HEAD") {
        response.destroy();
        resolve({ status, headers, body: Buffer.alloc(0) });
        return;
      }
      const length = Number(headers["content-length"] ?? "0");
      try {
        if (!Number.isSafeInteger(length) || length < 0 || length > options.maximumBytes) {
          throw new RangeError("Browser resource exceeds its safe byte limit.");
        }
        if (headers["content-encoding"] !== undefined && headers["content-encoding"] !== "identity") {
          throw new Error("Browser resource returned an unsupported content encoding.");
        }
        let total = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of response) {
          options.assertCurrent();
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += bytes.byteLength;
          if (total > options.maximumBytes) throw new RangeError("Browser resource exceeds its safe byte limit.");
          chunks.push(bytes);
        }
        options.assertCurrent();
        resolve({ status, headers, body: Buffer.concat(chunks, total) });
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    request.once("error", () => reject(new Error("The Browser resource request failed.")));
    request.end();
  });
}
