import { isRecord } from "./protocol.js";

export type RequestLimit = "request_body_limit" | "input_item_limit";

const itemLimit = /^(?:InvalidParameter:\s*)?(?:The parameter \x60input\x60 specified in the request (?:is|are) not valid:\s*)?Invalid input: Maximum of \d+ items allowed in input(?:\.(?:\s+Request id:\s*\S+)?)?$/u;
const bodyLimit = /^(?:(?:payload|request entity) too large|(?:failed to buffer the request body:\s*)?length limit exceeded|upstream rejected this request as too large|request text exceeds the local 32 mib request budget(?: after image recovery)?)\.?$/iu;
const proxyLimits = new Set(["request_body_too_large", "recovered_body_too_large", "attachment_recovery_unavailable"]);

function providerError(text: string): Record<string, unknown> | undefined {
  if (!text.startsWith("{")) return;
  try {
    const body: unknown = JSON.parse(text);
    if (!isRecord(body)) return;
    const error = body.error ?? body;
    return isRecord(error) ? error : undefined;
  } catch { return; }
}

/** Only the provider's final diagnostic is eligible. A size rejection must
 * never take the context-window path that can replay the same oversized input. */
export function piRequestLimit(diagnostic: string, providerId?: string): RequestLimit | undefined {
  const text = diagnostic.trim();
  if (text.length > 65_536) return;
  if (/^PI_REQUEST_BODY_RECOVERY_EXHAUSTED\b/u.test(text)) return "request_body_limit";
  const http = /^(?:HTTP\s+)?(\d{3})[\s:]+/u.exec(text);
  if (http?.[1] === "413") {
    const detail = text.slice(http[0].length);
    if (/^request_too_large\b/iu.test(detail) || bodyLimit.test(detail)) return "request_body_limit";
    const error = providerError(detail);
    if (error && error.reason !== "attachment_recovery_storage_exhausted" && (error.type === "request_too_large"
      || (error.type === "proxy_error" && typeof error.reason === "string" && proxyLimits.has(error.reason)))) {
      return "request_body_limit";
    }
    return;
  }
  if (http && http[1] !== "400") return;
  let detail = http ? text.slice(http[0].length) : text;
  if (!http) {
    const wrapper = /^(.*?) API error \(400\):\s*(?:400\s+|(?=\{))/u.exec(text);
    if (wrapper) {
      const id = wrapper[1];
      if (!id || (id !== "OpenAI" && id !== "Azure OpenAI" && id !== providerId)) return;
      detail = text.slice(wrapper[0].length);
    }
  }
  const message = detail.startsWith("{") ? providerError(detail)?.message : detail;
  return typeof message === "string" && itemLimit.test(message.trim()) ? "input_item_limit" : undefined;
}
