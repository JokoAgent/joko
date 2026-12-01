import { containsRecognizedCredential } from "./errors.js";

/** Private adapter metadata from the native parent assistant message. */
export const NATIVE_RESPONSE_IDENTITY_FIELD = "nativeResponseIdentity";
const limit = 128;

export function validNativeResponseId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value.trim() === value
    && value !== "<synthetic>" && !value.includes("[REDACTED]") && !/[\p{Cc}\p{Cf}]/u.test(value) && !containsRecognizedCredential(value);
}

/** Multiple assistant frames can describe the same upstream request. */
export class NativeResponseIdentities {
  readonly #models = new Set<string>();
  readonly #requests = new Set<string>();
  #truncated = false;

  observe(model: unknown, requestId?: unknown): void {
    if (model === "<synthetic>") return;
    if (validNativeResponseId(model)) this.#add(this.#models, model);
    if (validNativeResponseId(requestId)) this.#add(this.#requests, requestId);
  }

  readMetadata(value: unknown): void {
    if (typeof value !== "string") return;
    // Both producer and consumer bound the private observation before retaining it.
    if (value.length > 128 * 1024) { this.#truncated = true; return; }
    let data: { observedModels?: unknown; requestIds?: unknown; truncated?: unknown };
    try { data = JSON.parse(value); } catch { this.#truncated = true; return; }
    if (!data || !Array.isArray(data.observedModels) || !Array.isArray(data.requestIds) || typeof data.truncated !== "boolean"
      || data.observedModels.length > limit || data.requestIds.length > limit
      || !data.observedModels.every(validNativeResponseId) || !data.requestIds.every(validNativeResponseId)) {
      this.#truncated = true;
      return;
    }
    for (const model of data.observedModels) this.#add(this.#models, model);
    for (const id of data.requestIds) this.#add(this.#requests, id);
    this.#truncated ||= data.truncated;
  }

  snapshot() {
    return { observedModels: [...this.#models].sort(), requestIds: [...this.#requests].sort(), truncated: this.#truncated };
  }

  metadata(): Record<string, string> {
    return this.#models.size || this.#requests.size ? { [NATIVE_RESPONSE_IDENTITY_FIELD]: JSON.stringify(this.snapshot()) } : {};
  }

  #add(values: Set<string>, value: string): void {
    if (values.has(value)) return;
    if (values.size === limit) this.#truncated = true;
    else values.add(value);
  }
}
