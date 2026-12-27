import { OperationalStore, RevisionConflictError } from "@joko/store";
import { create } from "@bufbuild/protobuf";
import { BackendModelAccessUpdateSchema, ModelRouteRefListSchema, TaskModelGroupSchema, TaskModelGroupStrategy, toAuxiliaryTextRef } from "@joko/contracts";
import type { NativeTextInferenceInput } from "@joko/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AUXILIARY_TEXT_SETTING_KEY, AuxiliaryTextRouting, type AuxiliaryTextRoutingOptions, type AuxiliaryTextRunOptions } from "./auxiliary-text-routing.js";
import { ProviderGroupDirectory } from "./provider-group-directory.js";
import { ProviderGroupQuotaReader } from "./provider-group-quota.js";
import { TaskModelGroups } from "./task-model-groups.js";
import { applySetupAuxiliaryModels } from "./setup-model-settings.js";
import { writeBackendModelAccess } from "./backend-model-access.js";
import { createModelRouteCatalog, requestManagedTextInference, type ModelRouteRef, type ManagedTextInferenceInput } from "./personalization-inference.js";
import { ConnectionManager } from "./connection-manager.js";
import { RuntimeGovernanceSettingsRepository } from "./runtime-governance-settings.js";
import { SessionHelperSettings } from "./session-helper-settings.js";
import type { SessionHost } from "./session-host.js";

const resources: { store: OperationalStore; routing: AuxiliaryTextRouting }[] = [];
afterEach(() => {
  for (const { store, routing } of resources.splice(0)) { routing.dispose(); store.close(); }
  vi.restoreAllMocks();
});

