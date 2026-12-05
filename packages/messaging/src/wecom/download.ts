import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { decryptFile } from "@wecom/aibot-node-sdk";

import { isPublicAddress } from "../public-address.js";
import { MessagingTransportError } from "../types.js";
import { weComMediaUrl } from "./codec.js";
import type { WeComTransientMediaCoordinate } from "./model.js";

const MAXIMUM_REDIRECTS = 3;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const AES_PADDING_BYTES = 32;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

/** Use the official SDK for decryption after the bounded, credential-free download. */
export async function downloadWeComMedia(
  coordinate: WeComTransientMediaCoordinate, cancellation: AbortSignal
): Promise<{ readonly buffer: Buffer; readonly filename: string | undefined }> {
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
  const wireLimit = coordinate.maximumBytes + (coordinate.aesKey === null ? 0 : AES_PADDING_BYTES);
  let url = weComMediaUrl(coordinate.providerUrl);
  for (let redirects = 0; url !== undefined && redirects <= MAXIMUM_REDIRECTS; redirects++) {
    const address = await resolveMediaAddress(url.hostname, signal);
    signal.throwIfAborted();
    const response = await requestMedia(url, address, wireLimit, signal);
    if ("redirect" in response) {
      url = weComMediaUrl(response.redirect, url);
      continue;
    }
    signal.throwIfAborted();
    if (coordinate.aesKey === null) return response;
    try { return { ...response, buffer: decryptFile(response.buffer, coordinate.aesKey) }; }
    catch { throw rejected("WeCom attachment could not be decrypted."); }
  }
  throw rejected("WeCom attachment download destination is unavailable.");
}

async function resolveMediaAddress(hostname: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const addresses = await new Promise<LookupAddress[]>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void lookup(hostname, { all: true })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
  const first = addresses[0];
  if (first === undefined || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw rejected("WeCom attachment destination requires a public address.");
  }
  return first.address;
}

type MediaResponse = { readonly redirect: string } | { readonly buffer: Buffer; readonly filename: string | undefined };

function requestMedia(url: URL, address: string, maximumBytes: number, signal: AbortSignal): Promise<MediaResponse> {
  return new Promise((resolve, reject) => {
    const transfer = request({ hostname: address, servername: url.hostname, port: 443,
      path: `${url.pathname}${url.search}`, headers: { host: url.hostname, "accept-encoding": "identity" },
      method: "GET", agent: false, rejectUnauthorized: true, signal }, response => {
      void readMedia(response, maximumBytes).then(resolve, reject);
    });
    transfer.once("error", reject);
    transfer.end();
  });
}

async function readMedia(response: IncomingMessage, maximumBytes: number): Promise<MediaResponse> {
  try {
    const status = response.statusCode ?? 0;
    if (REDIRECT_STATUS.has(status) && response.headers.location !== undefined) return { redirect: response.headers.location };
    if (status !== 200 || (response.headers["content-encoding"] ?? "identity") !== "identity") {
      throw rejected("WeCom attachment download returned an unsupported response.");
    }
    const length = Number(response.headers["content-length"] ?? "0");
    if (!Number.isSafeInteger(length) || length < 0 || length > maximumBytes) throw tooLarge();
    let total = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of response) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bytes.byteLength;
      if (total > maximumBytes) throw tooLarge();
      chunks.push(bytes);
    }
    return { buffer: Buffer.concat(chunks, total), filename: attachmentFileName(response.headers["content-disposition"]) };
  } finally { response.destroy(); }
}

function attachmentFileName(header: string | undefined): string | undefined {
  const encoded = header?.match(/(?:^|;)\s*filename\*=UTF-8''([^;\s]+)/iu)?.[1];
  const plain = header?.match(/(?:^|;)\s*filename="([^"\r\n]*)"/iu)?.[1]
    ?? header?.match(/(?:^|;)\s*filename=([^;\s]+)/iu)?.[1];
  const name = encoded ?? plain;
  try { return name === undefined ? undefined : decodeURIComponent(name); }
  catch { return plain; }
}

function rejected(message: string): MessagingTransportError {
  return new MessagingTransportError("provider_rejected", message, { retryable: false, effect: "none" });
}

function tooLarge(): MessagingTransportError {
  return new MessagingTransportError("payload_too_large", "WeCom attachment exceeds the channel limit.", { retryable: false, effect: "none" });
}
