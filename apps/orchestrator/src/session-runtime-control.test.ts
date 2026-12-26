import { describe, expect, it } from "vitest";

import {
  SessionRuntimeControlRegistry,
  pickSessionRuntimeFallback,
  resolveCompatibleSessionRuntimeAxisPatch,
  resolveSessionRuntimeProfile,
  type SessionRuntimeProfile
} from "./session-runtime-control.js";

const baseline: SessionRuntimeProfile = {
  backendId: "pi",
  providerId: "provider-a",
  modelId: "reasoner",
  effort: "medium",
  fastMode: false
};

const models = [
  {
    providerId: "provider-a", modelId: "reasoner", displayName: "Reasoner", api: "test",
    contextWindow: 1, maxOutputTokens: 1, supportsImages: false, supportsFastMode: true,
    thinkingLevels: ["low", "medium", "high"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  },
  {
    providerId: "provider-b", modelId: "reasoner", displayName: "Reasoner B", api: "test",
    contextWindow: 1, maxOutputTokens: 1, supportsImages: false,
    thinkingLevels: ["low", "high"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  }
] as const;

describe("session runtime control", () => {
  it("keeps persistent effort on an advertised native route, rejects an unsupported request and downgrades inherited effort", () => {
    const current = { ...baseline, backendId: "native-codex", effort: "persistent" };
    const input = { current, baseline: current, adapterKind: "codex", fastModeSupported: true, patch: { providerId: "provider-b" } };
    for (const level of ["ultra", "max", "xhigh", "high"]) {
      const target = { ...models[1], thinkingLevels: ["low", level] };
      expect(resolveSessionRuntimeProfile({ ...input, models: [target] })).toMatchObject({ effort: level });
      const request = { ...input, patch: { ...input.patch, effort: "persistent" } };
      expect(resolveSessionRuntimeProfile({ ...request, models: [target] })).toBeUndefined();
      const capable = { ...target, thinkingLevels: [...target.thinkingLevels, "persistent"] };
      expect(resolveSessionRuntimeProfile({ ...request, models: [capable] })).toMatchObject({ effort: "persistent" });
      expect(resolveSessionRuntimeProfile({ ...input, current: { ...current, effort: "ultra" }, models: [capable] })).toMatchObject({ effort: level });
    }
  });

  it("resolves an unqualified model to a conversation source and keeps the bound route for an axis-only change", () => {
    const speech = { ...models[0]!, providerId: "speech", modelId: "shared", outputModalities: ["audio"] as const };
    const text = { ...models[1]!, modelId: "shared" };
    const options = { baseline, current: baseline, models: [speech, text], fastModeSupported: false };
    expect(resolveSessionRuntimeProfile({ ...options, patch: { modelId: "shared" } })).toMatchObject({ providerId: text.providerId });
    expect(resolveSessionRuntimeProfile({ ...options, patch: { providerId: speech.providerId, modelId: "shared" } })).toBeUndefined();
    expect(resolveSessionRuntimeProfile({ ...options, current: { ...baseline, providerId: "speech", modelId: "shared" }, patch: { effort: "high" } }))
      .toMatchObject({ providerId: "speech", modelId: "shared", effort: "high" });
  });
  it("retains Ultrafast only on a route that explicitly advertises that speed", () => {
    const supported = { ...models[0], supportsUltrafastMode: true };
    expect(resolveSessionRuntimeProfile({ baseline, current: baseline, patch: { fastMode: "ultrafast" }, models: [supported], fastModeSupported: true }))
      .toMatchObject({ fastMode: "ultrafast" });
    expect(resolveSessionRuntimeProfile({ baseline, current: baseline, patch: { fastMode: "ultrafast" }, models, fastModeSupported: true })).toBeUndefined();
    expect(resolveSessionRuntimeProfile({ baseline, current: { ...baseline, fastMode: "ultrafast" }, patch: { providerId: "provider-b" }, models, fastModeSupported: true }))
      .toMatchObject({ providerId: "provider-b", fastMode: false });
  });
  it("keeps baseline, effective, pending, and generation as separate volatile layers", () => {
    const registry = new SessionRuntimeControlRegistry();
    expect(registry.snapshot("task", baseline)).toMatchObject({ generation: 0, baseline, effective: baseline });

    const next = { ...baseline, providerId: "provider-b", effort: "high" };
    registry.acceptDeferred("task", "agent", next, baseline);
    expect(registry.snapshot("task", baseline)).toMatchObject({
      generation: 1,
      effective: baseline,
      pending: { generation: 1, source: "agent", profile: next }
    });
    expect(registry.settlePending("task", 1)).toBe(true);
    expect(registry.snapshot("task", baseline)).toMatchObject({ generation: 1, effective: next });
  });

  it("makes a complete user selection invalidate stale CAS and clear temporary state", () => {
    const registry = new SessionRuntimeControlRegistry();
    registry.acceptApplied("task", "agent", { ...baseline, effort: "high" }, baseline);
    expect(registry.recordUserSelection("task")).toBe(2);
    expect(registry.generationMatches("task", 1)).toBe(false);
    expect(registry.snapshot("task", baseline)).toMatchObject({ generation: 2, effective: baseline });
  });

  it("resolves only catalogued same-backend routes and reconciles unsupported axes", () => {
    expect(resolveSessionRuntimeProfile({
      baseline,
      current: baseline,
      patch: { providerId: "provider-b" },
      models,
      fastModeSupported: true
    })).toEqual({ ...baseline, providerId: "provider-b", effort: "low" });
    expect(resolveSessionRuntimeProfile({
      baseline,
      current: baseline,
      patch: { providerId: "missing" },
      models,
      fastModeSupported: true
    })).toBeUndefined();
    expect(resolveSessionRuntimeProfile({
      baseline,
      current: baseline,
      patch: { providerId: "provider-b", fastMode: true },
      models,
      fastModeSupported: true
    })).toBeUndefined();
  });

  it("leaves an unknown ACP default unset while preserving explicit and supported effort", () => {
    const current = { ...baseline, effort: undefined };
    const target = { ...models[1], api: "acp" as const, defaultEffortUnknown: true };
    const patch = { providerId: target.providerId };
    const input = { baseline: current, current, patch, models: [target], adapterKind: "plugin-acp", fastModeSupported: false };
    expect(resolveSessionRuntimeProfile(input)).toEqual({ backendId: current.backendId, ...patch, modelId: target.modelId, fastMode: false });
    expect(resolveSessionRuntimeProfile({ ...input, patch: { ...patch, effort: "low" } })).toMatchObject({ effort: "low" });
    expect(resolveSessionRuntimeProfile({ ...input, current: { ...current, effort: "low" } })).toMatchObject({ effort: "low" });
    expect(resolveSessionRuntimeProfile({ ...input, models: [{ ...target, defaultEffortUnknown: undefined, defaultEffort: "high" }] }))
      .toMatchObject({ effort: "high" });
  });

  it("uses a supported target default only for a Pi model switch without a reusable effort", () => {
    const current = { ...baseline, backendId: "custom-pi-node", effort: "minimal" };
    const target = { ...models[1], defaultEffort: "high" };
    const patch = { providerId: target.providerId };
    const input = { baseline: current, current, patch, models: [target], adapterKind: "pi", fastModeSupported: false };
    expect(resolveSessionRuntimeProfile(input)).toEqual({ ...current, ...patch, effort: "high" });
    expect(resolveSessionRuntimeProfile({ ...input, current: { ...current, effort: undefined } })).toMatchObject({ effort: "high" });
    expect(resolveSessionRuntimeProfile({ ...input, patch: { ...patch, effort: "low" } })).toMatchObject({ effort: "low" });
    expect(resolveSessionRuntimeProfile({ ...input, patch: { ...patch, effort: "minimal" } })).toBeUndefined();
    expect(resolveSessionRuntimeProfile({ ...input, current: { ...current, effort: "low" } })).toMatchObject({ effort: "low" });
    expect(resolveSessionRuntimeProfile({ ...input, current: { ...current, effort: "off" },
      models: [{ ...target, thinkingLevels: ["off", "low", "high"] }] })).toMatchObject({ effort: "off" });
    for (const other of [{ adapterKind: "codex" }, { adapterKind: "claude-agent-sdk-stdio" },
      { models: [models[1]] }, { models: [{ ...target, defaultEffort: "max" }] }]) {
      expect(resolveSessionRuntimeProfile({ ...input, ...other })).toMatchObject({ effort: "low" });
    }
    expect(resolveSessionRuntimeProfile({ ...input, models: [{ ...target, thinkingLevels: [] }] })).toEqual({
      backendId: current.backendId, providerId: target.providerId, modelId: target.modelId, fastMode: false
    });
  });

  it("keeps an accepted pending route when an axis-only mutation lands", () => {
    const registry = new SessionRuntimeControlRegistry();
    const pending = { ...baseline, providerId: "provider-b", effort: "high" };
    registry.acceptDeferred("task", "agent", pending, baseline);

    registry.acceptAppliedAxis(
      "task",
      "agent",
      { ...baseline, effort: "high" },
      { ...pending, effort: "low" }
    );

    expect(registry.snapshot("task", baseline)).toMatchObject({
      generation: 2,
      effective: { ...baseline, effort: "high" },
      pending: {
        generation: 2,
        source: "agent",
        profile: { ...pending, effort: "low" }
      }
    });
  });

  it("normalizes an axis patch independently for a different pending model", () => {
    expect(resolveCompatibleSessionRuntimeAxisPatch({
      profile: { ...baseline, providerId: "provider-b", effort: "low" },
      patch: { effort: "medium", fastMode: true },
      models,
      fastModeSupported: true
    })).toEqual({ effort: "low", fastMode: false });
  });

  it("retries another connected source of the same model without selecting a different saved default", () => {
    const allModels = [...models, {
      providerId: "provider-c", modelId: "default", displayName: "Default", api: "test",
      contextWindow: 1, maxOutputTokens: 1, supportsImages: false, supportsFastMode: true,
      thinkingLevels: ["medium"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    }] as const;
    expect(pickSessionRuntimeFallback({
      current: baseline,
      models: allModels,
      availableProviderIds: new Set(["provider-b", "provider-c"]),
      visitedRoutes: [],
      currentHop: 0,
      maxHops: 2,
      fastModeSupported: true
    })).toMatchObject({ providerId: "provider-b", modelId: "reasoner" });
    expect(pickSessionRuntimeFallback({
      current: baseline,
      models: allModels,
      availableProviderIds: new Set(["provider-b", "provider-c"]),
      visitedRoutes: ["pi\0provider-b\0reasoner"],
      currentHop: 1,
      maxHops: 2,
      fastModeSupported: true
    })).toBeUndefined();
    expect(pickSessionRuntimeFallback({
      current: baseline,
      models: allModels,
      availableProviderIds: new Set(["provider-b", "provider-c"]),
      visitedRoutes: [],
      currentHop: 2,
      maxHops: 2,
      fastModeSupported: true
    })).toBeUndefined();
  });
  it("keeps Codex on its current wire protocol even when another route has the same model ID", () => {
    const input = { current: baseline, availableProviderIds: new Set(["provider-b"]), visitedRoutes: [], currentHop: 0, maxHops: 2, fastModeSupported: true, requireMatchingApi: true };
    expect(pickSessionRuntimeFallback({ ...input, models: [{ ...models[0], api: "openai-responses" }, { ...models[1], api: "anthropic-messages" }] })).toBeUndefined();
    expect(pickSessionRuntimeFallback({ ...input, models: [{ ...models[1], api: "openai-responses" }] })).toBeUndefined();
    expect(pickSessionRuntimeFallback({ ...input, models: models.map(model => ({ ...model, api: "openai-responses" })) })).toMatchObject({ providerId: "provider-b" });
    expect(pickSessionRuntimeFallback({ ...input, currentApi: "openai-responses", models: [{ ...models[1], api: "openai-responses" }] })).toMatchObject({ providerId: "provider-b" });
  });
});