describe("AuxiliaryTextRouting", () => {
  it("expands only the scheduled local members in dry-run quota order, probes once and deduplicates all fallbacks", async () => {
    let hour = 11;
    const fetch = vi.fn(async () => undefined);
    const f = await reviewedSettings(store => {
      const ownerGeneration = () => "owner";
      const base = { backendId: "backend-a", nativeBackendId: "backend-a", providerId: "provider-a", providerName: "Provider",
        models: store.getBackend("backend-a").descriptor.models, displayName: "This computer", available: true, remotelyEnabled: true,
        assertCurrent: () => {}, nodeId: "local", agentKind: "pi", kind: "local" as const, key: "local" };
      const directory = new ProviderGroupDirectory({ ownerGeneration, running: () => 0,
        quotas: new ProviderGroupQuotaReader({ readLocal: fetch, readRemote: fetch }),
        sources: () => [base, { ...base, key: "remote", kind: "device", nodeId: "peer" },
          { ...base, key: "extension", agentKind: "plugin-acp" }] });
      const groups = new TaskModelGroups({ store, ownerId: "owner", directory, ownerGeneration, modelEnabled: () => true,
        now: () => new Date(2026, 2, 1, hour).getTime() });
      const slot = (key: string, sourceKey = "local") => ({ source: { sourceKey, ...ref(key) } });
      groups.save(0n, [
        create(TaskModelGroupSchema, { groupId: "titles", name: "Quick titles", strategy: TaskModelGroupStrategy.ORDERED,
          candidates: [slot("d")], schedules: [{ startHour: 10, endHour: 12, useGroupId: "day" }] }),
        create(TaskModelGroupSchema, { groupId: "day", name: "Day", strategy: TaskModelGroupStrategy.HEADROOM,
          candidates: [slot("c", "remote"), slot("c", "extension"), { ...slot("c"), disabled: true }, slot("a"), slot("b")] })
      ]);
      return { groups, cachedQuota: route => ({ limited: false, headroom: route.modelId === "model-b" ? 95 : 10 }) };
    });
    const { call, routing, request: select, store, infer, approve } = f;
    const { section } = select();
    const result = await call("get_app_settings", { section }) as { options: { id: string; taskModelGroupId?: string }[] };
    expect(result.options).toContainEqual(expect.objectContaining({ taskModelGroupId: "titles", groupName: "Quick titles", available: true }));
    expect(routing.snapshot().automaticModels).toEqual([ref("a"), ref("b"), ref("c")]);
    const update = select("titles", "a", "d");
    await call("update_app_settings", update, 1);
    expect(approve.mock.calls[0]?.[0].summary).toMatch(/titles.*testModel.*model-b/u);
    expect(infer.mock.calls.map(([input]) => input.route.modelId)).toEqual(["model-b", "model-a", "model-d"]);
    expect(routing.configuredModels().models?.[0]).toEqual({ backendId: "", providerId: "", modelId: "", taskModelGroupId: "titles" });
    const plan = routing.capture();
    expect(plan.models).toEqual([ref("b"), ref("a"), ref("d")]);
    infer.mockClear().mockResolvedValueOnce("bad");
    await expect(routing.run(plan, request())).resolves.toMatchObject({ status: "ok" });
    expect(infer.mock.calls.map(([input]) => input.route.modelId)).toEqual(["model-b", "model-a"]);
    infer.mockClear().mockResolvedValueOnce("bad\nprobe");
    await expect(call("update_app_settings", select("titles"), 2)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(infer).toHaveBeenCalledOnce();
    hour = 13;
    expect(routing.isCurrent(plan)).toBe(false);
    expect(routing.capture().models).toEqual([ref("d"), ref("a")]);
    expect(fetch).not.toHaveBeenCalled();
    expect(store.findSetting("service", "owner", "task-model-group-rotation")).toBeUndefined();
    expect(store.findSetting("service", "owner", "task-model-group-weights")).toBeUndefined();
  });

  it("uses only the explicitly reviewed native account, fences its generation and excludes it from setup migration", async () => {
    let generation: string | undefined = "private-account-generation";
    const inferNativeText = vi.fn(async (input: NativeTextInferenceInput) => {
      input.assertCurrent();
      input.assertModelAllowed("provider-a", "model-a");
      return "valid native response";
    });
    const native = {
      localOpenAiSubscriptionGeneration: (_provider: string, model: string) => model === "model-a" ? generation : undefined,
      captureNativeSubscriptionAuthority: async () => ({ accountKey: "private-account-key", assertCurrent: () => {} }),
      inferNativeText
    };
    const f = await reviewedSettings(() => ({ native: () => native }));
    const { routing, call, infer, approve } = f;
    const state = routing.snapshot(), selected = { ...ref("a"), nativeAccount: true } as const;
    expect(state.automaticModels).toEqual([ref("a"), ref("b"), ref("c")]);
    expect(JSON.stringify(state, bigintJson)).not.toContain("private-account");
    expect(() => applySetupAuxiliaryModels(routing, create(ModelRouteRefListSchema, {
      values: [toAuxiliaryTextRef(selected, state.runtimeRevision)] }))).toThrow(/unavailable/u);
    const update = f.request("native-a");
    expect(update.patch.models[0]).not.toBe(f.ids.a);
    approve.mockImplementationOnce(async () => { generation = "changed"; return true; });
    await expect(call("update_app_settings", update, 1)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(inferNativeText).not.toHaveBeenCalled();
    await call("update_app_settings", f.request("native-a"), 2);
    expect(inferNativeText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: "provider-a", modelId: "model-a", maxTokens: 32 }));
    expect(routing.configuredModels().models).toEqual([selected]);
    expect(approve.mock.calls.at(-1)?.[0].summary).toContain("nativeAccount");
    const plan = routing.capture();
    await expect(routing.run(plan, request())).resolves.toEqual({ status: "ok", text: "valid native response" });
    inferNativeText.mockImplementationOnce(async () => { generation = undefined; return "valid stale"; });
    await expect(routing.run(plan, request())).resolves.toEqual({ status: "stale" });
    await expect(routing.run(routing.capture(), request())).resolves.toEqual({ status: "unavailable" });
    expect(infer).not.toHaveBeenCalled();
    expect(routing.snapshot().options).toContainEqual(expect.objectContaining({ route: selected, available: false }));
  });

  it("tests each approved choice once in order with fixed text, stores no provider response, and resets without an inference", async () => {
    const f = await reviewedSettings();
    const { call, routing, infer, approve, request } = f;
    const before = routing.capture();
    const update = request("d", "b", "c");
    for (const patch of [{ models: [f.ids.a, f.ids.a] }, { models: [f.ids.a, f.ids.b, f.ids.c, f.ids.d] },
      { models: ["aux-" + "0".repeat(64)] }, { models: [f.ids.a], prompt: "custom" }]) {
      await expect(call("update_app_settings", { ...update, patch })).rejects.toMatchObject({ code: "INVALID_ARGS" });
    }
    expect(approve).not.toHaveBeenCalled();
    approve.mockResolvedValueOnce(false);
    await expect(call("update_app_settings", update, 1)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(infer).not.toHaveBeenCalled();
    infer.mockResolvedValue("A private response for testing");
    for (const replayed of [false, true]) {
      const saved = await call("update_app_settings", update, 2);
      expect(saved).toMatchObject({ replayed, value: update.patch });
      expect(JSON.stringify(saved)).not.toMatch(/private response|generation|provider\.invalid/u);
    }
    expect(approve).toHaveBeenCalledTimes(2);
    expect(approve.mock.calls.at(-1)?.[0].summary).toMatch(/Charges may apply.*model-d.*model-b.*model-c/su);
    expect(infer.mock.calls.map(([input]) => input.route.modelId)).toEqual(["model-d", "model-b", "model-c"]);
    for (const [input] of infer.mock.calls) {
      expect(input).toMatchObject({ stopOnUnknownOutcome: true, maxTokens: 32, user: "A successful connection test for an auxiliary model." });
      expect(input.timeoutMs).toBeLessThanOrEqual(12_000);
    }
    expect(routing.isCurrent(before)).toBe(false);
    expect(routing.capture().models).toEqual([ref("d"), ref("b"), ref("c")]);
    const { section, expectedRevision } = request();
    await expect(call("reset_app_settings", { section, expectedRevision }, 3)).resolves.toMatchObject({ value: { models: [] } });
    expect(routing.snapshot().models).toEqual([]);
    expect(infer).toHaveBeenCalledTimes(3);
  });

  it.each(["declined", "uncertain", "source", "revoke", "newer"] as const)(
    "keeps the previous chain and never redispatches a failed auxiliary connection test at %s", async boundary => {
      const f = await reviewedSettings();
      const { routing, store, call, infer, connection, request } = f;
      store.transaction(() => routing.replace([ref("c")], 0n));
      const body = request("a", "b", "d");
      infer.mockImplementationOnce(async input => {
        expect(input.route.modelId).toBe("model-a");
        if (boundary === "source") f.fixture.credentialGeneration++;
        if (boundary === "revoke") store.revokeConnection(connection.id);
        if (boundary === "newer") store.transaction(() => routing.replace([ref("d")], routing.snapshot().revision));
        if (boundary === "uncertain") return requestManagedTextInference({ ...input,
          fetch: vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("lost headers")) });
        return "valid";
      });
      infer.mockResolvedValueOnce("invalid\nmultiline");
      if (boundary === "uncertain") await expect(call("update_app_settings", body, 1)).rejects.toMatchObject({ code: "DELIVERY_UNKNOWN" });
      else await expect(call("update_app_settings", body, 1)).rejects.toThrow();
      await expect(call("update_app_settings", body, 1)).rejects.toThrow();
      expect(infer).toHaveBeenCalledTimes(boundary === "declined" ? 2 : 1);
      expect(routing.snapshot().models).toEqual([ref(boundary === "newer" ? "d" : "c")]);
      expect(store.findOperation("helper-settings-" + "1".padStart(64, "0"))).toMatchObject({ status: "failed" });
    });

  it("paginates safe options only and rechecks access during review, even if a disabled route has already returned", async () => {
    const f = await reviewedSettings();
    const { store, approve, call, request, infer } = f;
    const old = store.getBackend("backend-a").descriptor;
    store.upsertBackend({ ...old, models: [...old.models,
      ...Array.from({ length: 44 }, (_, i) => ({ ...old.models[0]!, modelId: "extra-" + i })),
      { ...old.models[0]!, modelId: "https://private.example" }] });
    const { section } = request();
    const first = await call("get_app_settings", { section }) as { nextCursor: string; options: unknown[] };
    expect(first.options).toHaveLength(32);
    const next = await call("get_app_settings", { section, cursor: first.nextCursor }) as { options: unknown[] };
    expect(next.options).toHaveLength(16);
    expect(JSON.stringify([first, next])).not.toMatch(/generation|https:|private\.example/u);
    approve.mockImplementationOnce(async () => {
      for (const enabled of [false, true]) writeBackendModelAccess(store, "backend-a",
        create(BackendModelAccessUpdateSchema, { providerId: "provider-a", enabled }));
      return true;
    });
    await expect(call("update_app_settings", request("b"), 2)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(call("get_app_settings", { section, cursor: first.nextCursor })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(infer).not.toHaveBeenCalled();
  });

  it("bounds automatic work planning to eight seconds with five seconds for the first candidate and only the remaining fallback budget", async () => {
    const { routing, infer } = setup(); let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    infer.mockImplementationOnce(async input => { expect(input.timeoutMs).toBe(5_000); now += 5_000; return "malformed"; })
      .mockImplementationOnce(async input => { expect(input.timeoutMs).toBe(3_000); now += 3_000; return "malformed"; });
    await expect(routing.run(routing.capture(), { ...request(), totalTimeoutMs: 8_000, firstAttemptTimeoutMs: 5_000 })).resolves.toEqual({ status: "exhausted" });
    expect(infer).toHaveBeenCalledTimes(2);
  });
  it("uses explicit backend defaults then stable exact routes without creating a stored override", () => {
    const fixture = setup();
    const { store, routing } = fixture;
    store.setSetting("service", "orchestrator", "settings.backend.backend-a", {
      defaultModel: { model: { providerId: "provider-a", modelId: "model-c" }, effortId: "", fastMode: false }
    });
    expect(routing.snapshot().automaticModels).toEqual([ref("c"), ref("a"), ref("b")]);
    expect(store.findSetting("service", "orchestrator", AUXILIARY_TEXT_SETTING_KEY)).toBeUndefined();
    const plan = routing.capture();
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.models)).toBe(true);
    expect(Object.isFrozen(plan.models[0])).toBe(true);
    expect(plan.models).toEqual([ref("c"), ref("a"), ref("b")]);
    expect(routing.isCurrent({ ...plan })).toBe(false);
    expect(JSON.stringify(routing.snapshot(), bigintJson)).not.toContain("private-credential-generation");
  });

  it("compares revisions atomically and keeps reset revisions while preserving already observed postcommit plans", () => {
    const { store, routing } = setup();
    const initial = routing.capture();
    store.transaction(() => routing.replace([ref("b")], 0n));
    const saved = routing.snapshot();
    const current = routing.capture();
    routing.invalidate();
    expect(routing.isCurrent(current)).toBe(true);
    expect(routing.isCurrent(initial)).toBe(false);
    expect(() => store.transaction(() => routing.replace([ref("c")], 0n))).toThrow(RevisionConflictError);
    expect(() => store.transaction(() => { routing.replace([ref("c")], saved.revision); throw new Error("rollback"); })).toThrow("rollback");
    expect(routing.isCurrent(current)).toBe(true);
    store.transaction(() => routing.replace([], saved.revision));
    expect(routing.snapshot()).toMatchObject({ models: [] });
    expect(routing.snapshot().revision).toBeGreaterThan(saved.revision);
    expect(() => store.transaction(() => routing.replace([ref("c")], 0n))).toThrow(RevisionConflictError);
    expect(store.findSetting("service", "orchestrator", AUXILIARY_TEXT_SETTING_KEY)?.value).toEqual({ models: [] });
  });

  it("rejects malformed or duplicate choices and fails closed on malformed current storage", async () => {
    const { store, routing, infer } = setup();
    for (const models of [[ref("a"), ref("a")], [ref("a"), ref("b"), ref("c"), ref("d")], [ref("missing")], [{ ...ref("a"), backendId: " backend-a" }]]) {
      expect(() => store.transaction(() => routing.replace(models, 0n))).toThrow(RangeError);
    }
    store.setSetting("service", "orchestrator", AUXILIARY_TEXT_SETTING_KEY, { models: [ref("a")], unexpected: true });
    expect(routing.snapshot()).toMatchObject({ available: false, unavailableReason: "Auxiliary text settings are invalid." });
    await expect(routing.run(routing.capture(), request())).resolves.toEqual({ status: "unavailable" });
    expect(infer).not.toHaveBeenCalled();
    const revision = routing.snapshot().revision;
    store.transaction(() => routing.replace([ref("b")], revision));
    expect(routing.snapshot()).toMatchObject({ models: [ref("b")], available: true });
  });

  it("exhausts only the ordered custom chain and validates each response before selecting a winner", async () => {
    const { store, routing, infer } = setup();
    store.transaction(() => routing.replace([ref("c"), ref("b"), ref("d")], 0n));
    infer.mockResolvedValueOnce("malformed").mockRejectedValueOnce(new Error("private provider failure")).mockResolvedValueOnce("valid result");
    await expect(routing.run(routing.capture(), request())).resolves.toEqual({ status: "ok", text: "valid result" });
    expect(infer.mock.calls.map(([input]) => input.route.modelId)).toEqual(["model-c", "model-b", "model-d"]);
    infer.mockClear().mockResolvedValue("malformed");
    await expect(routing.run(routing.capture(), request())).resolves.toEqual({ status: "exhausted" });
    expect(infer.mock.calls.map(([input]) => input.route.modelId)).toEqual(["model-c", "model-b", "model-d"]);
  });

  it.each(["before headers", "during the body"] as const)(
    "keeps ordered fallback for a known rejection and stops a paid review when the connection drops %s", async phase => {
      const { store, routing, infer } = setup();
      store.transaction(() => routing.replace([ref("a"), ref("b"), ref("c")], 0n));
      const dropped = new Error("The remote connection dropped.");
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response("", { status: 403 }));
      if (phase === "before headers") fetch.mockRejectedValueOnce(dropped);
      else fetch.mockResolvedValueOnce(new Response(new ReadableStream({ start: controller => controller.error(dropped) })));
      infer.mockImplementation(input => requestManagedTextInference({ ...input, fetch }));
      await expect(routing.run(routing.capture(), { ...request(), stopOnUnknownOutcome: true }))
        .resolves.toEqual({ status: "outcome_unknown" });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(infer.mock.calls.map(([input]) => input.route.modelId)).toEqual(["model-a", "model-b"]);
    }
  );

  it("keeps unavailable selected identities visible but never dispatches disabled routes", async () => {
    const { store, routing, infer } = setup();
    store.transaction(() => routing.replace([ref("b"), ref("c")], 0n));
    store.setSetting("service", "orchestrator", "settings.model_access.backend-a", {
      disabledProviderIds: [], disabledModels: [{ providerId: "provider-a", modelId: "model-b" }]
    });
    expect(routing.snapshot().options.find((option) => option.route.modelId === "model-b")).toMatchObject({ available: false });
    await expect(routing.run(routing.capture(), request())).resolves.toMatchObject({ status: "ok" });
    expect(infer.mock.calls.map(([input]) => input.route.modelId)).toEqual(["model-c"]);
    store.setSetting("service", "orchestrator", "settings.backend.backend-a", { enabled: false });
    infer.mockClear();
    await expect(routing.run(routing.capture(), request())).resolves.toEqual({ status: "unavailable" });
    expect(infer).not.toHaveBeenCalled();
    const snapshot = routing.snapshot();
    store.transaction(() => routing.replace([ref("b")], snapshot.revision));
    expect(routing.snapshot().models).toEqual([ref("b")]);
  });

  it.each(["signal", "dispose", "config", "provider", "credential", "access", "owner"] as const)(
    "retires an in-flight result across %s without attempting a fallback", async (boundary) => {
      const fixture = setup();
      const { store, routing, infer } = fixture;
      store.transaction(() => routing.replace([ref("a"), ref("b")], 0n));
      const first = deferred<string>();
      infer.mockReturnValueOnce(first.promise);
      const cancellation = new AbortController();
      let current = true;
      const plan = routing.capture();
      const pending = routing.run(plan, { ...request(), signal: cancellation.signal, stillCurrent: () => current });
      expect(infer).toHaveBeenCalledOnce();
      if (boundary === "signal") cancellation.abort();
      else if (boundary === "dispose") routing.dispose();
      else if (boundary === "config") {
        store.transaction(() => routing.replace([], routing.snapshot().revision));
        store.transaction(() => routing.replace([ref("a"), ref("b")], routing.snapshot().revision));
        routing.invalidate();
      } else if (boundary === "provider") { fixture.generation += 1; routing.invalidate(); }
      else if (boundary === "credential") { fixture.credentialGeneration += 1; routing.invalidate(); }
      else if (boundary === "access") {
        store.setSetting("service", "orchestrator", "settings.model_access.backend-a", { disabledProviderIds: ["provider-a"], disabledModels: [] });
        store.setSetting("service", "orchestrator", "settings.model_access.backend-a", { disabledProviderIds: [], disabledModels: [] });
        routing.invalidate();
      } else current = false;
      first.resolve("valid late result");
      await expect(pending).resolves.toEqual({ status: boundary === "signal" || boundary === "dispose" ? "cancelled" : "stale" });
      expect(infer).toHaveBeenCalledOnce();
    }
  );

  it.each([1_000, 300_000])("bounds attempts and the full chain for a %i ms caller even when inference ignores cancellation", async (timeoutMs) => {
    const timeouts: { milliseconds: number; controller: AbortController }[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
      const controller = new AbortController();
      timeouts.push({ milliseconds, controller });
      return controller.signal;
    });
    const { store, routing, infer } = setup();
    store.transaction(() => routing.replace([ref("a"), ref("b"), ref("c")], 0n));
    infer.mockReturnValue(new Promise<string>(() => undefined));
    const pending = routing.run(routing.capture(), { ...request(), timeoutMs });
    expect(timeouts.map((timeout) => timeout.milliseconds)).toEqual([60_000, Math.min(timeoutMs, 20_000)]);
    expect(infer.mock.calls[0]![0].timeoutMs).toBe(Math.min(timeoutMs, 20_000));
    timeouts[1]!.controller.abort();
    await vi.waitFor(() => expect(infer).toHaveBeenCalledTimes(2));
    timeouts[0]!.controller.abort();
    await expect(pending).resolves.toEqual({ status: "exhausted" });
    expect(infer).toHaveBeenCalledTimes(2);
  });

  it("does not retire a fresh flight when postcommit invalidation observes the same configuration", async () => {
    const { store, routing, infer } = setup();
    store.transaction(() => routing.replace([ref("b")], 0n));
    const fresh = routing.capture();
    const result = deferred<string>();
    infer.mockReturnValueOnce(result.promise);
    const pending = routing.run(fresh, request());
    routing.invalidate();
    expect(infer.mock.calls[0]![0].signal?.aborted).toBe(false);
    result.resolve("valid current result");
    await expect(pending).resolves.toMatchObject({ status: "ok" });
  });

  it("keeps an unobserved disable and restore retired through the durable access revision", () => {
    const { store, routing } = setup();
    const plan = routing.capture();
    store.runOperation({ id: "disable-model", kind: "updateBackendSettings", body: { enabled: false } }, (transaction) => {
      writeBackendModelAccess(transaction, "backend-a", create(BackendModelAccessUpdateSchema, { providerId: "provider-a", enabled: false }));
      return { accepted: true };
    });
    store.runOperation({ id: "enable-model", kind: "updateBackendSettings", body: { enabled: true } }, (transaction) => {
      writeBackendModelAccess(transaction, "backend-a", create(BackendModelAccessUpdateSchema, { providerId: "provider-a", enabled: true }));
      return { accepted: true };
    });
    expect(routing.snapshot().automaticModels).toEqual(plan.models);
    expect(routing.isCurrent(plan)).toBe(false);
    expect(store.findSetting("service", "orchestrator", "settings.model_access.backend-a")?.value).toMatchObject({
      disabledProviderIds: [], disabledModels: []
    });
  });
});

