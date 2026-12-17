import type { BackendDescriptor, ProviderModel } from "@joko/core";
import { OperationalStore } from "@joko/store";
import { expect, it } from "vitest";
import { portableProviderFastPolicies, subscriptionFastAllowed, subscriptionSpeedCatalog, writeProviderFastPolicies } from "./provider-fast-policy.js";

const model: ProviderModel = {
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  providerId: "openai", modelId: "text", api: "openai-responses", displayName: "Fast", supportsImages: false,
  contextWindow: 16_384, maxOutputTokens: 1024, thinkingLevels: [], supportsFastMode: true, supportsUltrafastMode: true
};
function backend(id: string, accessKind: "subscription" | "apiKey" = "subscription"): BackendDescriptor {
  return {
    id, adapterKind: "codex", instanceGeneration: 1, displayName: "Same name", version: "test", health: "healthy",
    installationState: "installed", authenticationState: "authenticated", capabilities: new Map(), models: [model], tools: [], diagnostics: [],
    providers: [{ providerId: "openai", displayName: "OpenAI", api: "openai-responses", authenticationState: "authenticated",
      accessKind, loginMethods: [], supportsLogin: false, supportsLogout: false, supportsModelRefresh: false, supportsRefresh: false }]
  };
}

it("keeps local choices at commit and projects both speed tiers without rewriting the Backend or another connection", () => {
  const store = new OperationalStore(":memory:");
  try {
    const a = backend("a"), b = backend("b"), c = backend("c", "apiKey");
    for (const descriptor of [a, b, c]) store.upsertBackend(descriptor);
    const entries = () => portableProviderFastPolicies(store, [a, b, c]).entries;
    expect(entries().map(row => [row.backendId, row.allowFast])).toEqual([["a", undefined], ["b", undefined]]);
    const off = { backendId: "a", providerId: "openai", allowFast: false };
    const local = { ...off, backendId: "b", allowFast: true };
    writeProviderFastPolicies(store, [local], false);
    expect(writeProviderFastPolicies(store, [off, { ...local, allowFast: false }], true)).toEqual({ appliedFields: 1, retainedFields: 1 });
    expect(entries().map(row => row.allowFast)).toEqual([false, true]);
    expect(subscriptionSpeedCatalog(store, a, a.models)).toMatchObject([{ supportsFastMode: false, supportsUltrafastMode: false }]);
    expect(subscriptionSpeedCatalog(store, b, b.models)).toBe(b.models);
    expect(store.getBackend("a").descriptor.models[0]?.supportsFastMode).toBe(true);
    expect(subscriptionFastAllowed(store, backend("a", "apiKey"), "openai")).toBe(true);
    expect(() => writeProviderFastPolicies(store, [{ ...off, allowFast: true }, { ...off, backendId: "c" }], false)).toThrow();
    expect(() => writeProviderFastPolicies(store, [off, off], true)).toThrow();
    expect(() => writeProviderFastPolicies(store, [{ ...off, allowFast: undefined }], true)).toThrow();
    expect(entries().map(row => row.allowFast)).toEqual([false, true]);
    writeProviderFastPolicies(store, [{ ...off, allowFast: true }], false);
    const slow = { ...model, supportsFastMode: false, supportsUltrafastMode: false };
    expect(subscriptionSpeedCatalog(store, a, [slow])).toEqual([slow]);
  } finally { store.close(); }
});

it("retains a corrupt preference and blocks only subscription acceleration until it is repaired", () => {
  const store = new OperationalStore(":memory:");
  try {
    const key = "settings.provider_fast_policy";
    store.setSetting("service", "orchestrator", key, [false]);
    expect(subscriptionFastAllowed(store, backend("a"), "openai")).toBe(false);
    expect(subscriptionFastAllowed(store, backend("a", "apiKey"), "openai")).toBe(true);
    expect(() => portableProviderFastPolicies(store, [backend("a")])).toThrow();
    expect(() => writeProviderFastPolicies(store, [{ backendId: "a", providerId: "openai", allowFast: true }], true)).toThrow();
    expect(store.findSetting("service", "orchestrator", key)?.value).toEqual([false]);
  } finally { store.close(); }
});
