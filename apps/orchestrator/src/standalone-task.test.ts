import { createHash } from "node:crypto";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, toJson } from "@bufbuild/protobuf";
import { createClient, createRouterTransport } from "@connectrpc/connect";
import { EventSchema, ListSessionTimelineResponseSchema, MessageRole, RunSchema, RunState, RunUsageSummarySchema, SessionService, type Event } from "@joko/contracts";
import { expect, it } from "vitest";
import { exportStandaloneTimeline, standaloneTimeout, standaloneTrialUsage, waitForStandaloneTurn } from "./standalone-task.js";
import { evaluationPlan, evaluationReport, pairedSummary, resolveEvaluationCell } from "./standalone-evaluation.js";
import { discoverStandaloneCatalog, standaloneTransports } from "./standalone-catalog.js";
import { generateFromPackage } from "./standalone-generate.js";
import { readStandaloneProfile } from "./standalone-profile.js";
import { defaultInputPolicy, selectStandaloneFeatures, standaloneBackendFeatures } from "./standalone-deployment.js";
import { inspectStandaloneTurns, readStandaloneTurns, standaloneProjectContext } from "./standalone-input.js";
import { WorkspaceService } from "./workspace-service.js";
import { mkdtemp } from "./test-paths.js";

it("preserves the headless per-turn deadline and gives external deadlines to the caller", () => {
  expect(standaloneTimeout()).toEqual({ timeoutOwner: "headless", timeoutMs: 1_800_000 });
  expect(standaloneTimeout("headless", "1750")).toEqual({ timeoutOwner: "headless", timeoutMs: 1750 });
  expect(standaloneTimeout("external")).toEqual({ timeoutOwner: "external", timeoutMs: null });
  expect(() => standaloneTimeout("external", "1000")).toThrow("--timeout-ms");
  expect(() => standaloneTimeout("headless", "0")).toThrow("per-turn");
  expect(() => standaloneTimeout("unknown")).toThrow("--timeout-owner");
});