type Sources = (store: OperationalStore) => Pick<AuxiliaryTextRoutingOptions, "groups" | "native" | "cachedQuota">;

async function reviewedSettings(sources?: Sources) {
  const fixture = setup(sources), { store, routing } = fixture;
  const connections = new ConnectionManager(store);
  const challenge = connections.issuePairing("owner", { id: "owner", defaultName: "Owner", kind: "web" });
  const { connection } = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "owner" });
  const approve = vi.fn<SessionHost["requestOwnerToolApproval"]>(async () => true);
  const service = new SessionHelperSettings({ store, approve, locale: () => "en", archive: () => undefined, auxiliary: () => routing,
    governance: new RuntimeGovernanceSettingsRepository({ store, now: Date.now }), applyPriority: async () => {} });
  const call = (name: string, args: Record<string, unknown>, index = 0) => service.call(name, args, {
    sessionId: "task", targetId: "private-target", generation: 1, inputQueueItem: { id: "queue", runId: "run", attemptId: "attempt" },
    requestIdentity: index.toString(16).padStart(64, "0"), effectIdentity: index.toString(16).padStart(64, "a")
  }, { connection, canUpdate: true, assertCurrent: () => {} });
  const section = "auxiliary-models";
  const { options } = await call("get_app_settings", { section }) as { options: {
    id: string; modelId: string; taskModelGroupId?: string; nativeAccount?: boolean
  }[] };
  const ids = Object.fromEntries(options.map(row => [row.taskModelGroupId ?? ((row.nativeAccount ? "native-" : "") + row.modelId.slice(6)), row.id]));
  const request = (...models: string[]) => ({ section, expectedRevision: routing.review().reviewRevision,
    patch: { models: models.map(key => ids[key]) } });
  return { ...fixture, fixture, approve, connection, request, call, ids };
}

