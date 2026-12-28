import { randomUUID } from "node:crypto";
import { appDefaultModelRouteId, MemoryTidyFailureReason, MemoryTidyOutcome, MemoryTidyTrigger } from "@joko/contracts";
import { JokoError, type NativeTextInferenceInput, type ProviderAccountUsageSnapshot } from "@joko/core";
import { OperationalStore } from "@joko/store";
import { afterEach, expect, it, vi } from "vitest";
import { GlobalMemoryTidy, TidyInferenceError, type TidyHome } from "./global-memory-tidy.js";
import { tidyStatus } from "./global-memory-tidy-contract.js";
import { createTidyInference } from "./global-memory-tidy-routes.js";
import { ProviderGroupDirectory, type ProviderGroupDirectorySource } from "./provider-group-directory.js";
import { ProviderGroupQuotaReader } from "./provider-group-quota.js";
import { InferenceFailure } from "./personalization-inference.js";

const stores: OperationalStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });
const day = 86_400_000;
function routes() {
  const choice = (backendId: string, modelId: string) => {
    const ref = { backendId, providerId: "provider", modelId };
    return { ...ref, id: appDefaultModelRouteId(ref), effort: "", fastMode: false, efforts: [], supportsFastMode: false, instanceGeneration: 7 };
  };
  const first = choice("first", "standard"), preferred = choice("second", "preferred"), third = choice("second", "small");
  const picker = { generation: randomUUID(), current: preferred, choices: [first, preferred, preferred, third] };
  const source = (backendId: string, agentKind: string): ProviderGroupDirectorySource => ({
    key: backendId, backendId, nativeBackendId: backendId, nativeBackendInstanceGeneration: 7, providerId: "provider",
    kind: "local", nodeId: "local", displayName: "Local", providerName: "Provider", agentKind, available: true, remotelyEnabled: false,
    accessKind: "subscription", assertCurrent: vi.fn(),
    models: picker.choices.filter(row => row.backendId === backendId).map(row => ({ providerId: row.providerId, modelId: row.modelId,
      displayName: row.modelId, api: "text", contextWindow: 8192, maxOutputTokens: 4096, supportsImages: false, thinkingLevels: [], cost: {} }))
  });
  const sources = [source("first", "pi"), source("second", "codex")];
  const readLocal = vi.fn<ProviderGroupQuotaReader["options"]["readLocal"]>(async () => undefined);
  const readRemote = vi.fn(), modelEnabled = vi.fn(() => true);
  const directory = new ProviderGroupDirectory({ sources: () => sources, modelEnabled, ownerGeneration: () => "owner",
    quotas: new ProviderGroupQuotaReader({ readLocal, readRemote, now: () => 10_000 }), running: () => 0 });
  const infer = vi.fn(async (_id: string, _input: NativeTextInferenceInput) => "NO_CHANGES"), ready = vi.fn(() => true);
  const run = createTidyInference({ directory, defaults: { reviewPartnerDefaults: () => picker }, infer, ready, system: "Review" });
  const controller = new AbortController();
  return { picker, sources, infer, ready, readLocal, readRemote, modelEnabled, controller,
    execute: () => run("Private home", controller.signal, () => {}, 360_000) };
}
it("uses the current local tidy route unless the exact model window is exhausted and coalesces account reads", async () => {
  const f = routes();
  const usage: ProviderAccountUsageSnapshot = { providerId: "provider", observedAt: 10_000,
    modelWindows: [{ modelId: "preferred", displayName: "Selected", window: { usedPercent: 100, resetAt: 20_000 } }] };
  f.readLocal.mockImplementation(async member => member.backendId === "second" ? usage : undefined);
  await f.execute();
  expect(f.readLocal).toHaveBeenCalledTimes(2);
  expect(f.infer).toHaveBeenCalledExactlyOnceWith("first", expect.objectContaining({ modelId: "standard", purpose: "memory_tidy" }));
  f.readLocal.mockRejectedValue(new Error("quota offline"));
  await f.execute();
  expect(f.infer).toHaveBeenLastCalledWith("second", expect.objectContaining({ modelId: "preferred" }));
  expect(f.readRemote).not.toHaveBeenCalled();
});
it.each(["device", "share", "plugin-acp", "hosted", "disabled"] as const)("never releases tidy input to a %s route", async kind => {
  const f = routes();
  if (kind === "disabled") f.modelEnabled.mockReturnValue(false);
  else f.sources.splice(0, 2, ...f.sources.map(source => kind === "device" || kind === "share" ? { ...source, kind } : { ...source, agentKind: kind }));
  await expect(f.execute()).rejects.toMatchObject({ reason: "no-model" });
  expect(f.infer).not.toHaveBeenCalled(); expect(f.readLocal).not.toHaveBeenCalled(); expect(f.readRemote).not.toHaveBeenCalled();
});
it("distinguishes an unready local service from an empty model list and skips quota for a single route", async () => {
  const f = routes(); f.ready.mockReturnValue(false);
  await expect(f.execute()).rejects.toMatchObject({ reason: "not-ready" });
  f.ready.mockReturnValue(true); f.picker.choices.splice(1); await f.execute();
  expect(f.infer).toHaveBeenCalledExactlyOnceWith("first", expect.objectContaining({ modelId: "standard" }));
  expect(f.readLocal).not.toHaveBeenCalled();
});
it.each(["picker", "revoked", "replaced", "aborted"] as const)("stops before dispatch when quota inspection ends with the original route %s", async change => {
  const f = routes();
  f.readLocal.mockImplementationOnce(async () => {
    if (change === "picker") f.picker.generation = randomUUID();
    if (change === "revoked") f.modelEnabled.mockReturnValue(false);
    if (change === "replaced") f.sources[1] = { ...f.sources[1]!, nativeBackendInstanceGeneration: 8 };
    if (change === "aborted") f.controller.abort();
    throw new Error("quota unavailable");
  });
  await expect(f.execute()).rejects.toThrow(); expect(f.infer).not.toHaveBeenCalled();
});
const limited = (phase: string, stateMayHaveChanged: boolean) => new JokoError({ code: "USAGE_LIMIT", message: "Limit", phase,
  stateMayHaveChanged, retryable: false, recovery: "Wait" });
