import { describe, expect, it } from "vitest";
import { publicNativeTurnError } from "@joko/adapter-codex";
import type { PublicError } from "@joko/core";
import { OperationalStore } from "@joko/store";
import {
  clearProviderCredentialHold,
  currentProviderCredentialHold,
  currentProviderRateLimit,
  providerCredentialHoldFromError,
  providerCredentialHoldSettingKey,
  providerRateLimitFromError,
  providerRateLimitSettingKey,
  recordProviderRateLimit,
  recordProviderCredentialHold
} from "./provider-rate-limit.js";

const NOW = 1_788_000_000_000;

describe("Provider rate-limit observations", () => {
  it("uses the ACP reset on the affected turn without blocking other models or the replacement", () => {
    const error = { ...failure("Model usage limit reached."), code: "ACP_MODEL_LIMITED", errorStatus: 429, usageResetAt: NOW + 1000 };
    const saved: unknown[] = [];
    const store = { setSetting: (...args: unknown[]) => saved.push(args) } as unknown as OperationalStore;
    expect(providerRateLimitFromError(error, NOW)).toEqual({ limited: true, resetsAt: NOW + 1000, observedAt: NOW });
    expect(providerRateLimitFromError({ ...error, code: "ACP_OTHER_MODEL_LIMITED" }, NOW)).toBeUndefined();
    recordProviderRateLimit(store, "engine", "provider", error, NOW);
    expect(saved).toEqual([]);
    recordProviderRateLimit(store, "engine", "provider", { ...error, code: "ACP_ACCOUNT_LIMITED" }, NOW);
    expect(saved).toHaveLength(1);
  });
  it("keeps dotted Backend and Provider identities collision-free", () => {
    expect(providerRateLimitSettingKey("runtime.a", "provider"))
      .not.toBe(providerRateLimitSettingKey("runtime", "a.provider"));
  });

  it("retains only a future structured reset timestamp", () => {
    expect(providerRateLimitFromError(failure(
      'Request rejected: {"type":"usage_limit_reached","resets_at":1788003600}'
    ), NOW)).toEqual({ limited: true, resetsAt: NOW + 3_600_000, observedAt: NOW });
  });

  it("normalizes a friendly relative retry without retaining its text", () => {
    expect(providerRateLimitFromError(failure(
      "You have hit your account usage limit. Try again in ~1 h 7 min."
    ), NOW)).toEqual({ limited: true, resetsAt: NOW + 4_020_000, observedAt: NOW });
  });

  it.each([
    "insufficient_quota: add billing credits",
    "The upstream service is at capacity",
    "server overloaded"
  ])("does not classify billing or overload failures: %s", (message) => {
    expect(providerRateLimitFromError(failure(message), NOW)).toBeUndefined();
  });

  it("expires a limited observation at its reset fence", () => {
    const stored = { limited: true, resetsAt: NOW + 1_000, observedAt: NOW };
    expect(currentProviderRateLimit(stored, NOW + 999)).toEqual(stored);
    expect(currentProviderRateLimit(stored, NOW + 1_000)).toBeUndefined();
  });

  it.each(["usageLimitExceeded", { httpConnectionFailed: { httpStatusCode: 429 } }])("uses the public native Codex category after diagnostic text is removed", info => {
    const error = publicNativeTurnError({ codexErrorInfo: info, message: "private diagnostic" });
    expect(error.message).not.toContain("private");
    expect(providerRateLimitFromError(error, NOW)).toEqual({ limited: true, observedAt: NOW });
  });

  it("keeps the previously persisted ambiguous session budget category out of quota recovery", () => {
    expect(providerRateLimitFromError({ ...failure("The active Codex account reached its usage or session budget limit."),
      code: "QUOTA_EXCEEDED" }, NOW)).toBeUndefined();
  });
});

describe("Standalone credential holds", () => {
  it("tracks standalone credential billing and auth holds fenced to the verified credential generation", () => {
    expect(providerCredentialHoldFromError({ ...failure("insufficient_quota: add billing credits"), code: "QUOTA_EXCEEDED" })).toBe("QUOTA_EXCEEDED");
    expect(providerCredentialHoldFromError({ ...failure("Incorrect API key provided"), code: "AUTH_REQUIRED" })).toBe("AUTH_INVALID");
    expect(providerCredentialHoldFromError({ ...failure("Too many requests, rate limit reached"), code: "RATE_LIMITED" })).toBeUndefined();

    const store = new OperationalStore(":memory:");
    try {
      const hold = recordProviderCredentialHold(
        store,
        "pi",
        "openai-key",
        "gen-v1",
        { ...failure("insufficient_quota: add billing credits"), code: "QUOTA_EXCEEDED" },
        NOW
      );
      expect(hold).toEqual({ kind: "QUOTA_EXCEEDED", credentialGeneration: "gen-v1", observedAt: NOW });
      const stored = store.findSetting("service", "orchestrator", providerCredentialHoldSettingKey("pi", "openai-key"))?.value;
      expect(currentProviderCredentialHold(stored, "gen-v1")).toEqual(hold);
      expect(currentProviderCredentialHold(stored, "gen-v2")).toBeUndefined();
      expect(currentProviderCredentialHold(stored, undefined)).toBeUndefined();

      clearProviderCredentialHold(store, "pi", "openai-key");
      expect(store.findSetting("service", "orchestrator", providerCredentialHoldSettingKey("pi", "openai-key"))).toBeUndefined();
    } finally {
      store.close();
    }
  });
});

function failure(message: string): PublicError {
  return {
    code: "PI_PROVIDER_REQUEST_FAILED",
    message,
    phase: "stream",
    retryable: false,
    stateMayHaveChanged: false,
    recovery: "Retry after the Provider quota resets."
  };
}