function setup(sources?: Sources) {
  const store = new OperationalStore(":memory:");
  const fixture = { generation: 1, credentialGeneration: 1 };
  store.upsertBackend({
    id: "backend-a", adapterKind: "fixture", instanceGeneration: 1, displayName: "Backend",
    version: "test", health: "healthy", installationState: "installed", authenticationState: "authenticated",
    capabilities: new Map([["provider.managed_catalog", { key: "provider.managed_catalog", supported: true }]]),
    models: ["a", "b", "c", "d"].map((id) => ({
      providerId: "provider-a", modelId: `model-${id}`, displayName: id, api: "openai-completions",
      contextWindow: 8192, maxOutputTokens: 1024, supportsImages: false, thinkingLevels: [],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    })), tools: [], diagnostics: []
  });
  const providers = {
    get generation() { return fixture.generation; },
    listManaged: () => [],
    hasInferenceModel: () => true,
    describeInferenceRoute: () => ({ generationId: `private-credential-generation-${fixture.credentialGeneration}` }),
    resolveInferenceRoute: (backendId: string, providerId: string, modelId: string) => ({
      backendId, providerId, modelId, generationId: "config-generation", baseUrl: "https://provider.invalid/v1",
      api: "openai-completions" as const, headers: {}, supportsImages: false
    })
  };
  const infer = vi.fn(async (_input: ManagedTextInferenceInput) => "valid result");
  const routing = new AuxiliaryTextRouting({ store, routes: createModelRouteCatalog(store, providers), providers, infer, ...sources?.(store) });
  resources.push({ store, routing });
  return Object.assign(fixture, { store, routing, infer });
}

function ref(suffix: string): ModelRouteRef {
  return { backendId: "backend-a", providerId: "provider-a", modelId: `model-${suffix}` };
}

function request(): AuxiliaryTextRunOptions {
  return { system: "Generate one line.", user: "Context", maxTokens: 64, timeoutMs: 20_000,
    validate: (raw) => raw.startsWith("valid") ? raw : undefined };
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((accept) => { resolve = accept; }), resolve: (value) => resolve(value) };
}

function bigintJson(_key: string, value: unknown): unknown { return typeof value === "bigint" ? value.toString() : value; }