it("tries each distinct local model once only after a definite pre-start limit and preserves the limited outcome", async () => {
  const f = routes();
  f.infer.mockRejectedValue(limited("session_start", false));
  await expect(f.execute()).rejects.toMatchObject({ reason: "usage-limited" });
  expect(f.infer.mock.calls.map(([id, input]) => [id, input.modelId])).toEqual([["second", "preferred"], ["first", "standard"], ["second", "small"]]);
});
it.each([limited("turn", false), limited("session_start", true), new InferenceFailure("HTTP_429"), new InferenceFailure("TIMEOUT"),
  new Error("USAGE_LIMIT")])("does not resend tidy input after an uncertain or terminal failure %#", async error => {
  const f = routes(); f.infer.mockRejectedValueOnce(error);
  await expect(f.execute()).rejects.toThrow(); expect(f.infer).toHaveBeenCalledOnce();
});
function setup() {
  const store = new OperationalStore(":memory:"); stores.push(store);
  const owner = store.createConnection({ id: "desktop", name: "Desktop", authKeyDigest: "private-digest" });
  let time = 30 * day;
  const inputs: TidyHome[] = [], prepare = vi.fn(async () => ({ input: {}, apply: vi.fn(async () => 1) }));
  const home = (id: string, patch: Partial<TidyHome> = {}): TidyHome => ({ id, name: id, targetId: "home-" + id, outline: "", humanMessages: 0,
    changedMemory: 0, changedSkills: 0, coreBytes: 0, memoryEnabled: true, assertCurrent() {}, prepare, concurrentActivity: () => false, ...patch });
  const infer = vi.fn(async (_prompt: string, _signal: AbortSignal, _check: () => void, _timeout: number): Promise<string> => "NO_CHANGES");
  const homes = vi.fn(async (_baseline: number, _marks: unknown) => inputs);
  const options = { store, now: () => time, homes, globalSkills: async () => [{ name: "global", description: "read only", updatedAt: 1 }], infer };
  const runtime = new GlobalMemoryTidy(options);
  return { runtime, store, owner, home, inputs, homes, infer, prepare, options, advance: (ms: number) => { time += ms; }, now: () => time };
}
it("keeps a stable starting watermark, checks real backlog without inference, and selects at most four local Homes in one call", async () => {
  const s = setup();
  s.inputs.push(s.home("a", { humanMessages: 29 }), s.home("off", { memoryEnabled: false, humanMessages: 30, coreBytes: 3000 }));
  expect(s.runtime.status()).toMatchObject({ cadence: "weekly", customized: false, running: false });
  expect(await s.runtime.automatic()).toMatchObject({ outcome: "skipped" }); expect(s.prepare).not.toHaveBeenCalled(); expect(s.infer).not.toHaveBeenCalled();
  expect(s.runtime.status().recentRuns).toEqual([]);
  s.advance(day);
  s.inputs.splice(0, 2, s.home("less", { changedSkills: 1 }), s.home("messages", { humanMessages: 30 }), s.home("large", { coreBytes: 2049 }),
    s.home("memory", { changedMemory: 7 }), s.home("skills-only", { memoryEnabled: false, changedSkills: 4 }));
  expect(await s.runtime.automatic()).toMatchObject({ outcome: "idle" });
  const prompt = JSON.parse(s.infer.mock.calls[0]![0]);
  expect(prompt.candidates.map((entry: { id: string }) => entry.id)).toEqual(["messages", "large", "memory", "skills-only"]);
  expect(prompt.globalSkills).toHaveLength(1); expect(prompt.changedGlobalSkills).toEqual(["global"]);
  expect(s.prepare).toHaveBeenCalledTimes(4); expect(s.infer).toHaveBeenCalledTimes(1);
  expect(s.homes.mock.calls[1]![0]).toBe(s.homes.mock.calls[0]![0]);
  const reopened = new GlobalMemoryTidy(s.options);
  expect((await reopened.automatic()).summary).toBe("cadence-not-due");
  s.advance(7 * day); s.inputs.splice(0, 5, s.home("memory", { changedMemory: 1 }));
  expect((await reopened.automatic()).summary).toBe("no-backlog");
  s.advance(7 * day); expect((await reopened.automatic()).outcome).toBe("idle");
  expect(JSON.parse(s.infer.mock.calls.at(-1)![0]).changedGlobalSkills).toEqual([]);
});
it("allows manual review while off, keeps concurrent cadence edits, and returns the original authenticated result after reopening", async () => {
  const s = setup(), home = s.home("local", { changedMemory: 1 }); s.inputs.push(home);
  s.runtime.setCadence("off");
  expect((await s.runtime.automatic()).summary).toBe("cadence-off");
  let resolve!: (value: string) => void; s.infer.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const pending = s.runtime.manual("tidy-original", s.owner, { requested: true });
  await vi.waitFor(() => expect(s.infer).toHaveBeenCalledTimes(1));
  expect(s.runtime.status().running).toBe(true);
  expect((await s.runtime.manual("tidy-concurrent", s.owner, {})).value.globalMemoryTidy).toMatchObject({ outcome: "skipped", summary: "already-running" });
  s.runtime.setCadence("biweekly"); s.advance(20);
  resolve(JSON.stringify({ summary: "Trimmed one duplicate.", partners: [{ id: "local", memories: [{ action: "remove", id: "entry", reason: "Duplicate" }], skills: [] }] }));
  const finished = await pending;
  expect(finished.value.globalMemoryTidy).toEqual({ outcome: "updated", summary: "Trimmed one duplicate.", touchedPartners: ["local"] });
  const reopened = new GlobalMemoryTidy(s.options);
  expect(reopened.status()).toMatchObject({ cadence: "biweekly", customized: true, lastRunAt: s.now(), nextEligibleAt: s.now() + 14 * day });
  expect((await reopened.manual("tidy-original", s.owner, { requested: true })).value).toEqual(finished.value);
  expect(reopened.status().recentRuns).toEqual([{ trigger: "manual", startedAt: s.now() - 20, finishedAt: s.now(), outcome: "updated" }]);
  expect(s.infer).toHaveBeenCalledTimes(1);
  reopened.setCadence(undefined); expect(reopened.status()).toMatchObject({ cadence: "weekly", customized: false });
});
it("retains concurrent changes behind separate file and conversation watermarks, and leaves failed or interrupted runs recoverable", async () => {
  const s = setup(); s.inputs.push(s.home("home", { humanMessages: 30, concurrentActivity: () => true }));
  s.infer.mockImplementationOnce(async () => { s.advance(30); return "garbled"; });
  expect((await s.runtime.automatic()).outcome).toBe("error"); expect(s.runtime.status().lastRunAt).toBeUndefined();
  s.advance(day / 4 - 1); expect((await s.runtime.automatic()).summary).toBe("error-backoff");
  s.advance(1); const started = s.now();
  s.infer.mockImplementationOnce(async () => { s.advance(40); return "NO_CHANGES"; });
  expect((await s.runtime.automatic()).outcome).toBe("idle");
  await s.runtime.manual("inspect-watermarks", s.owner, {});
  expect(s.homes.mock.calls.at(-1)![1]).toMatchObject({ home: { reviewedAt: started, filesSince: started, targetId: "home-home" } });
  const previous = s.store.findSetting<object>("service", "orchestrator", "partner.global-memory-tidy.v1")!.value;
  s.store.claimAuthorizedDeferredEffectOperation(s.owner.id, s.owner.authKeyDigest, { id: "interrupted", kind: "runGlobalMemoryTidy", body: {} });
  s.store.setSetting("service", "orchestrator", "partner.global-memory-tidy.v1", { ...previous, active: { id: "interrupted", manual: true, startedAt: s.now() - 5 } });
  const restarted = new GlobalMemoryTidy(s.options);
  expect(restarted.status()).toMatchObject({ running: false, lastResult: { outcome: "error" } });
  expect(s.store.getOperation("interrupted").status).toBe("failed");
  expect(restarted.status().lastRunAt).toBe(s.now());
  expect(new GlobalMemoryTidy(s.options).status().recentRuns).toEqual([
    { trigger: "manual", outcome: "error", reason: "failed", startedAt: s.now() - 5, finishedAt: s.now() },
    { trigger: "manual", outcome: "idle", startedAt: s.now(), finishedAt: s.now() },
    { trigger: "scheduled", outcome: "idle", startedAt: started, finishedAt: started + 40 },
    { trigger: "scheduled", outcome: "error", reason: "failed", startedAt: 30 * day, finishedAt: 30 * day + 30 }
  ]);
});
it("keeps the newest twenty executions, excluding admission failures and repeated operations", async () => {
  const s = setup();
  s.inputs.push(s.home("failed", { prepare: async () => { throw new Error("private input"); } }));
  await s.runtime.manual("prepare", s.owner, {});
  expect(s.runtime.status().recentRuns).toEqual([]);
  s.inputs.splice(0, 1, s.home("local"));
  for (let i = 0; i < 22; i++) {
    s.advance(1);
    await s.runtime.manual("run-" + i, s.owner, {});
  }
  const owner = new GlobalMemoryTidy(s.options);
  await owner.manual("run-0", s.owner, {});
  expect(owner.status().recentRuns).toEqual(Array.from({ length: 20 }, (_, i) =>
    ({ trigger: "manual", outcome: "idle", startedAt: s.now() - i, finishedAt: s.now() - i })));
  expect(s.infer).toHaveBeenCalledTimes(22);
});
it.each([
  ["usage-limited", MemoryTidyFailureReason.USAGE_LIMITED],
  ["no-model", MemoryTidyFailureReason.NO_MODEL],
  ["not-ready", MemoryTidyFailureReason.NOT_READY],
  ["timeout", MemoryTidyFailureReason.TIMEOUT],
  ["failed", MemoryTidyFailureReason.FAILED]
] as const)("exposes only the typed %s failure in scheduled review history", async (reason, expected) => {
  const s = setup();
  s.inputs.push(s.home("local", { humanMessages: 30 }));
  s.infer.mockRejectedValueOnce(reason === "failed" ? new Error("private failure with USAGE_LIMIT") : new TidyInferenceError(reason));
  await s.runtime.automatic();
  const status = tidyStatus(new GlobalMemoryTidy(s.options));
  expect(status.recentRuns).toMatchObject([{ trigger: MemoryTidyTrigger.SCHEDULED, outcome: MemoryTidyOutcome.ERROR, reason: expected,
    startedAt: { seconds: BigInt(s.now() / 1000) }, finishedAt: { seconds: BigInt(s.now() / 1000) } }]);
  expect(JSON.stringify(status, (_, value) => typeof value === "bigint" ? String(value) : value)).not.toContain("private failure");
});
it("removes invalid times, unknown triggers and diagnostic fields before rereading history", () => {
  const s = setup(), row = { trigger: "manual", startedAt: s.now(), finishedAt: s.now(), outcome: "error" };
  s.store.setSetting("service", "orchestrator", "partner.global-memory-tidy.v1", { baselineAt: 0, homes: {}, recentRuns: [
    { ...row, outcome: "skipped" }, { ...row, startedAt: 1e30 }, { ...row, finishedAt: "missing" }, { ...row, trigger: "unknown" },
    null, { ...row, reason: "private token", summary: "redact this" }, { ...row, outcome: "idle", reason: "failed" }
  ] });
  expect(s.runtime.status().recentRuns).toEqual([{ ...row, reason: "failed" }, { ...row, outcome: "idle" }]);
});
it("fences an in-flight manual request when the original paired connection is revoked", async () => {
  const s = setup(); const apply = vi.fn(async () => 1);
  s.inputs.push(s.home("local", { prepare: async () => ({ input: {}, apply }) }));
  s.infer.mockImplementationOnce(async () => { s.store.revokeConnection(s.owner.id);
    return JSON.stringify({ summary: "Changed", partners: [{ id: "local", memories: [{ action: "remove", id: "entry", reason: "Duplicate" }], skills: [] }] }); });
  await expect(s.runtime.manual("original-grant", s.owner, {})).rejects.toThrow();
  expect(apply).not.toHaveBeenCalled(); expect(s.store.getOperation("original-grant").status).toBe("failed");
  expect(s.runtime.status().recentRuns).toMatchObject([{ trigger: "manual", outcome: "error", reason: "failed" }]);
});