it("generates and validates standalone effort against each managed native Backend and its model mappings", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-standalone-effort-")), path = join(root, "profile.json");
  const manifest = { schemaVersion: 1, platform: "linux-x64", capabilityCatalog: { schemaVersion: 1, contractVersion: 1, features: {},
    harnesses: Object.entries(standaloneTransports).map(([backend, transport]) => ({ backend, transport, features: [], adapterSupported: true })) } };
  const generate = (backend: string, effort: string) => generateFromPackage(manifest, { backend, effort, provider: "custom", model: "custom-model",
    "base-url": "https://example.invalid", api: backend === "claude-code" ? "anthropic-messages" : "openai-completions",
    "api-key-env-var": "STANDALONE_FIXTURE_KEY", "context-limit": "16384", "max-output-tokens": "1024" });
  const read = async (document: unknown) => { await writeFile(path, JSON.stringify(document)); return readStandaloneProfile(path); };
  try {
    expect((await read(generate("pi", "low"))).profile.runtimes[0]?.models[0]).toMatchObject({ reasoning: true, defaultEffort: "low" });
    await expect(read(generate("pi", "ultra"))).rejects.toThrow("pi runtime");
    await expect(read(generate("codex", "low"))).rejects.toThrow("codex runtime");
    expect((await read(generate("claude-code", "high"))).profile.runtimes[0]?.models[0]?.defaultEffort).toBe("high");
    const mapped = generate("claude-code", "minimal");
    await expect(read(mapped)).rejects.toThrow("claude-code runtime");
    Object.assign(mapped.provider.runtimes[0]!.models[0]!, { thinkingLevels: [{ effortId: "minimal", nativeLevel: "low" }] });
    expect((await read(mapped)).profile.runtimes[0]?.models[0]?.defaultEffort).toBe("minimal");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("keeps historical deployment digests stable and limits opted-in project Skills to the declared Pi harness", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-standalone-project-skills-")), path = join(root, "profile.json");
  const features = { projectContext: false, inputPolicy: defaultInputPolicy };
  const catalogFeatures = Object.fromEntries(standaloneBackendFeatures("pi").map(name => [name, { type: "boolean", control: "profile", default: false }]));
  const manifest = { schemaVersion: 1, platform: "linux-x64", capabilityCatalog: { schemaVersion: 1, contractVersion: 1, features: catalogFeatures,
    harnesses: Object.entries(standaloneTransports).map(([backend, transport]) => ({ backend, transport, features: standaloneBackendFeatures(backend), adapterSupported: true })) } };
  const generate = (backend: string, selected: string) => generateFromPackage(manifest, { backend, features: selected, provider: "custom", model: "custom-model",
    "base-url": "https://example.invalid", api: "openai-completions", "api-key-env-var": "STANDALONE_FIXTURE_KEY", "context-limit": "16384", "max-output-tokens": "1024" });
  const read = async (document: unknown) => { await writeFile(path, JSON.stringify(document)); return readStandaloneProfile(path); };
  try {
    const legacy = generate("pi", "");
    const historical = await read(legacy);
    expect(await read({ ...legacy, piProjectSkills: false })).toMatchObject({ profileDigest: historical.profileDigest, features });
    const enabled = await read(generate("pi", "piProjectSkills"));
    expect(enabled.profileDigest).not.toBe(historical.profileDigest);
    expect(selectStandaloneFeatures("", enabled.features)).toEqual(features);
    expect(enabled.features.piProjectSkills).toBe(true);
    expect(() => generate("codex", "piProjectSkills")).toThrow("did not declare");
    await expect(read({ ...generate("codex", ""), piProjectSkills: true })).rejects.toThrow("require the Pi Backend");
    const wrong = { ...manifest.capabilityCatalog.harnesses[1]!, features: ["piProjectSkills"] };
    expect(discoverStandaloneCatalog({ ...manifest, capabilityCatalog: { ...manifest.capabilityCatalog, harnesses: [wrong] } }).harnesses[0]?.status)
      .toBe("DETECTED_BUT_UNSUPPORTED");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("resolves each Backend's saved default within its Provider and permits an explicit frozen model to override it", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-standalone-default-model-")), file = join(root, "profile.json");
  const providerId = "fixture";
  const runtime = (backendId: string, apiCompatibility: string) => ({ backendId, apiCompatibility, endpoint: "https://example.invalid/v1",
    apiKeyEnvironment: "FIXTURE_KEY", models: [{ modelId: "first" }, { modelId: "second" }, { modelId: "speech", mode: "audio_speech" }] });
  const provider = { providerId, displayName: "Fixture", runtimes: [runtime("pi", "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS"),
    runtime("claude-code", "PROVIDER_API_COMPATIBILITY_ANTHROPIC_MESSAGES")] };
  const pi = { backendId: "pi", providerId, modelId: "second" }, claude = { backendId: "claude-code", providerId, modelId: "first" };
  const save = (defaultModels: typeof pi[]) => writeFile(file, JSON.stringify({ schemaVersion: 1, provider, defaultModels }));
  const read = (backend?: string, model?: string) => readStandaloneProfile(file, model, "", backend);
  try {
    await save([pi, claude]);
    await expect(read()).rejects.toThrow("--backend");
    const saved = await read("pi");
    expect(saved).toMatchObject({ modelIds: ["first", "second"], defaultModelId: "second", selectedModelId: "second" });
    expect(await read("pi", "first")).toMatchObject({ defaultModelId: "second", selectedModelId: "first", profileDigest: saved.profileDigest });
    expect((await read("claude-code")).selectedModelId).toBe("first");
    await save([claude, pi]);
    expect((await read("pi")).profileDigest).toBe(saved.profileDigest);
    await save([{ ...pi, modelId: "first" }, claude]);
    expect((await read("pi")).profileDigest).not.toBe(saved.profileDigest);
    for (const invalid of [[pi, pi], [{ ...pi, providerId: "other" }], [{ ...pi, backendId: "codex" }], [{ ...pi, modelId: "absent" }]]) {
      await save(invalid);
      await expect(read("pi")).rejects.toThrow("own declared Backend");
    }
    await save([{ ...pi, modelId: "speech" }]);
    await expect(read("pi", "first")).rejects.toThrow("supported chat model");
    await save([]);
    expect((await read("pi")).selectedModelId).toBeUndefined();
    for (const modelId of ["*", "latest"]) {
      await writeFile(file, JSON.stringify({ ...provider, runtimes: [{ ...provider.runtimes[0], models: [{ modelId }] }] }));
      await expect(read("pi")).rejects.toThrow("exact chat model");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("binds scored native trial receipts to the original manifest, model, pair and exact frozen cell", () => {
  const manifest = { schemaVersion: 1, board: "same-model-harness", dataset: { name: "suite", revision: "fixed", taskIds: ["addition"] },
    variants: ["plain", "tuned"].map(id => ({ id, supportedModelIds: ["m"] })), modelIds: ["m"], repetitions: 1, seed: 1 };
  const plan = evaluationPlan(manifest, "paired");
  const rows = plan.cells.map(cell => ({ ...resolveEvaluationCell(manifest, cell.cellId), reward: 1 }));
  expect(rows).toEqual(plan.cells.map(cell => ({ ...cell, benchmark: "suite", benchmarkRevision: "fixed", manifestDigest: plan.manifestDigest, reward: 1 })));
  expect(evaluationReport(manifest, rows).paired).toMatchObject({ completePairCount: 1, bothPass: 1 });
  expect(() => resolveEvaluationCell(manifest, "f".repeat(64))).toThrow("does not belong");
  expect(() => evaluationReport({ ...manifest, seed: 2 }, rows)).toThrow("different evaluation manifest");
  expect(() => evaluationReport(manifest, [{ ...rows[0], cellId: rows[1]!.cellId }])).toThrow("trial identity");
  expect(() => pairedSummary([{ ...rows[0], pairId: "unrelated" }])).toThrow("trial identity");
  expect(() => pairedSummary([rows[0], { ...rows[1], manifestDigest: "f".repeat(64) }])).toThrow("different evaluation manifest");
  const legacy = { taskId: "addition", modelId: "m", variantId: "plain", repetition: 1, reward: 0 };
  expect(evaluationReport(manifest, [legacy])).toMatchObject({ trialCount: 1, paired: { incompletePairCount: 1 } });
});

it("carries native run accounting into frozen receipts including zero USD, partial usage and unknown currencies", () => {
  const turn = (costMicros: bigint, currencyCode: string, estimated = false) => ({ runId: "run", state: "completed", usage: toJson(RunUsageSummarySchema,
    create(RunUsageSummarySchema, { tokensComplete: true, costComplete: true, estimated,
      usage: { inputTokens: 7n, outputTokens: 3n, cacheReadTokens: 4n, cacheWriteTokens: 2n, costMicros, currencyCode } })) });
  const zero = turn(0n, "USD");
  expect(standaloneTrialUsage([zero], "completed")).toEqual({ inputTokens: 7, outputTokens: 3, cacheTokens: 6, costUsd: 0, costEstimated: false, usageStatus: "COMPLETE" });
  expect(standaloneTrialUsage([zero, turn(125_000n, "USD", true)], "completed")).toMatchObject({
    inputTokens: 14, outputTokens: 6, cacheTokens: 12, costUsd: 0.125, costEstimated: true, usageStatus: "PARTIAL" });
  const missing = { runId: "unknown", state: "unconfirmed" };
  expect(standaloneTrialUsage([missing], "unconfirmed")).toMatchObject({ costUsd: null, inputTokens: null, cacheTokens: null, usageStatus: "MISSING" });
  expect(standaloneTrialUsage([zero, missing], "unconfirmed")).toMatchObject({ costUsd: null, inputTokens: 7, usageStatus: "PARTIAL" });
  expect(standaloneTrialUsage([zero, turn(200_000n, "EUR")], "completed")).toMatchObject({ costUsd: null, outputTokens: 6, usageStatus: "PARTIAL" });
  expect(standaloneTrialUsage([{ ...zero, sourceState: "failed", continuations: [turn(12_000n, "USD")] }], "completed"))
    .toMatchObject({ costUsd: 0.012, inputTokens: 14, cacheTokens: 12, outputTokens: 6, usageStatus: "COMPLETE" });
  expect(standaloneTrialUsage([{ ...missing, state: "completed", sourceState: "failed", continuations: [zero] }], "completed"))
    .toMatchObject({ costUsd: null, inputTokens: 7, usageStatus: "PARTIAL" });
});

it.each([RunState.FAILED, RunState.SUCCEEDED])("keeps the original trial and exports the last service-owned reply after settlement %s", async sourceState => {
  const original = { queueItemId: "source-queue", runId: "original" };
  const aborted: string[] = [];
  const turn = await waitForStandaloneTurn("session", original, new AbortController().signal, null, {
    readRun: async runId => create(RunSchema, { sessionId: "session", runId, activeAttemptId: runId + "-attempt",
      state: runId === original.runId ? sourceState : RunState.SUCCEEDED }),
    continuation: runId => runId === original.runId ? { pending: false, child: { id: "child-queue", runId: "child" } } : { pending: false },
    abortRun: async id => { aborted.push(id); }
  });
  expect(turn).toMatchObject({ ...original, state: "completed", sourceState: sourceState === RunState.FAILED ? "failed" : "completed", attemptId: "original-attempt",
    continuations: [{ queueItemId: "child-queue", runId: "child", state: "completed", attemptId: "child-attempt" }] });
  const events = [reply("original", "partial"), reply("child", "recovered answer"), reply("user-retry", "unrelated")];
  const result = await exportStandaloneTimeline([turn], async () => create(ListSessionTimelineResponseSchema, { events }), JSON.stringify);
  expect(result.turns[0]?.text).toBe("recovered answer");
  expect(aborted).toEqual([]);
});

it.each(["external", "headless"])("stops the current recovery child at the original %s turn deadline", async owner => {
  const stop = new AbortController();
  const waits: AbortSignal[] = [], aborted: string[] = [];
  const turn = await waitForStandaloneTurn("session", { queueItemId: "source-queue", runId: "original" }, stop.signal, owner === "headless" ? 150 : null, {
    readRun: async (runId, signal) => {
      waits.push(signal);
      if (runId === "child" && owner === "external") stop.abort("SIGTERM");
      return create(RunSchema, { sessionId: "session", runId, activeAttemptId: runId + "-attempt", state: runId === "child" ? RunState.RUNNING : RunState.FAILED });
    },
    continuation: () => ({ pending: false, child: { id: "child-queue", runId: "child" } }),
    abortRun: async id => { aborted.push(id); }
  });
  const state = owner === "external" ? "interrupted" : "timed-out";
  expect(turn).toMatchObject({ runId: "original", state, sourceState: "failed", continuations: [{ runId: "child", attemptId: "child-attempt", state }] });
  expect(new Set(waits).size).toBe(1);
  expect(aborted).toEqual(["child"]);
});

it("fences standalone attachments to the selected workspace, policy and declared image model before dispatch", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-standalone-input-"));
  const workspaces = new WorkspaceService();
  const workspace = { id: "work", root: join(root, "work"), trusted: true, displayName: "work" };
  const signal = new AbortController().signal;
  const policy = { ...defaultInputPolicy, attachments: true, maxFiles: 1, maxFileBytes: 16 };
  const inspect = (path: string, type = "file", mimeType?: string) => inspectStandaloneTurns(workspaces, workspace.id,
    readStandaloneTurns(JSON.stringify([{ text: "read", attachments: [{ type, path, mimeType }] }]), policy), policy.maxFileBytes, false, signal);
  try {
    await mkdir(workspace.root);
    await workspaces.register(workspace);
    await writeFile(join(workspace.root, "note.txt"), "first");
    const observed = (await inspect("note.txt"))[0]!.attachments[0]!;
    await writeFile(join(workspace.root, "note.txt"), "other");
    await expect(workspaces.materializeFile(workspace.id, observed.path, observed.revision, async (handle, options) => {
      const current = await handle.readFile();
      await options.beforeFinalize({ sha256: createHash("sha256").update(current).digest("hex"), byteLength: current.byteLength });
    })).rejects.toMatchObject({ kind: "stale" });
    await expect(inspect("note.txt", "file", "application/pdf")).rejects.toThrow("MIME");
    await writeFile(join(workspace.root, "image.png"), Buffer.alloc(8));
    await expect(inspect("image.png", "image")).rejects.toThrow("model");
    await writeFile(join(workspace.root, "large.bin"), Buffer.alloc(17));
    await expect(inspect("large.bin")).rejects.toThrow("budget");
    await expect(inspect("../other/note.txt")).rejects.toThrow("canonical");
    await mkdir(join(root, "other"));
    await writeFile(join(root, "other", "private.txt"), "private");
    await symlink(join(root, "other"), join(workspace.root, "linked"), "junction");
    await expect(inspect("linked/private.txt")).rejects.toThrow("symbolic links");
    const files = Array.from({ length: 2 }, () => ({ type: "file", path: "note.txt" }));
    expect(() => readStandaloneTurns(JSON.stringify([{ text: "read", attachments: files }]), policy)).toThrow("count limit");
    expect(() => readStandaloneTurns(JSON.stringify([{ text: "read", attachments: files }]), defaultInputPolicy)).toThrow("Enable attachments");
    expect(await standaloneProjectContext(workspaces, workspace, true, signal)).toEqual({ status: "missing" });
    await mkdir(join(workspace.root, ".joko", "project-knowledge"), { recursive: true });
    await writeFile(join(workspace.root, ".joko", "project-knowledge", "TOC.md"), "  ");
    expect(await standaloneProjectContext(workspaces, workspace, true, signal)).toMatchObject({ status: "empty" });
    expect(await standaloneProjectContext(workspaces, workspace, false, signal)).toEqual({ status: "disabled" });
  } finally { await workspaces.close(); await rm(root, { recursive: true, force: true }); }
});

function reply(runId: string, text: string): Event {
  return create(EventSchema, { eventId: text, identity: { runId, sessionId: "session" },
    payload: { kind: { case: "messageCompleted", value: { role: MessageRole.ASSISTANT,
      blocks: [{ content: { case: "text", value: text } }] } } } });
}

async function exportTimeline(events: Event[], runIds: string[]) {
  let pages = 0;
  const client = createClient(SessionService, createRouterTransport(router => router.service(SessionService, {
    listSessionTimeline(request) {
      pages++;
      expect(request.sessionId).toBe("session");
      const end = Number(request.beforeCursor?.sequence ?? events.length);
      const start = Math.max(0, end - request.limit);
      return { events: events.slice(start, end), nextBeforeCursor: start ? { sequence: BigInt(start) } : undefined };
    }
  })));
  const outcomes = runIds.map(runId => ({ runId, state: "completed" }));
  const output = await exportStandaloneTimeline(outcomes,
    beforeCursor => client.listSessionTimeline({ sessionId: "session", limit: 64, beforeCursor }), JSON.stringify);
  return { ...output, pages };
}

it.each([2048, 2049])("exports both final answers with %i events in the standalone session", async count => {
  const events = Array.from({ length: count }, (_, i) => create(EventSchema, {
    eventId: String(i), identity: { sessionId: "session", runId: "second" },
    payload: { kind: { case: "textDelta", value: { delta: "." } } }
  }));
  events[0] = reply("first", "First answer");
  events[1] = reply("second", "Before the tool");
  events[count - 1] = reply("second", "Final answer");
  const output = await exportTimeline(events, ["first", "second"]);
  expect(output.turns.map(turn => turn.text)).toEqual(["First answer", "Final answer"]);
  expect(output.traceTruncated).toBe(count > 2048);
  expect(output.trace.trimEnd().split("\n").map(line => JSON.parse(line).eventId)).toEqual(
    count === 2048 ? ["First answer", "Before the tool", "Final answer"] : ["Before the tool", "Final answer"]);
  expect(output.pages).toBe(Math.ceil(count / 64));
});

it("keeps a final answer outside the trace line and total byte budgets", async () => {
  const answer = "界".repeat(11_000);
  const first = reply("first", answer);
  first.eventId = "oversized";
  const text = "界".repeat(10_000);
  const following = Array.from({ length: 300 }, (_, i) => {
    const event = reply("second", text);
    event.eventId = `trace-${String(i).padStart(3, "0")}`;
    return event;
  });
  const lineBytes = (event: Event) => Buffer.byteLength(JSON.stringify(toJson(EventSchema, event))) + 1;
  const bytes = lineBytes(following[0]!);
  expect(lineBytes(first)).toBeGreaterThan(32_768);
  expect(bytes).toBeLessThanOrEqual(32_768);
  const count = Math.floor(8 * 1024 * 1024 / bytes);
  expect(count).toBeLessThan(following.length);
  const output = await exportTimeline([first, ...following], ["first", "second"]);
  expect(output.turns.map(turn => turn.text)).toEqual([answer, text]);
  expect(output.traceTruncated).toBe(true);
  expect(Buffer.byteLength(output.trace)).toBe(count * bytes);
  expect(output.trace.trimEnd().split("\n").map(line => JSON.parse(line).eventId)).toEqual(
    following.slice(0, count).map(event => event.eventId));
});

it("keeps the complete reply when an emoji crosses the former 60,000-unit cutoff", async () => {
  const answer = "x".repeat(59_999) + "😀END";
  const output = await exportTimeline([reply("long", answer)], ["long"]);
  expect(output.turns).toEqual([{ runId: "long", state: "completed", text: answer }]);
  expect(output.trace).toBe("");
  expect(output.traceTruncated).toBe(true);
});