it("keeps committed Partner attribution and its watermark when a later Partner fails", async () => {
  const s = setup();
  s.inputs.push(s.home("a", { prepare: async () => ({ input: {}, apply: async () => {
    s.store.setSetting("service", "test-memory", "a", { applied: true }); return 1;
  } }) }), s.home("b", { prepare: async () => ({ input: {}, apply: async () => { throw new Error("Second Home changed"); } }) }));
  s.infer.mockResolvedValueOnce(JSON.stringify({ summary: "Review both Homes", partners: ["a", "b"].map(id => ({ id,
    memories: [{ action: "remove", id: "entry", reason: "Duplicate" }], skills: [] })) }));
  const result = await s.runtime.manual("partial-tidy", s.owner, {});
  expect(result.value.globalMemoryTidy).toMatchObject({ outcome: "error", touchedPartners: ["a"] });
  expect(s.store.findSetting("service", "test-memory", "a")?.value).toEqual({ applied: true });
  expect(s.runtime.status().lastResult).toEqual(result.value.globalMemoryTidy);
  expect((await s.runtime.manual("partial-tidy", s.owner, {})).value).toEqual(result.value);
  s.infer.mockResolvedValueOnce("invalid plan");
  const next = await s.runtime.manual("failed-before-any-home", s.owner, {});
  expect(next.value.globalMemoryTidy).toMatchObject({ outcome: "error", touchedPartners: [] });
  expect(s.homes.mock.calls.at(-1)?.[1]).toEqual({ a: { targetId: "home-a", reviewedAt: s.now(), filesSince: s.now() } });
});
