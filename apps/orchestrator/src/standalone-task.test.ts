import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, toJson } from "@bufbuild/protobuf";
import { createClient, createRouterTransport } from "@connectrpc/connect";
import { publicNativeTurnError } from "@joko/adapter-codex";
import { BackendMemoryKind, BackendService, CapabilitySupport, EntityVersionSchema, EventSchema, ListSessionTimelineResponseSchema, MemorySettingsSchema, MessageRole, NativeMessageIdentitySchema, PartnerPrivateMessageOriginSchema, PermissionMode,
  ProviderConfigurationSchema, ProviderKind, QueueDispatchState, QueueService, RunSchema, RunService, RunState, RunUsageSummarySchema, SessionService, SettingsService, SettingsSnapshotSchema, TargetService, WorkspaceService as WorkspaceRpcService, type Event } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { buildStandaloneFailureSettlement, executeStandaloneTask, exportStandaloneTimeline, standaloneTimeout, standaloneTrialUsage, waitForStandaloneClose, waitForStandaloneTurn } from "./standalone-task.js";
import { evaluationPlan, evaluationReport, pairedSummary, resolveEvaluationCell } from "./standalone-evaluation.js";
import { standaloneExecutionClass, standaloneExternalReward, standaloneGradedOutcome, standaloneRetryLineage } from "./standalone-trial-retry.js";
import { standaloneNativeIdentity, standaloneOperatorIdentity, standaloneRecoveredDispatch } from "./standalone-native-identity.js";
import { NativeResponseIdentities } from "@joko/core";
import type { OperationalStore, PersistedSessionEvent } from "@joko/store";
import { discoverStandaloneCatalog, standaloneTransports } from "./standalone-catalog.js";
import { generateFromPackage } from "./standalone-generate.js";
import { readStandaloneProfile, requireStandaloneSelectedModel, verifyStandaloneRuntime } from "./standalone-profile.js";
import { rebaseStandalonePromptFile, standaloneSessionInstructions } from "./standalone-profile-prompt.js";
import { NATIVE_MEMORY_CONFIRMATION_PENDING } from "./maker-memory.js";
import { readStandaloneSettings, standaloneMemoryReceipt } from "./standalone-memory.js";
import { readStandalonePlanReview } from "./standalone-plan.js";
import { InteractionKind, InteractionSchema, InteractionService, InteractionState, PlanReviewDecisionKind, type Run } from "@joko/contracts";
import { resolvePiSkillRoots } from "./project-skill-roots.js";
import { answerDeliveryPrompt } from "./answer-delivery-prompt.js";
import { readStandaloneMcpServers, standaloneMcpBindings, standaloneMcpChildEnvironment, standaloneMcpProfileEvidence } from "./standalone-mcp-config.js";
import { defaultInputPolicy, selectStandaloneFeatures, standaloneBackendFeatures } from "./standalone-deployment.js";
import { applyStandaloneCompaction, standaloneCompactionThreshold } from "./standalone-compaction.js";
import { assertSafeStandalonePermissionExecution, standaloneSecuritySummary, standaloneSupportedPermissionModes } from "./standalone-permission.js";
import { inspectStandaloneTurns, readStandaloneTurns, standaloneProjectContext } from "./standalone-input.js";
import { WorkspaceService } from "./workspace-service.js";
import { mkdtemp } from "./test-paths.js";

it("clears the standalone service deadline on close or failure and stops waiting after exactly five seconds", async () => {
  vi.useFakeTimers();
  try {
    await expect(waitForStandaloneClose(Promise.resolve())).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await expect(waitForStandaloneClose(Promise.reject(new Error("close failed")))).rejects.toThrow("close failed");
    expect(vi.getTimerCount()).toBe(0);
    let finish!: () => void;
    const closing = new Promise<void>(resolve => { finish = resolve; });
    const settled = vi.fn();
    const result = waitForStandaloneClose(closing).then(settled);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(settled).toHaveBeenCalledExactlyOnceWith(false);
    expect(vi.getTimerCount()).toBe(0);
    finish();
    await closing;
    expect(settled).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it("preserves the headless per-turn deadline and gives external deadlines to the caller", () => {
  expect(standaloneTimeout()).toEqual({ timeoutOwner: "headless", timeoutMs: 1_800_000, turnStallMs: 1_440_000 });
  expect(standaloneTimeout("headless", "1750")).toEqual({ timeoutOwner: "headless", timeoutMs: 1750, turnStallMs: 1000 });
  expect(standaloneTimeout("headless", "25000").turnStallMs).toBe(15_000);
  expect(standaloneTimeout("headless", "5000000").turnStallMs).toBe(4_000_000);
  expect(standaloneTimeout("external")).toEqual({ timeoutOwner: "external", timeoutMs: null, turnStallMs: null });
  expect(() => standaloneTimeout("external", "1000")).toThrow("--timeout-ms");
  expect(() => standaloneTimeout("headless", "0")).toThrow("per-turn");
  expect(() => standaloneTimeout("unknown")).toThrow("--timeout-owner");
});

const hostInstructionsDigest = createHash("sha256").update(answerDeliveryPrompt(undefined)).digest("hex");
const memoryRule = { type: "mutuallyExclusive", features: ["makerMemory", "nativeMemory"], harnesses: ["codex", "claude-code"] };
const disabledMemory = { makerMemory: false, nativeMemory: false };

it("keeps the manifest's chosen executable version through parsing and rejects a different installed Pi version", { timeout: 60_000 }, async () => {
  const { agentVersion } = await verifyStandaloneRuntime("pi");
  const staleVersion = agentVersion === "0.0.0" ? "0.0.1" : "0.0.0";
  const harness = { backend: "pi", transport: standaloneTransports.pi, adapterSupported: true, features: [] };
  const manifest = (version?: string) => ({ schemaVersion: 1, platform: "linux-x64", hostInstructionsDigest, capabilityCatalog: {
    schemaVersion: 1, contractVersion: 1, constraints: [], features: {}, harnesses: [{ ...harness, ...(version === undefined ? {} : { agentVersion: version }) }]
  } });
  const options = { backend: "pi", provider: "local", model: "custom-model", "base-url": "https://example.invalid", api: "openai-completions",
    "api-key-env-var": "STANDALONE_FIXTURE_KEY", "context-limit": "16384", "max-output-tokens": "1024" };
  const generated = generateFromPackage(manifest(agentVersion), options);
  const root = await mkdtemp(join(tmpdir(), "joko-standalone-pinned-agent-")), path = join(root, "profile.json");
  const read = async (document: unknown) => { await writeFile(path, JSON.stringify(document)); return readStandaloneProfile(path); };
  try {
    expect(generated.expectedAgentVersion).toBe(agentVersion);
    const pinned = await read(generated);
    expect(pinned.expectedAgentVersion).toBe(agentVersion);
    expect((await verifyStandaloneRuntime(pinned.backendId, pinned.expectedAgentVersion)).agentVersion).toBe(agentVersion);
    expect(() => generateFromPackage(manifest(), options)).toThrow("manifest");
    expect(() => generateFromPackage({ ...manifest(agentVersion), hostInstructionsDigest: undefined }, options)).toThrow("manifest");
    expect(generated.expectedHostInstructionsDigest).toBe(hostInstructionsDigest);
    expect((await read({ ...generated, expectedHostInstructionsDigest: undefined })).profileDigest).not.toBe(pinned.profileDigest);
    await expect(read({ ...generated, expectedHostInstructionsDigest: "0".repeat(64) })).rejects.toThrow("installed host instructions");
    const stale = await read(generateFromPackage(manifest(staleVersion), options));
    expect(stale.profileDigest).not.toBe(pinned.profileDigest);
    await expect(verifyStandaloneRuntime(stale.backendId, stale.expectedAgentVersion)).rejects.toThrow("version pinned");
    const runtimes = [...generated.provider.runtimes, { ...generated.provider.runtimes[0], backendId: "codex" }];
    await expect(read({ ...generated, provider: { ...generated.provider, runtimes } })).rejects.toThrow("exactly one Backend");
    expect(() => generateFromPackage(manifest("latest"), options)).toThrow("manifest");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("reads the operator's prompt relative to its own profile or explicit bundle and checks the original UTF-8 bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-profile-resource-"));
  const profiles = join(root, "profiles"), bundle = join(root, "bundle"), resource = join(root, "private.md");
  const profile = join(profiles, "source.json"), derived = join(bundle, "copy.json");
  const provider = { providerId: "private-profile", displayName: "Local model", runtimes: [{ backendId: "pi", endpoint: "http://127.0.0.1:1/v1",
    keyless: true, apiCompatibility: "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS",
    models: [{ modelId: "local", contextWindowTokens: "8192", maximumOutputTokens: "512" }] }] };
  const read = async (systemPromptFile?: string, expectedSystemPromptDigest?: string, bundleRoot?: string, path = profile) => {
    await writeFile(path, JSON.stringify({ schemaVersion: 1, ...disabledMemory, provider, systemPromptFile, expectedSystemPromptDigest }));
    return readStandaloneProfile(path, undefined, "", undefined, bundleRoot);
  };
  try {
    await mkdir(profiles);
    await mkdir(bundle);
    const text = "\uFEFFPrivate operator instructions. 请保留这里的换行。\r\n";
    const digest = createHash("sha256").update(text).digest("hex");
    await writeFile(resource, text);
    expect((await read()).systemPrompt).toBeUndefined();
    const relative = await read("../private.md", digest);
    expect(relative.systemPrompt).toEqual({ text, digest });
    expect(standaloneSessionInstructions(relative.systemPrompt, "project context")).toEqual({ prompt: text + "\n\nproject context", systemPromptDigest: digest });
    expect((await read(resource)).systemPrompt).toEqual(relative.systemPrompt);
    expect(rebaseStandalonePromptFile("./../private.md", profile, join(profiles, "copy.json"))).toBe("./../private.md");
    expect((await read(rebaseStandalonePromptFile("../private.md", profile, derived), digest, undefined, derived)).systemPrompt).toEqual(relative.systemPrompt);
    await expect(read(undefined, digest)).rejects.toThrow("requires systemPromptFile");
    await expect(read("../private.md", "0".repeat(64))).rejects.toThrow("differs");
    await expect(read("bundle:prompt.md")).rejects.toThrow("--bundle-dir");
    await mkdir(join(bundle, "prompts"));
    await writeFile(join(bundle, "prompts", "prompt.md"), text);
    expect((await read("bundle:prompts/prompt.md", digest, bundle)).systemPrompt).toEqual(relative.systemPrompt);
    expect((await read("bundle:prompts\\prompt.md", undefined, bundle)).systemPrompt).toEqual(relative.systemPrompt);
    await symlink(join(bundle, "prompts"), join(bundle, "linked"), "junction");
    expect((await read("bundle:linked/prompt.md", digest, bundle)).systemPrompt).toEqual(relative.systemPrompt);
    await expect(read("bundle:prompts", undefined, bundle)).rejects.toThrow("regular file");
    expect(rebaseStandalonePromptFile("bundle:prompts/prompt.md", profile, derived)).toBe("bundle:prompts/prompt.md");
    for (const invalid of ["bundle:", "bundle:/x", "bundle:C:/x", "bundle:prompts//x", "bundle:prompts\\..\\private.md", "bundle:./x"]) {
      await expect(read(invalid, undefined, bundle)).rejects.toThrow("bundle path");
    }
    await symlink(root, join(bundle, "escape"), "junction");
    await expect(read("bundle:escape/private.md", undefined, bundle)).rejects.toThrow("outside the selected bundle");
    await writeFile(resource, "");
    expect((await read(resource)).systemPrompt).toEqual({ text: "", digest: createHash("sha256").update("").digest("hex") });
    await writeFile(resource, "unbounded".repeat(1001));
    await expect(read(resource)).rejects.toThrow("instruction limits");
    await writeFile(resource, "bad\0prompt");
    await expect(read(resource)).rejects.toThrow("instruction limits");
    await writeFile(resource, Buffer.from([255]));
    await expect(read(resource)).rejects.toThrow("encoded data");
    expect(() => standaloneSessionInstructions(relative.systemPrompt, "x".repeat(8_000))).toThrow("instruction limits");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("generates and validates standalone effort against each managed native Backend and its model mappings", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-standalone-effort-")), path = join(root, "profile.json");
  const manifest = { schemaVersion: 1, platform: "linux-x64", hostInstructionsDigest, capabilityCatalog: { schemaVersion: 1, contractVersion: 1, constraints: [], features: {},
    harnesses: Object.entries(standaloneTransports).map(([backend, transport]) => ({ backend, transport, agentVersion: "1.2.3", features: [], adapterSupported: true })) } };
  const generate = (backend: string, effort: string) => generateFromPackage(manifest, { backend, effort, provider: "custom", model: "custom-model",
    "base-url": "https://example.invalid", api: backend === "claude-code" ? "anthropic-messages" : "openai-completions",
    "api-key-env-var": "STANDALONE_FIXTURE_KEY", "context-limit": "16384",
    ...(backend === "codex" ? {} : { "max-output-tokens": "1024" }) });
  const read = async (document: unknown) => { await writeFile(path, JSON.stringify(document)); return readStandaloneProfile(path); };
  try {
    expect((await read(generate("pi", "low"))).profile.runtimes[0]?.models[0]).toMatchObject({ reasoning: true, defaultEffort: "low" });
    await expect(read(generate("pi", "ultra"))).rejects.toThrow("pi runtime");
    expect((await read(generate("codex", "low"))).profile.runtimes[0]?.models[0]).toMatchObject({ reasoning: true, defaultEffort: "low", contextWindowTokens: 16384n });
    expect((await read(generate("codex", "xhigh"))).profile.runtimes[0]?.models[0]).toMatchObject({ reasoning: true, defaultEffort: "xhigh" });
    await expect(read(generate("codex", "ultra"))).rejects.toThrow("codex runtime");
    await expect(read(generate("codex", "persistent"))).rejects.toThrow("codex runtime");
    const wireOnly = generateFromPackage(manifest, { backend: "codex", provider: "custom", model: "custom-model", effort: "disabled",
      "base-url": "https://example.invalid", api: "openai-responses", "api-key-env-var": "STANDALONE_FIXTURE_KEY" });
    await expect(read(wireOnly)).rejects.toThrow("codex runtime");
    for (const effort of ["max", "ultra", "persistent"]) {
      const generated = generateFromPackage(manifest, { backend: "codex", provider: "custom", model: "custom-model", effort,
        "base-url": "https://example.invalid", api: "openai-responses", "api-key-env-var": "STANDALONE_FIXTURE_KEY" });
      const selected = await read(generated);
      expect(selected.profile.runtimes[0]?.models[0]).toMatchObject({
        reasoning: true, defaultEffort: effort, thinkingLevels: [{ effortId: effort, nativeLevel: effort }]
      });
      const model = generated.provider.runtimes[0]!.models[0]!;
      Object.assign(model, { reasoning: false });
      await expect(read(generated)).rejects.toThrow("codex runtime");
      Object.assign(model, { reasoning: true, thinkingLevels: [] });
      await expect(read(generated)).rejects.toThrow("codex runtime");
      Object.assign(model, { thinkingLevels: [{ effortId: effort, nativeLevel: null }] });
      await expect(read(generated)).rejects.toThrow("codex runtime");
    }
    await expect(read(generate("pi", "persistent"))).rejects.toThrow("pi runtime");
    await expect(read(generate("claude-code", "persistent"))).rejects.toThrow("claude-code runtime");
    expect(() => generateFromPackage(manifest, { backend: "codex", provider: "custom", model: "custom-model",
      "base-url": "https://example.invalid", api: "openai-responses", "api-key-env-var": "STANDALONE_FIXTURE_KEY",
      "context-limit": "16384", "max-output-tokens": "1024" })).toThrow("--max-output-tokens is not supported by the codex Backend");
    expect((await read(generate("claude-code", "high"))).profile.runtimes[0]?.models[0]?.defaultEffort).toBe("high");
    const mapped = generate("claude-code", "minimal");
    await expect(read(mapped)).rejects.toThrow("claude-code runtime");
    Object.assign(mapped.provider.runtimes[0]!.models[0]!, { thinkingLevels: [{ effortId: "minimal", nativeLevel: "low" }] });
    expect((await read(mapped)).profile.runtimes[0]?.models[0]?.defaultEffort).toBe("minimal");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("applies standalone native compaction threshold overrides for Codex profiles", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-standalone-codex-compaction-"));
  const path = join(root, "profile.json");
  try {
    expect(standaloneCompactionThreshold({ enabled: true, thresholdPct: 75.4 }, "codex")).toBe(75);
    expect(standaloneCompactionThreshold({ enabled: false, thresholdPct: 75 }, "codex")).toBeUndefined();
    const manifest = { schemaVersion: 1, platform: "linux-x64", hostInstructionsDigest, capabilityCatalog: { schemaVersion: 1, contractVersion: 1, constraints: [], features: {},
      harnesses: [{ backend: "codex", transport: standaloneTransports.codex, agentVersion: "1.2.3", features: [], adapterSupported: true }] } };
    const generated = generateFromPackage(manifest, {
      backend: "codex",
      effort: "medium",
      provider: "custom",
      model: "custom-codex",
      "base-url": "https://example.invalid",
      api: "openai-responses",
      "api-key-env-var": "STANDALONE_FIXTURE_KEY",
      "context-limit": "200000"
    });
    await writeFile(path, JSON.stringify({ ...generated, compaction: { enabled: true, thresholdPct: 80 } }));
    const parsed = await readStandaloneProfile(path);
    expect(parsed.compaction).toEqual({ enabled: true, thresholdPct: 80 });
    expect(parsed.profile.runtimes[0]?.models[0]).toMatchObject({
      modelId: "custom-codex",
      contextWindowTokens: 200000n,
      defaultEffort: "medium"
    });

    let writtenThreshold: number | undefined;
    const transport = createRouterTransport((router) => {
      router.service(BackendService, {
        getModelWorkingContext: () => ({
          context: {
            canConfigure: true,
            revision: { value: 1n },
            sourceRevision: "src-1",
            defaultAutoCompactionThresholdPercent: 90
          }
        }),
        setModelWorkingContext: (request) => {
          writtenThreshold = request.autoCompactionThresholdChange.case === "autoCompactionThresholdPercent"
            ? request.autoCompactionThresholdChange.value
            : undefined;
          return {
            context: {
              canConfigure: true,
              revision: { value: 2n },
              sourceRevision: "src-1",
              defaultAutoCompactionThresholdPercent: 90,
              autoCompactionThresholdPercent: writtenThreshold
            }
          };
        }
      });
    });
    const receipt = await applyStandaloneCompaction(
      { enabled: true, thresholdPct: 80.4 },
      { backendId: "codex", providerId: "custom", modelId: "custom-codex" },
      { transport, options: {} } as unknown as Parameters<typeof applyStandaloneCompaction>[2],
      new AbortController().signal
    );
    expect(writtenThreshold).toBe(80);
    expect(receipt).toEqual({ status: "configured", requestedPercent: 80.4, thresholdPercent: 80 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("binds the project Skill selection and explicit roots to the declared Pi harness", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-standalone-project-skills-")), path = join(root, "profile.json");
  const features = { projectContext: false, inputPolicy: defaultInputPolicy, ...disabledMemory };
  const catalogFeatures = Object.fromEntries(standaloneBackendFeatures("pi").map(name => [name, { type: "boolean", control: "profile", default: false }]));
  const manifest = { schemaVersion: 1, platform: "linux-x64", hostInstructionsDigest, capabilityCatalog: { schemaVersion: 1, contractVersion: 1, constraints: [memoryRule], features: catalogFeatures,
    harnesses: Object.entries(standaloneTransports).map(([backend, transport]) => ({ backend, transport, features: standaloneBackendFeatures(backend), agentVersion: "1.2.3", adapterSupported: true })) } };
  const generate = (backend: string, selected: string) => generateFromPackage(manifest, { backend, features: selected, provider: "custom", model: "custom-model",
    "base-url": "https://example.invalid", api: "openai-completions", "api-key-env-var": "STANDALONE_FIXTURE_KEY", "context-limit": "16384",
    ...(backend === "codex" ? {} : { "max-output-tokens": "1024" }) });
  const read = async (document: unknown) => { await writeFile(path, JSON.stringify(document)); return readStandaloneProfile(path); };
  try {
    const base = generate("pi", "");
    const unselected = await read(base);
    expect(await read({ ...base, piProjectSkills: false })).toMatchObject({ profileDigest: unselected.profileDigest, features });
    const enabled = await read(generate("pi", "piProjectSkills"));
    expect(enabled.profileDigest).not.toBe(unselected.profileDigest);
    expect(selectStandaloneFeatures("", enabled.features)).toEqual(features);
    expect(enabled.features.piProjectSkills).toBe(true);
    const deployment = generate("pi", "piProjectSkills");
    const roots = [".agents/skills", "experiments/skills"];
    const selected = await read({ ...deployment, piProjectSkillRoots: ["./.agents\\skills", "experiments/skills", "experiments//skills/"] });
    expect(selected.features.piProjectSkillRoots).toEqual(roots);
    expect(selected.profileDigest).not.toBe(enabled.profileDigest);
    expect(selectStandaloneFeatures("", selected.features)).toMatchObject({ piProjectSkillRoots: roots });
    expect(selectStandaloneFeatures("piProjectSkills", selected.features)).toMatchObject({ piProjectSkills: true, piProjectSkillRoots: roots });
    await expect(read({ ...deployment, piProjectSkillRoots: [] })).rejects.toThrow("at least one");
    expect((await read({ ...base, piProjectSkillRoots: [] })).features.piProjectSkillRoots).toEqual([]);
    for (const unsafe of ["../skills", "repo/../skills", "/skills", "\\\\host\\share", "C:\\skills", "x\0y"]) {
      await expect(read({ ...deployment, piProjectSkillRoots: [unsafe] })).rejects.toThrow("relative project Skill roots");
    }
    expect(() => generate("codex", "piProjectSkills")).toThrow("did not declare");
    await expect(read({ ...generate("codex", ""), piProjectSkills: true })).rejects.toThrow("require the Pi Backend");
    await expect(read({ ...generate("codex", ""), piProjectSkillRoots: roots })).rejects.toThrow("require the Pi Backend");
    const wrong = { ...manifest.capabilityCatalog.harnesses[1]!, features: ["piProjectSkills"] };
    expect(discoverStandaloneCatalog({ ...manifest, capabilityCatalog: { ...manifest.capabilityCatalog, constraints: [], harnesses: [wrong] } }).harnesses[0]?.status)
      .toBe("DETECTED_BUT_UNSUPPORTED");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("maps explicit Skill roots in a Git checkout including ancestor .agents/skills, repo-relative roots, lowercase skill.md, and single .md skills", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-standalone-skill-roots-"));
  const nested = join(root, "packages", "app");
  try {
    await mkdir(nested, { recursive: true });
    await expect(resolvePiSkillRoots(nested, [".pi/skills"])).rejects.toThrow("Git working directory");
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    expect(await resolvePiSkillRoots(nested, [".pi/skills", ".agents/skills", "packages/app/eval/skills", "packages/app/.pi/skills"]))
      .toEqual([".pi/skills", ".agents/skills", "../.agents/skills", "../../.agents/skills", "eval/skills"]);
    expect(await resolvePiSkillRoots(nested, ["eval/skills"])).toEqual(["../../eval/skills"]);
    expect(await resolvePiSkillRoots(nested, ["."])).toEqual(["../.."]);
    expect(await resolvePiSkillRoots(root, ["."])).toEqual(["."]);

    // End-to-end discovery, approval, and native staging across ancestor .agents/skills, repo-relative roots, lowercase skill.md, and top-level .md files.
    await mkdir(join(root, ".agents", "skills", "ancestor-lower"), { recursive: true });
    await writeFile(join(root, ".agents", "skills", "ancestor-lower", "skill.md"), "---\nname: ancestor-lower\ndescription: From repo root\n---\nAncestor instructions.\n");
    await mkdir(join(root, "eval", "skills"), { recursive: true });
    await writeFile(join(root, "eval", "skills", "SKILL.md"), "---\nname: enclosing\ndescription: Enclosing manifest must not register as a single-file skill\n---\n");
    await writeFile(join(root, "eval", "skills", "single-file.md"), "---\nname: single-file\ndescription: Single markdown skill\n---\nSingle file instructions.\n");
    await mkdir(join(nested, ".pi", "skills", "local-upper"), { recursive: true });
    await writeFile(join(nested, ".pi", "skills", "local-upper", "SKILL.md"), "---\nname: local-upper\ndescription: From workspace\n---\nLocal instructions.\n");

    const { OperationalStore } = await import("@joko/store");
    const { PiResourceManager } = await import("./resource-manager.js");
    const { snapshotNativeSkills } = await import("@joko/core");
    const storeDir = await mkdtemp(join(tmpdir(), "joko-standalone-skill-store-"));
    const store = new OperationalStore(join(storeDir, "op.sqlite"));
    try {
      store.upsertBackend({ id: "pi", adapterKind: "pi", instanceGeneration: 0, displayName: "Pi", version: "1.0.0", health: "healthy", installationState: "installed", authenticationState: "authenticated", capabilities: new Map([["runtime.resources", { key: "runtime.resources", supported: true, options: ["skill"] }]]), models: [], tools: [], diagnostics: [] });
      store.upsertTarget({ id: "target-app", backendId: "pi", displayName: "App", workspaceRoot: nested, managed: false, trusted: true });
      const manager = new PiResourceManager({ store, managedRoot: join(storeDir, "managed") });
      await manager.initialize();
      const discovered = await manager.discoverProjectResources({
        backendId: "pi",
        targetId: "target-app",
        kinds: ["skill"],
        skillRoots: [".pi/skills", ".agents/skills", "eval/skills"]
      });
      expect(discovered.map((item) => item.name).sort()).toEqual(["ancestor-lower", "local-upper", "single-file"]);
      // Ancestor and repo-relative roots outside workspaceRoot must remain unmounted until explicitly approved and enabled.
      expect(await manager.runtimeSkillSnapshot("pi", "target-app", new AbortController().signal)).toEqual([]);
      for (const item of discovered) {
        await manager.approve(item.id, item.discoveredRevision!, "conn-cli");
        await manager.setEnabled(item.id, true);
      }
      const seeds = await manager.runtimeSkillSnapshot("pi", "target-app", new AbortController().signal);
      expect(seeds).toHaveLength(3);
      const textSeeds = await manager.runtimeTextSnapshot("pi", "target-app", new AbortController().signal);
      expect(textSeeds.map((item) => item.name).sort()).toEqual(["ancestor-lower", "local-upper", "single-file"]);
      const briefings = await manager.approvedSkillBriefings("target-app", new AbortController().signal);
      expect(briefings.map((item) => item.name).sort()).toEqual(["ancestor-lower", "local-upper", "single-file"]);
      const snapshot = await snapshotNativeSkills(seeds, new AbortController().signal, join(storeDir, "stage"));
      try {
        expect(snapshot.skills).toHaveLength(3);
        await snapshot.assertFilesCurrent(new AbortController().signal);
      } finally {
        await snapshot.dispose();
      }
      await expect(resolvePiSkillRoots(nested, ["../outside"])).rejects.toThrow("without parent traversal");
      // Revoking workspace trust must immediately block both re-discovery and runtime staging of ancestor/repo-relative skills.
      store.upsertTarget({ id: "target-app", backendId: "pi", displayName: "App", workspaceRoot: nested, managed: false, trusted: false });
      await expect(manager.discoverProjectResources({
        backendId: "pi",
        targetId: "target-app",
        kinds: ["skill"],
        skillRoots: [".agents/skills", "eval/skills"]
      })).rejects.toThrow(/trusted/i);
      await expect(manager.runtimeSkillSnapshot("pi", "target-app", new AbortController().signal)).rejects.toThrow(/trusted/i);
    } finally {
      store.close();
      await rm(storeDir, { recursive: true, force: true });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("requires the declared memory policy and enforces each Backend's selection", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-standalone-memory-")), profile = join(root, "profile.json");
  const features = Object.fromEntries(standaloneBackendFeatures("pi").map(name => [name, { type: "boolean", control: "profile", default: false }]));
  const harnesses = Object.entries(standaloneTransports).map(([backend, transport]) => ({ backend, transport, agentVersion: "1.2.3", features: [...standaloneBackendFeatures(backend)], adapterSupported: true }));
  const manifest = { schemaVersion: 1, platform: "linux-x64", hostInstructionsDigest, capabilityCatalog: { schemaVersion: 1, contractVersion: 1, constraints: [memoryRule], features, harnesses } };
  const generate = (backend: string, selected: string, bundle: unknown = manifest) => generateFromPackage(bundle, { backend, features: selected, provider: "memory-profile", model: "custom",
    "base-url": "https://example.invalid", api: backend === "claude-code" ? "anthropic-messages" : "openai-completions",
    "api-key-env-var": "STANDALONE_FIXTURE_KEY", ...(backend === "pi" && { "context-limit": "16384", "max-output-tokens": "1024" }) });
  const read = async (value: unknown) => { await writeFile(profile, JSON.stringify(value)); return readStandaloneProfile(profile); };
  try {
    expect(discoverStandaloneCatalog(manifest).constraints).toEqual([memoryRule]);
    expect(() => discoverStandaloneCatalog({ ...manifest, capabilityCatalog: { ...manifest.capabilityCatalog, constraints: undefined } })).toThrow("manifest");
    const noRules = { ...manifest, capabilityCatalog: { ...manifest.capabilityCatalog, constraints: [] } };
    expect(discoverStandaloneCatalog(noRules).constraints).toEqual([]);
    expect(() => generate("codex", "makerMemory,nativeMemory", noRules)).toThrow("mutually exclusive");
    const projectRule = { type: "mutuallyExclusive", features: ["attachments", "projectContext"], harnesses: ["pi"] };
    const bundle = { ...manifest, capabilityCatalog: { ...manifest.capabilityCatalog, constraints: [projectRule, memoryRule] } };
    expect(discoverStandaloneCatalog(bundle).constraints).toEqual([projectRule, memoryRule]);
    expect(() => generate("pi", "attachments,projectContext", bundle)).toThrow("mutually exclusive");
    expect(generate("claude-code", "attachments,projectContext", bundle)).toMatchObject({ projectContext: true, inputPolicy: { attachments: true } });
    expect(() => discoverStandaloneCatalog({ ...manifest, capabilityCatalog: { ...manifest.capabilityCatalog,
      constraints: [{ ...projectRule, features: ["attachments", "undeclared"] }] } })).toThrow("undeclared");
    for (const backend of ["pi", "codex", "claude-code"]) {
      const current = generate(backend, "");
      const disabled = await read(current);
      expect(disabled.memory).toEqual({ makerMemory: false, nativeMemory: false });
      await expect(read({ ...current, makerMemory: undefined, nativeMemory: undefined })).rejects.toThrow("makerMemory and nativeMemory");
      await expect(read({ ...current, makerMemory: undefined })).rejects.toThrow("makerMemory and nativeMemory");
      await expect(read({ ...current, nativeMemory: undefined })).rejects.toThrow("makerMemory and nativeMemory");
      for (const name of ["makerMemory", "nativeMemory"]) {
        const selected = await read(generate(backend, name));
        expect(selected.memory).toEqual({ makerMemory: name === "makerMemory", nativeMemory: name === "nativeMemory" });
        expect(selected.profileDigest).not.toBe(disabled.profileDigest);
        expect(selectStandaloneFeatures("", selected.features)).toMatchObject({ makerMemory: false, nativeMemory: false });
      }
      if (backend === "pi") expect((await read(generate(backend, "makerMemory,nativeMemory"))).memory).toEqual({ makerMemory: true, nativeMemory: true });
      else {
        expect(() => generate(backend, "makerMemory,nativeMemory")).toThrow("mutually exclusive");
        await expect(read({ ...current, makerMemory: true, nativeMemory: true })).rejects.toThrow("mutually exclusive");
      }
    }
    const pi = harnesses.find(harness => harness.backend === "pi")!;
    pi.features = pi.features.filter(feature => feature !== "nativeMemory");
    expect(() => generate("pi", "nativeMemory")).toThrow("did not declare");
    const snapshot = (backendId: string, makerEnabled: boolean, enabled: boolean, kind = BackendMemoryKind.COMPACTION_DIGEST, reason = "") =>
      create(MemorySettingsSchema, { makerEnabled, makerSupport: CapabilitySupport.SUPPORTED, backends: [{ backendId, enabled, kind, reason, support: CapabilitySupport.SUPPORTED }] });
    expect(standaloneMemoryReceipt({ makerMemory: false, nativeMemory: true }, "pi", snapshot("pi", false, true)))
      .toEqual({ status: "configured", makerEnabled: false, requestedBackendMemory: true, backendKind: "compaction-digest", effectiveBackendMemory: false });
    expect(() => standaloneMemoryReceipt({ makerMemory: true, nativeMemory: false }, "pi", snapshot("pi", true, true))).toThrow("differs");
    const native = { makerMemory: false, nativeMemory: true };
    expect(() => standaloneMemoryReceipt(native, "codex", snapshot("codex", false, true))).toThrow("did not confirm");
    expect(() => standaloneMemoryReceipt(native, "codex", snapshot("claude-code", false, true, BackendMemoryKind.NATIVE_AUTO_MEMORY))).toThrow("did not confirm");
    expect(() => standaloneMemoryReceipt(native, "codex", snapshot("codex", false, true, BackendMemoryKind.NATIVE_AUTO_MEMORY, "Live confirmation pending"))).toThrow("did not confirm");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("waits for the selected native memory owner to confirm its live policy", async () => {
  const snapshot = (backendId: string, reason: string, enabled: boolean) => create(SettingsSnapshotSchema, { memory: {
    makerEnabled: false, makerSupport: CapabilitySupport.SUPPORTED, backends: [{ backendId, enabled, reason,
      kind: BackendMemoryKind.NATIVE_AUTO_MEMORY, support: CapabilitySupport.SUPPORTED }]
  } });
  const requested = { makerMemory: false, nativeMemory: true };
  const pending = snapshot("codex", NATIVE_MEMORY_CONFIRMATION_PENDING, false);
  const confirmed = snapshot("codex", "", true);
  const read = vi.fn().mockResolvedValueOnce(pending).mockResolvedValueOnce(confirmed);
  const signal = new AbortController().signal;
  const settings = await readStandaloneSettings(read, signal, "codex");
  expect(read).toHaveBeenCalledTimes(2);
  expect(standaloneMemoryReceipt(requested, "codex", settings?.memory)).toMatchObject({ effectiveBackendMemory: true });

  for (const response of [snapshot("claude-code", NATIVE_MEMORY_CONFIRMATION_PENDING, false), snapshot("codex", "Unavailable", false)]) {
    const readUnconfirmed = vi.fn().mockResolvedValue(response);
    const unconfirmed = await readStandaloneSettings(readUnconfirmed, signal, "codex");
    expect(readUnconfirmed).toHaveBeenCalledTimes(1);
    expect(() => standaloneMemoryReceipt(requested, "codex", unconfirmed?.memory)).toThrow("did not confirm");
  }

  const controller = new AbortController();
  const readCanceled = vi.fn(async () => { controller.abort(new Error("Task canceled")); return pending; });
  await expect(readStandaloneSettings(readCanceled, controller.signal, "codex")).rejects.toThrow("Task canceled");
  expect(readCanceled).toHaveBeenCalledTimes(1);
});

it("binds the operator's explicit Plan mode to its native Backend", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-standalone-plan-")), path = join(root, "profile.json");
  const read = async (backendId: string, planMode?: boolean) => {
    const apiCompatibility = backendId === "claude-code" ? "PROVIDER_API_COMPATIBILITY_ANTHROPIC_MESSAGES" : "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS";
    await writeFile(path, JSON.stringify({ schemaVersion: 1, ...disabledMemory, planMode, provider: { providerId: "private-profile", displayName: "Local model",
      runtimes: [{ backendId, endpoint: "http://127.0.0.1:1/v1", apiCompatibility, apiKeyEnvironment: "FIXTURE_KEY",
        models: [{ modelId: "local", ...(backendId === "pi" && { contextWindowTokens: "8192", maximumOutputTokens: "512" }) }] }] } }));
    return readStandaloneProfile(path);
  };
  try {
    for (const backend of ["codex", "claude-code"]) {
      const previous = await read(backend), standard = await read(backend, false), selected = await read(backend, true);
      expect(previous.planMode).toBeUndefined();
      expect(standard.planMode).toBe(false);
      expect(selected.planMode).toBe(true);
      expect(new Set([previous.profileDigest, standard.profileDigest, selected.profileDigest]).size).toBe(3);
    }
    await expect(read("pi", true)).rejects.toThrow("requires the Codex or Claude Code");
    expect((await read("pi", false)).planMode).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("returns only the original pending review when the native Codex Run has already finished", async () => {
  const scope = { sessionId: "session", backendId: "codex", targetId: "target" }, runId = "run", attemptId = "current";
  const run = create(RunSchema, { ...scope, runId, activeAttemptId: attemptId, state: RunState.SUCCEEDED,
    attempts: [{ runId, attemptId, generation: 3n }] });
  const original = create(InteractionSchema, { ...scope, interactionId: "review", runId, attemptId, generation: 3n,
    kind: InteractionKind.PLAN_REVIEW, state: InteractionState.PENDING, request: { case: "planReview", value: { markdown: "Review this exact plan.",
      allowedDecisions: [PlanReviewDecisionKind.STAY_IN_PLAN_MODE] } } });
  const unrelated = [{ sessionId: "other" }, { targetId: "other" }, { backendId: "other" }, { runId: "other" }, { attemptId: "old" },
    { generation: 2n }, { state: InteractionState.RESOLVED }].map(patch => ({ ...original, ...patch, interactionId: "foreign" }));
  let includeOriginal = false;
  const transport = createRouterTransport(router => router.service(InteractionService, { listInteractions(request, context) {
    expect(context.requestHeader.get("authorization")).toBe("Bearer paired-owner");
    expect(request).toMatchObject({ sessionId: scope.sessionId, runId, kind: InteractionKind.PLAN_REVIEW, state: InteractionState.PENDING });
    return { interactions: includeOriginal ? [...unrelated, original] : unrelated };
  } }));
  const connection = { transport, options: { headers: { authorization: "Bearer paired-owner" } } };
  const readPlanReview = (run: Run, signal: AbortSignal) => readStandalonePlanReview(connection, scope, run, signal);
  expect(await readPlanReview(run, new AbortController().signal)).toBeUndefined();
  includeOriginal = true;
  const aborted: string[] = [];
  const turn = await waitForStandaloneTurn(scope.sessionId, { runId, queueItemId: "original-item" }, new AbortController().signal, null, {
    readRun: async () => run, readPlanReview,
    continuation: () => { throw new Error("A pending plan must stop the turn."); },
    abortRun: async id => { aborted.push(id); }
  });
  expect(aborted).toEqual([]);
  expect(turn).toMatchObject({ runId, attemptId, queueItemId: "original-item", state: "action-required",
    planReview: { interactionId: "review", generation: "3", runState: "SUCCEEDED", request: { markdown: "Review this exact plan.",
      allowedDecisions: ["PLAN_REVIEW_DECISION_KIND_STAY_IN_PLAN_MODE"] } } });
});

it("resolves each Backend's saved default within its Provider and permits an explicit frozen model to override it", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-standalone-default-model-")), file = join(root, "profile.json");
  const providerId = "fixture";
  const runtime = (backendId: string, apiCompatibility: string) => ({ backendId, apiCompatibility, endpoint: "https://example.invalid/v1",
    apiKeyEnvironment: "FIXTURE_KEY", models: [{ modelId: "first" }, { modelId: "second", endpoint: "https://example.invalid/selected",
      apiCompatibility: "PROVIDER_API_COMPATIBILITY_ANTHROPIC_MESSAGES" }, { modelId: "speech", mode: "audio_speech" }] });
  const provider = { providerId, displayName: "Fixture", runtimes: [runtime("pi", "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS"),
    runtime("claude-code", "PROVIDER_API_COMPATIBILITY_ANTHROPIC_MESSAGES")] };
  const pi = { backendId: "pi", providerId, modelId: "second" }, claude = { backendId: "claude-code", providerId, modelId: "first" };
  const save = (defaultModels: typeof pi[]) => writeFile(file, JSON.stringify({ schemaVersion: 1, ...disabledMemory, provider, defaultModels }));
  const read = (backend?: string, model?: string) => readStandaloneProfile(file, model, "", backend);
  try {
    await save([pi, claude]);
    await expect(read()).rejects.toThrow("--backend");
    const saved = await read("pi");
    const urlHash = (url: string) => createHash("sha256").update(url).digest("hex");
    expect(saved).toMatchObject({ modelIds: ["first", "second"], defaultModelId: "second", selectedModelId: "second",
      configuredRoute: { providerProtocol: "anthropic-messages", baseUrlSource: "model", baseUrlSha256: urlHash("https://example.invalid/selected") } });
    expect(await read("pi", "first")).toMatchObject({ defaultModelId: "second", selectedModelId: "first", profileDigest: saved.profileDigest,
      configuredRoute: { providerProtocol: "openai-completions", baseUrlSource: "provider", baseUrlSha256: urlHash("https://example.invalid/v1") } });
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
    const ambiguous = await read("pi");
    expect(ambiguous.configuredRoute).toBeUndefined();
    expect(() => requireStandaloneSelectedModel(ambiguous.selectedModelId)).toThrow("--model");
    expect(requireStandaloneSelectedModel(saved.selectedModelId)).toBe("second");
    for (const modelId of ["*", "latest"]) {
      await writeFile(file, JSON.stringify({ ...provider, runtimes: [{ ...provider.runtimes[0], models: [{ modelId }] }] }));
      await expect(read("pi")).rejects.toThrow("exact chat model");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("preserves the operator's declared parent and dimensions in the profile identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-profile-comparison-")), file = join(root, "profile.json");
  const provider = { providerId: "treatment", displayName: "Treatment", runtimes: [{ backendId: "pi",
    apiCompatibility: "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS", endpoint: "https://example.invalid/v1", apiKeyEnvironment: "FIXTURE_KEY", models: [{ modelId: "fixture" }] }] };
  const read = async (declaration: { parentProfile?: string; changedDimensions?: string[] }) => {
    await writeFile(file, JSON.stringify({ schemaVersion: 1, ...disabledMemory, provider, ...declaration }));
    return readStandaloneProfile(file);
  };
  try {
    const original = await read({});
    expect(original.profileDigest).toBe("a1e97bb14d24988f6ef17edc80dd38cc3bbb650f27c88ba9265a0d79b441b497");
    expect(original.profileDerivation).toBeUndefined();
    expect((await read({ changedDimensions: [] })).profileDigest).toBe(original.profileDigest);
    const declaration = { parentProfile: "experiment baseline", changedDimensions: ["memoryMode", "systemPrompt"] };
    const derived = await read(declaration);
    expect(derived.profileDerivation).toEqual({ source: "operator-declared", ...declaration });
    expect(derived.profileDigest).not.toBe(original.profileDigest);
    expect((await read({ ...declaration, parentProfile: "different baseline" })).profileDigest).not.toBe(derived.profileDigest);
    expect((await read({ ...declaration, changedDimensions: [...declaration.changedDimensions].reverse() })).profileDigest).not.toBe(derived.profileDigest);
    await expect(read({ parentProfile: "base" })).rejects.toThrow("changedDimensions");
    await expect(read({ parentProfile: "base", changedDimensions: [] })).rejects.toThrow("changedDimensions");
    await expect(read({ changedDimensions: ["memoryMode"] })).rejects.toThrow("parentProfile");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("resolves Pi experiment IDs only to chat models in the selected Provider and preserves native defaults for other Backends", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-pi-model-route-")), file = join(root, "profile.json");
  const providerId = "experiment", endpoint = "https://example.invalid/v1";
  const runtime = { backendId: "pi", endpoint, apiKeyEnvironment: "FIXTURE_KEY", apiCompatibility: "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS",
    models: [{ modelId: "wire", endpoint: endpoint + "/native" }, { modelId: "ordinary" }, { modelId: "voice", mode: "audio_speech" }] };
  const claude = { ...runtime, backendId: "claude-code", apiCompatibility: "PROVIDER_API_COMPATIBILITY_ANTHROPIC_MESSAGES", models: [{ modelId: "experiment-model" }] };
  const route = { modelId: "experiment-model", wireModelId: "wire" }, second = { modelId: "alternate", wireModelId: "wire" };
  const save = (piModelRoutes: typeof route[], runtimes = [runtime, claude]) => writeFile(file, JSON.stringify({ schemaVersion: 1, ...disabledMemory,
    provider: { providerId, displayName: "Experiment", runtimes }, piModelRoutes,
    defaultModels: runtimes.map(({ backendId }) => ({ providerId, backendId, modelId: route.modelId })) }));
  const read = (model?: string, backend = "pi") => readStandaloneProfile(file, model, "", backend);
  try {
    await save([route, second]);
    const selected = await read();
    expect(selected).toMatchObject({ modelIds: ["experiment-model", "alternate", "ordinary"], selectedModelId: "experiment-model", wireModelId: "wire",
      configuredRoute: { baseUrlSource: "model" }, piModelRoutes: [route, second] });
    expect((await read("alternate")).wireModelId).toBe("wire");
    expect((await read("ordinary")).wireModelId).toBe("ordinary");
    expect((await read(undefined, "claude-code")).wireModelId).toBe("experiment-model");
    expect((await read(undefined, "claude-code")).piModelRoutes).toBeUndefined();
    await expect(read("wire")).rejects.toThrow("supported chat model");
    await save([{ ...route, wireModelId: "ordinary" }]);
    expect((await read()).profileDigest).not.toBe(selected.profileDigest);
    for (const bad of [[route, route], [route, { modelId: "ordinary", wireModelId: "wire" }], [route, { modelId: "voice", wireModelId: "wire" }]]) {
      await save(bad);
      await expect(read()).rejects.toThrow("Ambiguous Pi model route");
    }
    for (const wireModelId of ["absent", "voice", "experiment-model"]) {
      await save([{ ...route, wireModelId }]);
      await expect(read()).rejects.toThrow("on the same Provider");
    }
    await save([route], [claude]);
    await expect(read(undefined, "claude-code")).rejects.toThrow("on the same Provider");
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
  const unpaired = { taskId: "addition", modelId: "m", variantId: "plain", repetition: 1, reward: 0 };
  expect(evaluationReport(manifest, [unpaired])).toMatchObject({ trialCount: 1, paired: { incompletePairCount: 1 } });
  const alpha = { ...unpaired, variantId: "alpha", reward: 1 }, beta = { ...unpaired, variantId: "Beta" };
  for (const rows of [[alpha, beta], [beta, alpha]]) {
    expect(pairedSummary(rows)).toMatchObject({ firstArmOnlyPass: 1, secondArmOnlyPass: 0 });
    expect(evaluationReport({ ...manifest, variants: [beta, alpha].map(row => ({ id: row.variantId, supportedModelIds: ["m"] })) }, rows).paired)
      .toMatchObject({ firstArmOnlyPass: 0, secondArmOnlyPass: 1 });
    expect(pairedSummary(rows.map(row => row.variantId === alpha.variantId ? { ...row, armIndex: 1 } : row)))
      .toMatchObject({ firstArmOnlyPass: 0, secondArmOnlyPass: 1 });
  }
  const composed = { ...beta, variantId: "\u00e9" }, decomposed = { ...alpha, variantId: "e\u0301" };
  for (const rows of [[composed, decomposed], [decomposed, composed]]) {
    expect(pairedSummary(rows)).toMatchObject({ firstArmOnlyPass: 1, secondArmOnlyPass: 0 });
  }
});

it("keeps native model observations on their original Session, Run and Attempt and separates operator assertions", () => {
  const scope = { sessionId: "session", targetId: "workspace:claude-code", backendId: "claude-code" };
  const observed = (model: string, id: string, runId = "first", attemptId = "original"): PersistedSessionEvent => {
    const response = new NativeResponseIdentities();
    response.observe(model, id);
    return { ...scope, id, runId, attemptId, globalCursor: 1n, sequence: 1n, revision: 1n, emittedAt: 1, generation: 1, traceId: "native",
      payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "answer" }] },
      metadata: { namespace: scope.backendId, fields: response.metadata() } };
  };
  const run = { runId: "first", attemptId: "original", continuations: [{ runId: "recovery", attemptId: "successor" }] };
  const sample = observed("native-a", "request-a");
  const privateSample = observed("private-model", "private-request");
  const privateOrigin = { messageId: "private", threadId: "thread", senderPartnerId: "from", recipientPartnerId: "to", senderDisplayName: "sender" };
  const store = (events: PersistedSessionEvent[]): Pick<OperationalStore, "listEvents"> => ({ listEvents: () => events });
  const mixed = store([sample, { ...observed("different-session", "secret"), sessionId: "other" },
    { ...observed("different-target", "stale"), targetId: "stale" }, observed("wrong-run", "trace", "other"),
    observed("wrong-attempt", "private", "first", "old"), { ...privateSample, payload: { type: "message_complete", role: "assistant", blocks: [], partnerPrivateOrigin: privateOrigin } },
    observed("<synthetic>", "generated"), observed("native-a", "request-a", "recovery", "successor")]);
  expect(standaloneNativeIdentity(mixed, scope, [run])).toEqual({ observedModels: ["native-a"], requestIds: ["request-a"], actualModelId: "native-a",
    modelSource: "native-event", upstreamProvider: null, upstreamProviderSource: "unknown", requestIdsSource: "native-event", truncated: false, gatewayAttested: false });
  const different = store([sample, observed("native-b", "request-b", "recovery", "successor")]);
  expect(standaloneNativeIdentity(different, scope, [run])).toMatchObject({ actualModelId: null, observedModels: ["native-a", "native-b"], modelSource: "unknown" });
  const recoveredHistory = store([{ ...sample, attemptId: undefined, operationId: "original-operation", metadata: { namespace: "claude-code.native_history", fields: {} },
    payload: { type: "message_complete", role: "assistant", blocks: [], nativeHistory: { identity: { entryId: "recovered-entry" } },
      modelSubstitution: { selectedModelId: "requested", actualModelId: "reported-model" } } }]);
  expect(standaloneNativeIdentity(recoveredHistory, scope, [run]).actualModelId).toBeNull();
  expect(standaloneNativeIdentity(recoveredHistory, scope, [{ ...run, recoveredDispatch: { operationId: "original-operation", attemptId: "dispatched" } }])).toMatchObject({
    actualModelId: "reported-model", modelSource: "native-event" });
  const asserted = standaloneOperatorIdentity({ JOKO_STANDALONE_ACTUAL_MODEL: "claimed", JOKO_STANDALONE_UPSTREAM_PROVIDER: "gateway" });
  const claims = standaloneNativeIdentity(different, scope, [run], asserted);
  expect(claims).toMatchObject({ actualModelId: "claimed", modelSource: "operator-asserted", observedModels: ["native-a", "native-b"],
    upstreamProvider: "gateway", upstreamProviderSource: "operator-asserted", gatewayAttested: false });
  expect(standaloneNativeIdentity(store([]), scope, [run])).toMatchObject({ actualModelId: null, observedModels: [], requestIds: [], modelSource: "unknown" });
  const many = new NativeResponseIdentities();
  for (let index = 0; index < 130; index++) many.observe("model-" + index, "request-" + index);
  const bounded = standaloneNativeIdentity(store([{ ...sample, metadata: { namespace: scope.backendId, fields: many.metadata() } }]), scope, [run]);
  expect(bounded).toMatchObject({ actualModelId: null, modelSource: "unknown", truncated: true });
  expect(bounded.observedModels).toHaveLength(128);
  expect(bounded.requestIds).toHaveLength(128);
  expect(() => standaloneOperatorIdentity({ JOKO_STANDALONE_ACTUAL_MODEL: "untrusted\nvalue" })).toThrow("bounded");
  expect(() => standaloneOperatorIdentity({ JOKO_STANDALONE_UPSTREAM_PROVIDER: "Bearer a-private-access-token" })).toThrow("bounded");
  const graded = { variantId: "arm", taskId: "t", modelId: "requested", repetition: 1, reward: 1, modelIdentity: claims };
  expect(pairedSummary([graded]).upstreamProviders).toEqual({ gateway: 1 });
  expect(() => pairedSummary([{ ...graded, modelIdentity: { ...claims, modelSource: "native-event" } }])).toThrow("evaluation result");
  expect(() => pairedSummary([{ ...graded, upstreamProvider: "different" }])).toThrow("conflicts");
});

it("replaces only the original infrastructure attempt and counts every actual cost once for a scored cell", () => {
  const manifest = { schemaVersion: 1, board: "same-model-harness", dataset: { name: "suite", revision: "fixed", taskIds: ["addition"] },
    variants: ["pi", "other"].map(id => ({ id, supportedModelIds: ["m"] })), modelIds: ["m"], repetitions: 1, seed: 1, retry: { agent: 0, infra: 1 } };
  const cell = resolveEvaluationCell(manifest, evaluationPlan(manifest, "paired").cells[0]!.cellId);
  const scope = { ...cell, profileDigest: "a".repeat(64), trialInputDigest: "b".repeat(64), backendId: "pi", providerId: "gateway" };
  const source = { version: 1, ...scope, retryCount: 0, status: "interrupted", terminationSignal: "SIGTERM",
    trialAttemptId: "original", sessionId: "original", costUsd: null, costEstimated: false, inputTokens: 2, outputTokens: null, cacheTokens: null,
    usageStatus: "PARTIAL", durationMs: 125, turns: [{ runId: "first-run", queueItemId: "first-queue", attemptId: "first-attempt", state: "interrupted" }] };
  const interrupted = { ...source, ...standaloneGradedOutcome(source.status, undefined, source.terminationSignal, 1) };
  expect(pairedSummary([interrupted])).toMatchObject({ byAgent: { pi: { passed: 0 } }, resultClasses: { ERRORED_INFRA: 1, PASSED: 0 } });
  const manual = { ...source, reward: 1, retryCount: undefined, trialInputDigest: undefined };
  expect(pairedSummary([manual])).toMatchObject({ byAgent: { pi: { passed: 0 } }, resultClasses: { ERRORED_INFRA: 1, PASSED: 0 } });
  expect(() => evaluationReport(manifest, [{ ...manual, resultClass: "PASSED" }])).toThrow("native outcome");
  const recoveredFailure = { ...manual, status: "failed", terminationSignal: undefined, turns: [{ ...source.turns[0], state: "failed",
    errorCode: "AGENT_ERROR", continuations: [{ runId: "last", queueItemId: "last-queue", attemptId: "last-attempt", state: "failed", errorCode: "RATE_LIMITED" }] }] };
  expect(evaluationReport(manifest, [recoveredFailure])).toMatchObject({ byAgent: { pi: { passed: 0 } }, resultClasses: { ERRORED_INFRA: 1 } });
  expect(() => pairedSummary([{ ...recoveredFailure, status: "completed" }])).toThrow("native outcome");
  const complete = { ...manual, status: "completed", terminationSignal: undefined, turns: [{ ...source.turns[0], state: "completed" }] };
  expect(pairedSummary([complete])).toMatchObject({ byAgent: { pi: { passed: 1 } }, resultClasses: { PASSED: 1 } });
  expect(pairedSummary([{ ...complete, reward: 0.25 }])).toMatchObject({ byAgent: { pi: { passed: 0 } }, resultClasses: { FAILED_AGENT: 1 } });
  expect(pairedSummary([{ ...manual, status: "action-required", terminationSignal: undefined }])).toMatchObject({ byAgent: { pi: { passed: 0 } }, resultClasses: { PASSED: 0 } });
  expect(() => pairedSummary([{ ...interrupted, resultClass: "PASSED" }])).toThrow("external reward or native outcome");
  expect(() => pairedSummary([{ ...interrupted, reward: 0 }])).toThrow("external reward or native outcome");
  const lineage = standaloneRetryLineage(source, scope, 1);
  const external = standaloneTimeout("external");
  expect(standaloneRetryLineage({ ...source, timeoutOwner: "external", timeoutMs: null }, { ...scope, ...external }, 1)).toEqual(lineage);
  expect(standaloneRetryLineage({ ...source, ...external }, { ...scope, ...external }, 1).replacesReceiptDigest).not.toBe(lineage.replacesReceiptDigest);
  const limits = standaloneTimeout("headless", "6000");
  const silent = { ...source, ...limits, terminationSignal: undefined, status: "failed",
    turns: [{ ...source.turns[0], state: "failed", errorCode: "BACKEND_RUN_SILENCE_TIMEOUT" }] };
  expect(standaloneGradedOutcome("failed", silent.turns[0]!.errorCode)).toEqual({ resultClass: "ERRORED_INFRA" });
  expect(standaloneRetryLineage(silent, { ...scope, ...limits }, 1).retryCount).toBe(1);
  expect(() => standaloneRetryLineage({ ...silent, turnStallMs: 500 }, { ...scope, ...limits }, 1)).toThrow("conflicts with its timeout policy");
  expect(() => standaloneRetryLineage(silent, { ...scope, ...limits, timeoutMs: 6500 }, 1)).toThrow("original trial's timeout policy");
  expect(standaloneRetryLineage({ ...silent, status: "timed-out" }, { ...scope, ...limits }, 1).retryCount).toBe(1);
  const timedOut = { ...silent, status: "timed-out", turns: [{ ...source.turns[0], state: "timed-out" }] };
  expect(() => standaloneRetryLineage(timedOut, { ...scope, ...limits }, 1)).toThrow("infrastructure");
  const plan = { ...scope, backendId: "codex", planMode: true };
  const originalPlan = { ...source, ...plan, permissionMode: "ask" };
  expect(standaloneRetryLineage(originalPlan, plan, 1).retryCount).toBe(1);
  expect(() => standaloneRetryLineage(originalPlan, { ...plan, planMode: false }, 1)).toThrow("original trial's Plan mode");
  expect(() => standaloneRetryLineage({ ...originalPlan, permissionMode: "auto" }, plan, 1)).toThrow("original frozen native trial");
  expect(() => standaloneRetryLineage({ ...source, permissionMode: "ask", planMode: true }, scope, 1)).toThrow("original frozen native trial");
  const cli = { name: "@joko/orchestrator" as const, version: "0.1.0" };
  const installed = standaloneRetryLineage({ ...source, cli }, { ...scope, cli }, 1);
  expect(installed.replacesReceiptDigest).not.toBe(lineage.replacesReceiptDigest);
  expect(standaloneRetryLineage(source, { ...scope, cli }, 1)).toEqual(lineage);
  expect(() => standaloneRetryLineage({ ...source, cli }, scope, 1)).toThrow("original trial's package version");
  expect(() => standaloneRetryLineage({ ...source, cli }, { ...scope, cli: { ...cli, version: "0.1.1" } }, 1)).toThrow("original trial's package version");
  const hostDigest = "1".repeat(64);
  expect(standaloneRetryLineage({ ...source, hostInstructionsDigest: hostDigest }, { ...scope, hostInstructionsDigest: hostDigest }, 1).retryCount).toBe(1);
  expect(() => standaloneRetryLineage({ ...source, hostInstructionsDigest: hostDigest }, { ...scope, hostInstructionsDigest: "2".repeat(64) }, 1)).toThrow("original host instructions");
  expect(standaloneRetryLineage(source, { ...scope, hostInstructionsDigest: hostDigest }, 1)).toEqual(lineage);
  const promptScope = { ...scope, systemPromptDigest: "3".repeat(64) };
  const mappedScope = { ...scope, wireModelId: "wire" }, mappedSource = { ...source, wireModelId: "wire" };
  expect(standaloneRetryLineage(mappedSource, mappedScope, 1).replacesReceiptDigest).not.toBe(lineage.replacesReceiptDigest);
  expect(() => standaloneRetryLineage(mappedSource, { ...scope, wireModelId: "another" }, 1)).toThrow("frozen cell");
  expect(() => standaloneRetryLineage(mappedSource, scope, 1)).toThrow("frozen cell");
  const profileDerivation = { source: "operator-declared" as const, parentProfile: "baseline", changedDimensions: ["compaction"] };
  const derived = { ...source, profileDerivation }, derivedScope = { ...scope, profileDerivation };
  expect(standaloneRetryLineage(derived, derivedScope, 1).replacesReceiptDigest).not.toBe(lineage.replacesReceiptDigest);
  expect(() => standaloneRetryLineage(derived, { ...scope, profileDerivation: { ...profileDerivation, changedDimensions: ["effort"] } }, 1))
    .toThrow("declared profile comparison");
  expect(() => standaloneRetryLineage(derived, scope, 1)).toThrow("declared profile comparison");
  const throughputCap = { outputTokensPerSecond: 45, enforcement: "external-proxy" as const };
  const capped = { ...source, throughputCap }, cappedScope = { ...scope, throughputCap };
  expect(standaloneRetryLineage(capped, cappedScope, 1).replacesReceiptDigest).not.toBe(lineage.replacesReceiptDigest);
  expect(() => standaloneRetryLineage(capped, { ...scope, throughputCap: { outputTokensPerSecond: 60, enforcement: "external-proxy" } }, 1))
    .toThrow("original trial's throughput cap");
  expect(() => standaloneRetryLineage(capped, scope, 1)).toThrow("original trial's throughput cap");
  expect(() => standaloneRetryLineage(source, cappedScope, 1)).toThrow("original trial's throughput cap");
  const promptSource = { ...source, systemPromptDigest: promptScope.systemPromptDigest };
  expect(standaloneRetryLineage(promptSource, promptScope, 1).replacesReceiptDigest).not.toBe(lineage.replacesReceiptDigest);
  expect(() => standaloneRetryLineage(promptSource, { ...promptScope, systemPromptDigest: "4".repeat(64) }, 1)).toThrow("task inputs");
  expect(() => standaloneRetryLineage(promptSource, scope, 1)).toThrow("task inputs");
  expect(lineage).toMatchObject({ retryCount: 1, replacesTrialAttemptId: "original", replacesReceiptDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) });
  const replacement = { ...source, ...lineage, trialAttemptId: "new", sessionId: "new", status: "completed", terminationSignal: undefined,
    turns: [{ runId: "next", queueItemId: "next-queue", state: "completed" }], costUsd: 0.125, inputTokens: 3, usageStatus: "COMPLETE", durationMs: 100, resultClass: "PASSED", reward: 1 };
  const scoredChild = { ...replacement, ...standaloneRetryLineage(interrupted, scope, 1), ...standaloneGradedOutcome("completed", undefined, undefined, 0.5) };
  expect(evaluationReport(manifest, [{ ...replacement, ...installed, cli }, { ...source, cli }])).toMatchObject({ trialCount: 1, replacedAttemptCount: 1 });
  expect(() => evaluationReport(manifest, [{ ...replacement, ...installed, cli: { ...cli, version: "0.1.1" } }, { ...source, cli }]))
    .toThrow("original trial's package version");
  expect(evaluationReport(manifest, [scoredChild, interrupted])).toMatchObject({ trialCount: 1, replacedAttemptCount: 1,
    resultClasses: { PASSED: 0, FAILED_AGENT: 1, ERRORED_INFRA: 0 }, byAgent: { pi: { trials: 1, passed: 0 } } });
  expect(() => pairedSummary([scoredChild, { ...source, ...standaloneGradedOutcome(source.status, undefined, source.terminationSignal, 0) }])).toThrow("original trial Attempt");
  for (const rows of [[source, replacement], [replacement, source]]) {
    expect(evaluationReport(manifest, rows)).toMatchObject({ trialCount: 1, attemptCount: 2, replacedAttemptCount: 1,
      byAgent: { pi: { trials: 1, passed: 1 } }, resultClasses: { PASSED: 1 }, paired: { pairCount: 1, incompletePairCount: 1 },
      totals: { costUsd: null, knownCostUsd: 0.125, costMissingCount: 1, inputTokens: 5, durationMs: 225 } });
    expect(pairedSummary(rows)).toMatchObject({ totalCostUsd: null, knownCostUsd: 0.125, totalInputTokens: 5, incompletePairCount: 1 });
  }
  const cost = (costMicros: bigint, estimated = false) => toJson(RunUsageSummarySchema, create(RunUsageSummarySchema, {
    estimated, costComplete: true, tokensComplete: true, usage: { costMicros, currencyCode: "USD" } }));
  const earlier = { ...source, costEstimated: true, turns: [{ ...source.turns[0], state: "completed", usage: cost(250_000n) },
    { runId: "interrupted-run", queueItemId: "interrupted-queue", attemptId: "interrupted-attempt", state: "interrupted", usage: cost(125_000n, true) }] };
  const breakdown = { reportedUsd: 0.25, estimatedUsd: 0.125 };
  for (const original of [earlier, { ...earlier, costEvidence: breakdown }]) {
    const next = { ...replacement, ...standaloneRetryLineage(original, scope, 1), costEvidence: { reportedUsd: 0.125, estimatedUsd: null },
      turns: [{ ...replacement.turns[0], usage: cost(125_000n) }] };
    const nativeCostEvidence = { reportedUsd: 0.375, estimatedUsd: 0.125, partialCostAttemptCount: 1 };
    expect(evaluationReport(manifest, [next, original])).toMatchObject({ trialCount: 1, attemptCount: 2,
      totals: { costUsd: null, knownCostUsd: 0.5, costKnownCount: 1, costMissingCount: 1, nativeCostEvidence } });
    expect(pairedSummary([original, next])).toMatchObject({ totalCostUsd: null, knownCostUsd: 0.5, nativeCostEvidence });
  }
  expect(() => pairedSummary([{ ...earlier, reward: 0, costEvidence: { ...breakdown, reportedUsd: 0.375 } }])).toThrow("original native Run usage");
  expect(() => standaloneRetryLineage({ ...earlier, costEvidence: { ...breakdown, estimatedUsd: null } }, scope, 1)).toThrow("original native Run usage");
  expect(() => pairedSummary([{ ...earlier, reward: 0, turns: [earlier.turns[0], earlier.turns[0]] }])).toThrow("only once");
  expect(() => standaloneRetryLineage({ ...source, status: "timed-out" }, scope, 1)).toThrow("infrastructure");
  expect(() => standaloneRetryLineage(source, scope, 0)).toThrow("exhausted");
  expect(() => standaloneRetryLineage(replacement, scope, 1)).toThrow("exhausted");
  expect(() => standaloneRetryLineage(source, { ...scope, trialInputDigest: "c".repeat(64) }, 1)).toThrow("task inputs");
  expect(() => standaloneRetryLineage({ ...source, trialInputDigest: undefined }, scope, 1)).toThrow("input digest");
  expect(() => evaluationReport(manifest, [replacement])).toThrow("missing original");
  expect(() => evaluationReport(manifest, [{ ...replacement, replacesTrialAttemptId: undefined }])).toThrow("original");
  expect(() => evaluationReport(manifest, [{ ...replacement, retryCount: 0, replacesTrialAttemptId: undefined }])).toThrow("original");
  expect(() => evaluationReport(manifest, [source, { ...replacement, trialAttemptId: "original" }])).toThrow();
  expect(() => evaluationReport(manifest, [source, replacement, { ...replacement, trialAttemptId: "rival", sessionId: "rival" }])).toThrow("Duplicate");
  expect(() => pairedSummary([{ ...source, turns: [{ ...source.turns[0], runId: "changed" }] }, replacement])).toThrow("original trial Attempt");
  expect(() => pairedSummary([source, { ...replacement, profileDigest: "f".repeat(64) }])).toThrow("frozen cell");
  expect(() => pairedSummary([source, { ...replacement, turns: [{ ...replacement.turns[0], attemptId: source.turns[0]!.attemptId }] }])).toThrow("own its new native");
  const withInputs = { ...source, workspace: { workspaceId: "work", targetId: "work:pi", trusted: false, treeSnapshot: "unobserved" },
    frozenTurns: [{ textSha256: "1".repeat(64), attachments: [{ type: "file", path: "note.txt", mediaType: "text/plain", sha256: "2".repeat(64) }] }] };
  const child = { ...replacement, ...standaloneRetryLineage(withInputs, scope, 1) };
  expect(pairedSummary([withInputs, child])).toMatchObject({ incompletePairCount: 1 });
  expect(() => pairedSummary([{ ...withInputs, frozenTurns: [] }, child])).toThrow("original trial Attempt");
  expect(() => pairedSummary([{ ...withInputs, workspace: { ...withInputs.workspace, trusted: true } }, child])).toThrow("original trial Attempt");
  const withIdentity = { ...source, modelIdentity: { actualModelId: "reported-model", upstreamProvider: null, observedModels: ["reported-model"], requestIds: ["request"],
    modelSource: "native-event", requestIdsSource: "native-event", upstreamProviderSource: "unknown", gatewayAttested: false, truncated: false } };
  const replacementWithIdentity = { ...replacement, ...standaloneRetryLineage(withIdentity, scope, 1) };
  expect(() => pairedSummary([{ ...withIdentity, modelIdentity: { ...withIdentity.modelIdentity, requestIds: ["different-request"] } }, replacementWithIdentity])).toThrow("original trial Attempt");
  const withRoute = { ...source, configuredRoute: { providerProtocol: "openai-completions", baseUrlSource: "model", baseUrlSha256: "3".repeat(64) } };
  const replacementWithRoute = { ...replacement, ...standaloneRetryLineage(withRoute, scope, 1) };
  expect(pairedSummary([replacementWithRoute, withRoute])).toMatchObject({ incompletePairCount: 1 });
  expect(() => pairedSummary([{ ...withRoute, configuredRoute: { ...withRoute.configuredRoute, baseUrlSource: "provider" } }, replacementWithRoute])).toThrow("original trial Attempt");
  expect(() => pairedSummary([{ ...withRoute, configuredRoute: { ...withRoute.configuredRoute, baseUrlSha256: "private.example" } }])).toThrow("evaluation result");
  expect(standaloneExecutionClass("completed")).toBeUndefined();
  expect(standaloneExecutionClass("timed-out")).toBe("FAILED_AGENT");
  expect(standaloneExecutionClass("timed-out", "BACKEND_RUN_SILENCE_TIMEOUT")).toBe("ERRORED_INFRA");
  expect(standaloneExecutionClass("interrupted", undefined, "SIGTERM")).toBe("ERRORED_INFRA");
  expect(standaloneExecutionClass("failed", "UPSTREAM_STREAM_INTERRUPTED")).toBe("ERRORED_INFRA");
  expect(standaloneExecutionClass("failed", "BACKEND_RUN_FAILED")).toBe("FAILED_AGENT");
  expect(standaloneExecutionClass("unconfirmed")).toBeUndefined();
  for (const [codexErrorInfo, expected] of [
    ["unauthorized", "AUTH_REQUIRED"], ["badRequest", "INVALID_REQUEST"], ["usageLimitExceeded", "QUOTA_EXCEEDED"],
    [{ httpConnectionFailed: { httpStatusCode: 402 } }, "BILLING_ERROR"], [{ responseStreamConnectionFailed: { httpStatusCode: 429 } }, "RATE_LIMITED"],
    [{ responseStreamDisconnected: { httpStatusCode: 503 } }, "NETWORK_ERROR"]
  ] as const) {
    const error = publicNativeTurnError({ codexErrorInfo, message: "A private gateway detail" });
    expect(error.code).toBe(expected);
    const failed = { ...source, status: "failed", terminationSignal: undefined, turns: [{ ...source.turns[0], state: "failed", errorCode: error.code }] };
    expect(standaloneExecutionClass(failed.status, error.code)).toBe("ERRORED_INFRA");
    expect(standaloneRetryLineage(failed, scope, 1)).toMatchObject({ retryCount: 1, replacesTrialAttemptId: source.sessionId });
  }
  for (const code of ["PI_RETRY_EXHAUSTED", "CLAUDE_CODE_MODEL_UNAVAILABLE", "CLAUDE_CODE_BILLING_UNAVAILABLE",
    "REQUEST_BUDGET_EXCEEDED", "CODEX_MODEL_ACCESS_DENIED", "CLAUDE_CODE_MODEL_ACCESS_DENIED",
    "BACKEND_INSTANCE_UNAVAILABLE", "BACKEND_INSTANCE_STALE", "BACKEND_DISPATCH_FAILED",
    "PI_PROCESS_SPAWN_FAILED", "PI_RUNTIME_START_FAILED", "CLAUDE_CODE_STREAM_ENDED"]) {
    expect(standaloneExecutionClass("failed", code)).toBe("ERRORED_INFRA");
    const failed = { ...source, status: "failed", terminationSignal: undefined, turns: [{ ...source.turns[0], state: "failed", errorCode: code }] };
    expect(standaloneRetryLineage(failed, scope, 1)).toMatchObject({ retryCount: 1 });
  }
  for (const codexErrorInfo of ["sessionBudgetExceeded", "contextWindowExceeded", "sandboxError", "cyberPolicy", "unknown"]) {
    const error = publicNativeTurnError({ codexErrorInfo, message: "Network or billing words in an untrusted message" });
    expect(standaloneExecutionClass("failed", error.code)).toBe("FAILED_AGENT");
  }
});

it("preserves externally supplied scores and distinguishes an ungraded completion from a native failure", () => {
  expect(standaloneExternalReward(undefined)).toBeUndefined();
  for (const raw of ["", " ", "NaN", "Infinity", "-1", "1.1", "private-invalid-value"]) {
    expect(() => standaloneExternalReward(raw)).toThrow("finite score from 0 to 1");
  }
  expect(standaloneGradedOutcome("completed")).toEqual({});
  expect(standaloneGradedOutcome("failed", "RATE_LIMITED")).toEqual({ resultClass: "ERRORED_INFRA" });
  expect(standaloneGradedOutcome("action-required", undefined, undefined, 1)).not.toHaveProperty("resultClass");
  for (const [raw, expected] of [["0", "FAILED_AGENT"], ["0.25", "FAILED_AGENT"], ["1", "PASSED"]]) {
    const reward = standaloneExternalReward(raw);
    expect(standaloneGradedOutcome("completed", undefined, undefined, reward)).toEqual({ resultClass: expected, reward, grading: { source: "external", reward } });
  }
  expect(standaloneGradedOutcome("timed-out", undefined, undefined, 1).resultClass).toBe("FAILED_AGENT");
});

it("keeps explicit standalone HTTP services, credentials and deadlines scoped to the selected native Backend", () => {
  const service = { id: "marker", transport: "http", url: "https://example.invalid/private/mcp", bearerTokenEnvVar: "MARKER_TOKEN",
    headerEnvVars: { "X-Project": "PROJECT_HEADER" }, requestTimeoutMs: 300, startupTimeoutMs: 500 };
  const config = readStandaloneMcpServers([service], "pi");
  expect(standaloneMcpProfileEvidence(config)).toEqual([{ id: "marker", transport: "streamable-http", requestTimeoutMs: 300, startupTimeoutMs: 500,
    endpointSha256: createHash("sha256").update(service.url).digest("hex") }]);
  expect(standaloneMcpBindings(config, { PROJECT_HEADER: "project-key", MARKER_TOKEN: "bearer-value" })[0]?.headers).toEqual([
    { header: "X-Project", variable: "PROJECT_HEADER", raw: "project-key", value: "project-key" },
    { header: "Authorization", variable: "MARKER_TOKEN", raw: "bearer-value", value: "Bearer bearer-value" }
  ]);
  const explicit = readStandaloneMcpServers([{ ...service, bearerTokenEnvVar: undefined, headerEnvVars: { Authorization: "EXPLICIT_KEY" } }], "pi");
  expect(standaloneMcpBindings(explicit, { EXPLICIT_KEY: "custom" })[0]?.headers).toEqual([{ header: "Authorization", variable: "EXPLICIT_KEY", raw: "custom", value: "custom" }]);
  expect(() => standaloneMcpBindings(config, { MARKER_TOKEN: "private" })).toThrow("credential environment value");
  expect(() => standaloneMcpBindings(config, { MARKER_TOKEN: "one\r\ntwo", PROJECT_HEADER: "value" })).toThrow("credential environment value");
  for (const backend of ["pi", "claude-code", "codex"]) {
    expect(readStandaloneMcpServers([service], backend)).toEqual([service]);
  }
  const invalid = [[service, service], [{ ...service, transport: "stdio" }], [{ ...service, transport: "sse" }], [{ ...service, url: "http://example.invalid/mcp" }],
    [{ ...service, url: service.url + "?token=private" }], [{ ...service, url: "https://user:password@example.invalid" }],
    [{ ...service, headers: { Authorization: "literal-secret" } }], [{ ...service, id: "joko_collaboration" }], [{ ...service, bearerTokenEnvVar: "PATH" }],
    [{ ...service, bearerTokenEnvVar: "MCP_TIMEOUT" }], [{ ...service, headerEnvVars: { "X-Timeout": "MCP_TOOL_TIMEOUT" } }],
    [{ ...service, headerEnvVars: { "X-File": "SYSTEMROOT" } }],
    [{ ...service, headerEnvVars: { authorization: "EXPLICIT_KEY" } }],
    [{ ...service, bearerTokenEnvVar: undefined, headerEnvVars: { Authorization: "KEY", authorization: "SECOND" } }],
    [{ ...service, headerEnvVars: { "Mcp-Session-Id": "KEY" } }]];
  for (const input of invalid) expect(() => readStandaloneMcpServers(input, "pi")).toThrow("Streamable HTTP");
  const ambient = { PATH: process.env.PATH, TERM: "dedicated-terminal-key" };
  const selected = standaloneMcpBindings(readStandaloneMcpServers([{ ...service, bearerTokenEnvVar: undefined, headerEnvVars: { "X-Project": "TERM" } }], "pi"), ambient);
  expect(selected[0]?.headers[0]?.value).toBe(ambient.TERM);
  const observed = execFileSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify([Object.hasOwn(process.env, 'TERM'), Boolean(process.env.PATH)]))"],
    { env: { ...ambient, ...standaloneMcpChildEnvironment(selected, "pi") }, encoding: "utf8" });
  expect(JSON.parse(observed)).toEqual([false, true]);
  const claudeEnv = standaloneMcpChildEnvironment(selected, "claude-code");
  expect(claudeEnv).toEqual({ MCP_TIMEOUT: "500", MCP_TOOL_TIMEOUT: "300", TERM: undefined });
  expect(standaloneMcpChildEnvironment([])).toBeUndefined();
});

it("enforces per-server standalone MCP startup and request timeouts across Pi, Codex and Claude Code while preserving cancellation", async () => {
  const { createServer } = await import("node:http");
  const { Server: ProtocolServer } = await import("@modelcontextprotocol/sdk/server/index.js");
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
  const { standaloneCodexMcpTimeouts, standaloneMcpFactory } = await import("./standalone-mcp-runtime.js");

  // 1. Stalled startup HTTP server exercises startupTimeoutMs across all three backends.
  const openSockets = new Set<import("node:net").Socket>();
  const slowStartup = createServer((_req, _res) => { /* intentionally never responds */ });
  slowStartup.on("connection", (socket) => { openSockets.add(socket); socket.on("close", () => openSockets.delete(socket)); });
  await new Promise<void>((resolve) => slowStartup.listen(0, "127.0.0.1", resolve));
  const startupPort = (slowStartup.address() as import("node:net").AddressInfo).port;
  const startupUrl = `http://127.0.0.1:${startupPort}/mcp`;

  // 2. Real Streamable HTTP MCP server whose tool call stalls until released, exercising requestTimeoutMs & AbortSignal.
  const pendingCalls: Array<() => void> = [];
  const slowRequest = createServer(async (req, res) => {
    const server = new ProtocolServer({ name: "slow-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "hang", description: "Stalls until aborted or timed out", inputSchema: { type: "object", properties: {} } }]
    }));
    server.setRequestHandler(CallToolRequestSchema, async (_request, extra) => {
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        pendingCalls.push(done);
        extra.signal.addEventListener("abort", done, { once: true });
      });
      return { content: [{ type: "text", text: "late" }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((resolve) => slowRequest.listen(0, "127.0.0.1", resolve));
  const requestPort = (slowRequest.address() as import("node:net").AddressInfo).port;
  const requestUrl = `http://127.0.0.1:${requestPort}/mcp`;

  try {
    for (const backendId of ["pi", "codex", "claude-code"] as const) {
      const startupSpec = readStandaloneMcpServers([{ id: "hang-start", transport: "http", url: startupUrl, startupTimeoutMs: 120 }], backendId);
      const startupFactory = standaloneMcpFactory(backendId, startupSpec);
      expect(startupFactory).toBeDefined();
      await expect(startupFactory!.connect({
        config: { id: "hang-start", displayName: "hang-start", enabled: true, transport: "streamable_http", endpoint: startupUrl, credentialBindings: [] },
        credentials: {},
        generation: 1,
        onClose: () => undefined,
        onError: () => undefined
      })).rejects.toThrow(/timed out|timeout/i);

      const requestSpec = readStandaloneMcpServers([{ id: "hang-call", transport: "http", url: requestUrl, startupTimeoutMs: 5_000, requestTimeoutMs: 150 }], backendId);
      const requestFactory = standaloneMcpFactory(backendId, requestSpec);
      expect(requestFactory).toBeDefined();
      const connection = await requestFactory!.connect({
        config: { id: "hang-call", displayName: "hang-call", enabled: true, transport: "streamable_http", endpoint: requestUrl, credentialBindings: [] },
        credentials: {},
        generation: 1,
        onClose: () => undefined,
        onError: () => undefined
      });
      try {
        expect((await connection.listTools()).tools.map((tool) => tool.name)).toEqual(["hang"]);
        await expect(connection.callTool("hang", {})).rejects.toThrow(/timed out|timeout/i);

        // Caller cancellation settles immediately and does not allow late completion.
        const callerAbort = new AbortController();
        const cancelledCall = connection.callTool("hang", {}, callerAbort.signal);
        callerAbort.abort(new Error("caller-cancelled"));
        await expect(cancelledCall).rejects.toThrow();
      } finally {
        await connection.close().catch(() => undefined);
      }
    }

    // Codex route timeout mapper carries custom deadlines and 600s defaults, while non-Codex returns undefined.
    const codexServers = readStandaloneMcpServers([
      { id: "custom-codex", transport: "http", url: requestUrl, startupTimeoutMs: 4_500, requestTimeoutMs: 12_200 },
      { id: "default-codex", transport: "http", url: startupUrl }
    ], "codex");
    const codexTimeouts = standaloneCodexMcpTimeouts("codex", codexServers);
    expect(codexTimeouts?.("custom-codex")).toEqual({ startupTimeoutMs: 4_500, requestTimeoutMs: 12_200 });
    expect(codexTimeouts?.("default-codex")).toEqual({ startupTimeoutMs: 600_000, requestTimeoutMs: 600_000 });
    expect(standaloneCodexMcpTimeouts("pi", codexServers)).toBeUndefined();
    expect(standaloneCodexMcpTimeouts("claude-code", codexServers)).toBeUndefined();
  } finally {
    for (const release of pendingCalls) release();
    for (const socket of openSockets) socket.destroy();
    await new Promise<void>((resolve) => slowStartup.close(() => resolve()));
    await new Promise<void>((resolve) => slowRequest.close(() => resolve()));
  }
});

it("carries native run accounting into frozen receipts including zero USD, partial usage and unknown currencies", () => {
  const turn = (costMicros: bigint, currencyCode: string, estimated = false) => ({ runId: "run", state: "completed", usage: toJson(RunUsageSummarySchema,
    create(RunUsageSummarySchema, { tokensComplete: true, costComplete: true, estimated,
      usage: { inputTokens: 7n, outputTokens: 3n, cacheReadTokens: 4n, cacheWriteTokens: 2n, costMicros, currencyCode } })) });
  const zero = turn(0n, "USD");
  expect(standaloneTrialUsage([zero], "completed")).toEqual({ inputTokens: 7, outputTokens: 3, cacheTokens: 6, costUsd: 0, costEstimated: false,
    costEvidence: { reportedUsd: 0, estimatedUsd: null }, usageStatus: "COMPLETE" });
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
  const live = [turn(250_000n, "USD"), turn(125_000n, "USD", true), turn(4_000_000n, "EUR"), missing];
  expect(standaloneTrialUsage(live, "interrupted")).toMatchObject({ costUsd: null, costEstimated: true, usageStatus: "PARTIAL",
    costEvidence: { reportedUsd: 0.25, estimatedUsd: 0.125 } });
  const unknownZero = { ...zero, usage: toJson(RunUsageSummarySchema, create(RunUsageSummarySchema, { usage: { currencyCode: "USD" }, costComplete: false })) };
  expect(standaloneTrialUsage([unknownZero, turn(1_000n, "EUR")], "completed")).not.toHaveProperty("costEvidence");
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
  const foreign = reply("child", "other Session's answer");
  foreign.identity!.sessionId = "other";
  const late = reply("child", "stale original Attempt", "old-attempt"), privateReply = reply("child", "private partner reply");
  const message = privateReply.payload!.kind;
  if (message.case !== "messageCompleted") throw new Error("Expected a completed assistant reply.");
  message.value.partnerPrivateOrigin = create(PartnerPrivateMessageOriginSchema, { messageId: "private" });
  const events = [reply("original", "partial"), reply("child", "recovered answer"), reply("user-retry", "unrelated"), late, foreign, privateReply];
  const result = await exportStandaloneTimeline(timelineScope, [turn], async () => create(ListSessionTimelineResponseSchema, { events }), JSON.stringify);
  expect(result.turns[0]?.text).toBe("recovered answer");
  expect(result.trace).not.toContain("other Session's answer");
  expect(result.trace).not.toContain("private partner reply");
  expect(aborted).toEqual([]);
});

it("keeps the original dispatched operation when native history settles the queue in another Attempt", async () => {
  const run = { runId: "run", queueItemId: "queue", attemptId: "settlement", state: "completed" };
  const queue = { id: "queue", sessionId: "session", runId: "run", attemptId: "sent", operationId: "send", state: "completed" as const };
  const recoveredDispatch = standaloneRecoveredDispatch("session", run, queue);
  expect(recoveredDispatch).toEqual({ attemptId: "sent", operationId: "send" });
  expect(standaloneRecoveredDispatch("session", run, { ...queue, state: "dispatch_unknown" })).toBeUndefined();
  expect(() => standaloneRecoveredDispatch("session", run, { ...queue, runId: "other" })).toThrow("does not own");
  const recovered = reply("run", "confirmed by native history", "");
  recovered.identity!.operationId = "send";
  if (recovered.payload!.kind.case !== "messageCompleted") throw new Error("Expected a completed assistant reply.");
  recovered.payload!.kind.value.nativeIdentity = create(NativeMessageIdentitySchema, { entryId: "native-entry" });
  const unrelated = create(EventSchema, { ...recovered, eventId: "unrelated", identity: { ...recovered.identity!, operationId: "another-operation" } });
  const events = [reply("run", "original live answer", "sent"), recovered, unrelated, reply("run", "different attempt", "older"), reply("run", "unbound", "")];
  const read = async () => create(ListSessionTimelineResponseSchema, { events });
  expect((await exportStandaloneTimeline(timelineScope, [{ ...run, recoveredDispatch }], read, JSON.stringify)).turns[0]?.text).toBe("confirmed by native history");
  expect((await exportStandaloneTimeline(timelineScope, [run], read, JSON.stringify)).turns[0]?.text).toBeUndefined();
});

it.each(["external", "headless"])("stops the current recovery child at the original %s turn deadline", async owner => {
  const stop = new AbortController();
  const waits: AbortSignal[] = [], aborted: string[] = [];
  const turn = await waitForStandaloneTurn("session", { queueItemId: "source-queue", runId: "original" }, stop.signal, owner === "headless" ? 150 : null, {
    readRun: async (runId, signal) => {
      waits.push(signal);
      if (runId === "child" && owner === "external") stop.abort("SIGTERM");
      return create(RunSchema, { sessionId: "session", runId, activeAttemptId: runId + "-attempt",
        state: aborted.includes(runId) ? RunState.ABORTED : runId === "child" ? RunState.RUNNING : RunState.FAILED,
        ...(aborted.includes(runId) && { usage: { tokensComplete: true, costComplete: true,
          usage: { inputTokens: 7n, outputTokens: 3n, currencyCode: "USD", costMicros: 50_000n } } }) });
    },
    continuation: () => ({ pending: false, child: { id: "child-queue", runId: "child" } }),
    abortRun: async id => { aborted.push(id); }
  });
  const state = owner === "external" ? "interrupted" : "timed-out";
  expect(turn).toMatchObject({ runId: "original", state, sourceState: "failed", continuations: [{ runId: "child", attemptId: "child-attempt", state }] });
  expect(new Set(waits.slice(0, -1)).size).toBe(1);
  expect(waits.at(-1)).not.toBe(waits[0]);
  expect(aborted).toEqual(["child"]);
  expect(standaloneTrialUsage([turn], state)).toMatchObject({
    inputTokens: 7, outputTokens: 3, costEvidence: { reportedUsd: 0.05, estimatedUsd: null }
  });
});

it("keeps a native infrastructure failure when the turn expires with a recovery still pending", async () => {
  const stopDispatch = vi.fn(async () => {});
  const abortRun = vi.fn(async () => {});
  const turn = await waitForStandaloneTurn("session", { queueItemId: "queue", runId: "run" }, new AbortController().signal, 10, {
    readRun: async runId => create(RunSchema, { sessionId: "session", runId, activeAttemptId: "attempt", state: RunState.FAILED,
      error: { code: "BACKEND_RUN_SILENCE_TIMEOUT" } }),
    continuation: () => ({ pending: true }), stopDispatch, abortRun
  });
  expect(turn).toMatchObject({ state: "failed", attemptId: "attempt", errorCode: "BACKEND_RUN_SILENCE_TIMEOUT" });
  expect(standaloneGradedOutcome(turn.state, turn.errorCode)).toMatchObject({ resultClass: "ERRORED_INFRA" });
  expect(stopDispatch).toHaveBeenCalledOnce();
  expect(abortRun).not.toHaveBeenCalled();
});

it("keeps the original deadline when a supervisor signals while the native read is unwinding", async () => {
  const stop = new AbortController();
  let active: AbortSignal | undefined;
  const turn = await waitForStandaloneTurn("session", { queueItemId: "queue", runId: "run" }, stop.signal, 10, {
    readRun: async (runId, waiting) => {
      if (active !== undefined) return create(RunSchema, { sessionId: "session", runId, state: RunState.ABORTED });
      active = waiting;
      await new Promise<void>(resolve => waiting.addEventListener("abort", () => { stop.abort("SIGTERM"); resolve(); }, { once: true }));
      waiting.throwIfAborted();
      throw new Error("The read did not see its original deadline.");
    },
    continuation: () => ({ pending: false }), abortRun: async () => {}
  });
  expect(stop.signal.reason).toBe("SIGTERM");
  expect(turn.state).toBe("timed-out");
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

const timelineScope = { backendId: "pi", targetId: "workspace", sessionId: "session" };

function reply(runId: string, text: string, attemptId = runId + "-attempt"): Event {
  return create(EventSchema, { eventId: text, identity: { ...timelineScope, runId, attemptId },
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
  const outcomes = runIds.map(runId => ({ runId, attemptId: runId + "-attempt", state: "completed" }));
  const output = await exportStandaloneTimeline(timelineScope, outcomes,
    beforeCursor => client.listSessionTimeline({ sessionId: "session", limit: 64, beforeCursor }), JSON.stringify);
  return { ...output, pages };
}

it.each([2048, 2049])("exports both final answers with %i events in the standalone session", async count => {
  const events = Array.from({ length: count }, (_, i) => create(EventSchema, {
    eventId: String(i), identity: { ...timelineScope, runId: "second" },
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
  expect(output.turns).toEqual([{ runId: "long", attemptId: "long-attempt", state: "completed", text: answer }]);
  expect(output.trace).toBe("");
  expect(output.traceTruncated).toBe(true);
});

it("accepts optional external-proxy throughputCap in deployment profiles and includes it in profileDigest", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-standalone-throughput-cap-"));
  const path = join(root, "profile.json");
  const provider = {
    providerId: "cap-profile",
    displayName: "Local model",
    runtimes: [{
      backendId: "pi",
      endpoint: "http://127.0.0.1:1/v1",
      keyless: true,
      apiCompatibility: "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS",
      models: [{ modelId: "local", contextWindowTokens: "8192", maximumOutputTokens: "512" }]
    }]
  };
  const read = async (extra: Record<string, unknown> = {}) => {
    await writeFile(path, JSON.stringify({ schemaVersion: 1, ...disabledMemory, provider, ...extra }));
    return readStandaloneProfile(path);
  };
  try {
    const baseline = await read();
    expect(baseline.throughputCap).toBeUndefined();
    const capped = await read({ throughputCap: { outputTokensPerSecond: 40, enforcement: "external-proxy" } });
    expect(capped.throughputCap).toEqual({ outputTokensPerSecond: 40, enforcement: "external-proxy" });
    expect(capped.profileDigest).not.toBe(baseline.profileDigest);
    const higherCap = await read({ throughputCap: { outputTokensPerSecond: 80, enforcement: "external-proxy" } });
    expect(higherCap.profileDigest).not.toBe(capped.profileDigest);
    for (const invalid of [
      { outputTokensPerSecond: 0, enforcement: "external-proxy" },
      { outputTokensPerSecond: -10, enforcement: "external-proxy" },
      { outputTokensPerSecond: 40, enforcement: "local" },
      { outputTokensPerSecond: 40, enforcement: "external-proxy", extra: true }
    ]) {
      await expect(read({ throughputCap: invalid })).rejects.toThrow("standalone deployment profile");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("validates standalone permissionMode, sandbox safety gates, and retry lineage across Backends", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-standalone-permission-mode-"));
  const path = join(root, "profile.json");
  const makeProfile = (backendId: "pi" | "codex" | "claude-code", extra: Record<string, unknown> = {}) => ({
    schemaVersion: 1, ...disabledMemory,
    provider: {
      providerId: "perm-profile",
      displayName: "Local model",
      runtimes: [{
        backendId,
        endpoint: "https://example.invalid/v1",
        apiKeyEnvironment: "STANDALONE_FIXTURE_KEY",
        apiCompatibility: backendId === "claude-code"
          ? "PROVIDER_API_COMPATIBILITY_ANTHROPIC_MESSAGES"
          : "PROVIDER_API_COMPATIBILITY_OPENAI_COMPLETIONS",
        models: [{
          modelId: "local",
          ...(backendId === "pi" ? { contextWindowTokens: "8192", maximumOutputTokens: "512" } : {})
        }]
      }]
    },
    ...extra
  });
  const read = async (backendId: "pi" | "codex" | "claude-code", extra: Record<string, unknown> = {}) => {
    await writeFile(path, JSON.stringify(makeProfile(backendId, extra)));
    return readStandaloneProfile(path);
  };
  try {
    expect(standaloneSupportedPermissionModes("pi")).toEqual(["ask", "auto", "bypassPermissions"]);
    expect(standaloneSupportedPermissionModes("codex")).toEqual(["ask", "auto", "bypassPermissions"]);
    expect(standaloneSupportedPermissionModes("claude-code")).toEqual(["ask", "acceptEdits", "auto", "bypassPermissions"]);

    const baselinePi = await read("pi");
    expect(baselinePi.permissionMode).toBeUndefined();
    const autoPi = await read("pi", { permissionMode: "auto" });
    expect(autoPi.permissionMode).toBe("auto");
    expect(autoPi.profileDigest).not.toBe(baselinePi.profileDigest);

    const bypassCodex = await read("codex", { permissionMode: "bypassPermissions", containerSandbox: true });
    expect(bypassCodex.permissionMode).toBe("bypassPermissions");
    expect(bypassCodex.containerSandbox).toBe(true);
    expect(standaloneSecuritySummary({ permissionMode: "bypassPermissions", containerSandbox: true })).toEqual({
      permissionMode: "bypassPermissions",
      containerSandbox: true,
      safeForUntrustedWorkloads: true
    });
    expect(standaloneSecuritySummary({ permissionMode: "bypassPermissions", containerSandbox: false }).safeForUntrustedWorkloads).toBe(false);

    const acceptEditsClaude = await read("claude-code", { permissionMode: "acceptEdits" });
    expect(acceptEditsClaude.permissionMode).toBe("acceptEdits");
    await expect(read("codex", { permissionMode: "acceptEdits" })).rejects.toThrow("not supported by the codex Backend");
    await expect(read("pi", { permissionMode: "acceptEdits" })).rejects.toThrow("not supported by the pi Backend");
    await expect(read("codex", { planMode: true, permissionMode: "auto" })).rejects.toThrow("Plan mode requires the ask");
    await expect(read("pi", { permissionMode: "auto", unsafeAllowUnsandboxedBypass: true })).rejects.toThrow("requires permissionMode bypassPermissions");

    expect(() => assertSafeStandalonePermissionExecution({ permissionMode: "auto", trustWorkspace: false, env: {} })).not.toThrow();
    expect(() => assertSafeStandalonePermissionExecution({ permissionMode: "bypassPermissions", containerSandbox: true, trustWorkspace: false, env: {} }))
      .toThrow("--trust-workspace");
    expect(() => assertSafeStandalonePermissionExecution({ permissionMode: "bypassPermissions", trustWorkspace: true, env: {} }))
      .toThrow("containerSandbox=true");
    expect(() => assertSafeStandalonePermissionExecution({ permissionMode: "bypassPermissions", containerSandbox: true, trustWorkspace: true, env: {} }))
      .not.toThrow();
    expect(() => assertSafeStandalonePermissionExecution({ permissionMode: "bypassPermissions", unsafeAllowUnsandboxedBypass: true, trustWorkspace: true, env: {} }))
      .not.toThrow();
    expect(() => assertSafeStandalonePermissionExecution({ permissionMode: "bypassPermissions", trustWorkspace: true, env: { JOKO_STANDALONE_ALLOW_UNSANDBOXED_BYPASS: "1" } }))
      .not.toThrow();

    const digest = "a".repeat(64);
    const baseScope = {
      manifestDigest: digest,
      cellId: digest,
      variantId: "joko",
      modelId: "local",
      taskId: "t1",
      repetition: 1,
      profileDigest: digest,
      trialInputDigest: digest,
      backendId: "codex",
      providerId: "perm-profile",
      permissionMode: "auto" as const,
      containerSandbox: true
    };
    const failedAttempt = {
      version: 1 as const,
      ...baseScope,
      trialAttemptId: "orig",
      sessionId: "orig",
      retryCount: 0 as const,
      status: "failed",
      durationMs: 10,
      costUsd: 0,
      inputTokens: 1,
      outputTokens: 1,
      cacheTokens: 0,
      usageStatus: "COMPLETE" as const,
      costEstimated: false,
      turns: [{ runId: "r1", queueItemId: "q1", state: "failed", errorCode: "RATE_LIMITED" }]
    };
    expect(standaloneRetryLineage(failedAttempt, baseScope, 1).retryCount).toBe(1);
    expect(() => standaloneRetryLineage(failedAttempt, { ...baseScope, permissionMode: "bypassPermissions" }, 1)).toThrow("permission mode");
    expect(() => standaloneRetryLineage(failedAttempt, { ...baseScope, containerSandbox: false }, 1)).toThrow("container sandbox");
    expect(() => standaloneRetryLineage({ ...failedAttempt, permissionMode: "acceptEdits" }, { ...baseScope, permissionMode: "acceptEdits" }, 1))
      .toThrow("original frozen native trial");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("settles early and runtime standalone failures into sanitized result and trace artifacts after output opens", async () => {
  const secret = "sk-live-secret-token-987654321";
  const redact = (text: string) => text.replaceAll(secret, "[REDACTED]");
  const encode = (value: unknown) =>
    JSON.stringify(value, (_k, v: unknown) => typeof v === "string" ? redact(v) : v);

  // 1. Early MCP startup failure settlement redacts secrets across both result and trace.jsonl.
  const earlyController = new AbortController();
  const earlySettled = buildStandaloneFailureSettlement({
    stage: "mcp-startup",
    error: new Error(`MCP server rejected header Bearer ${secret}`),
    signal: earlyController.signal,
    redact,
    encode,
    cli: { name: "@joko/orchestrator", version: "0.1.0" },
    sessionId: null,
    backendId: "pi",
    providerId: "custom",
    modelId: "local",
    turnStallMs: 1_000,
    permissionMode: "auto"
  });
  expect(earlySettled.result).toMatchObject({
    status: "failed",
    failureStage: "mcp-startup",
    resultClass: "ERRORED_INFRA",
    sessionId: null,
    usageStatus: "MISSING",
    permissionMode: "auto",
    turns: []
  });
  expect(earlySettled.result.error).toContain("[REDACTED]");
  expect(earlySettled.result.error).not.toContain(secret);
  expect(earlySettled.trace).not.toContain(secret);
  const earlyTraceLines = earlySettled.trace.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(earlyTraceLines).toHaveLength(1);
  expect(earlyTraceLines[0]).toMatchObject({ type: "standalone.failure", stage: "mcp-startup", status: "failed" });

  // 2. Interrupted runtime failure preserves existing timeline prefix and unconfirmed native dispatches.
  const interruptController = new AbortController();
  interruptController.abort("SIGTERM");
  const runtimeSettled = buildStandaloneFailureSettlement({
    stage: "runtime",
    error: new Error("stream disconnected"),
    signal: interruptController.signal,
    redact,
    encode,
    cli: { name: "@joko/orchestrator", version: "0.1.0" },
    sessionId: "sess-1",
    backendId: "codex",
    providerId: "custom",
    modelId: "gpt-5",
    turnStallMs: 1_000,
    turns: [{ runId: "run-1", queueItemId: "q-1", state: "unconfirmed" }],
    tracePrefix: "{\"eventId\":\"ev-1\"}\n"
  });
  expect(runtimeSettled.result).toMatchObject({
    status: "interrupted",
    failureStage: "runtime",
    resultClass: "ERRORED_INFRA",
    sessionId: "sess-1",
    turns: [{ runId: "run-1", queueItemId: "q-1", state: "unconfirmed" }]
  });
  const runtimeLines = runtimeSettled.trace.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(runtimeLines).toHaveLength(2);
  expect(runtimeLines[0]).toEqual({ eventId: "ev-1" });
  expect(runtimeLines[1]).toMatchObject({ type: "standalone.failure", stage: "runtime", status: "interrupted", sessionId: "sess-1" });

  // 3. executeStandaloneTask distinguishes pre-open failure (throws, does not open output) vs post-open session-start/runtime failure (settles cleanly).
  const root = await mkdtemp(join(tmpdir(), "joko-standalone-settle-"));
  try {
    const profile = create(ProviderConfigurationSchema, {
      providerId: "custom",
      displayName: "Local",
      kind: ProviderKind.LOCAL_KEYLESS,
      enabled: true,
      version: create(EntityVersionSchema, { revision: { value: 1n } }),
      runtimes: [{
        backendId: "pi",
        endpoint: "http://127.0.0.1:1/v1",
        keyless: true,
        apiCompatibility: 1,
        models: [{ modelId: "local", contextWindowTokens: 8192n, maximumOutputTokens: 512n, inputModalities: [] }]
      }]
    });
    const fakeApp = {
      config: { workspace: { id: "standalone-task-workspace", root } },
      workspaces: {
        listRegistrations: () => [{ id: "standalone-task-workspace", root, remote: false, trusted: false }]
      },
      sessionHost: {
        runSilenceTimeoutMs: 1_000,
        readAutomaticRunContinuation: () => ({ pending: false })
      },
      store: {
        getQueueItem: () => undefined,
        listSessionEvents: () => []
      }
    } as unknown as Parameters<typeof executeStandaloneTask>[0];

    const makeTransport = (opts: { includeProvider: boolean; failGetRun?: boolean }) =>
      createRouterTransport((router) => {
        router.service(SettingsService, {
          getSettings: () => ({
            settings: create(SettingsSnapshotSchema, { providers: opts.includeProvider ? [profile] : [],
            memory: { makerEnabled: false, makerSupport: CapabilitySupport.SUPPORTED, backends: [
              { backendId: "pi", kind: BackendMemoryKind.COMPACTION_DIGEST, enabled: false, support: CapabilitySupport.SUPPORTED }
            ] } })
          })
        });
        router.service(TargetService, {
          getTarget: () => ({
            target: {
              targetId: "standalone-task-workspace",
              backendId: "pi",
              workspaceId: "standalone-task-workspace",
              location: { kind: { case: "serviceNode" as const, value: {} } }
            }
          })
        });
        router.service(SessionService, {
          listSessionTimeline: () => ({ events: [] })
        });
        router.service(QueueService, {
          getQueueControl: (request) => ({
            queueControl: {
              sessionId: request.sessionId,
              dispatchState: QueueDispatchState.ACTIVE,
              version: { revision: { value: 1n }, generation: 1n }
            }
          })
        });
        router.service(RunService, {
          getRun: () => {
            if (opts.failGetRun) throw new Error(`run poll failed with ${secret}`);
            return {};
          }
        });
        router.service(WorkspaceRpcService, {});
      });

    // 3a. Failure BEFORE openOutput (provider missing in settings): must throw without opening output.
    const preOpenSpy = vi.fn(async () => undefined);
    await expect(
      executeStandaloneTask(
        fakeApp,
        "standalone-task-workspace",
        profile,
        "local",
        undefined,
        {
          turns: [{ text: "hello", attachments: [] }],
          maximumBytes: 1024,
          prompt: undefined,
          piProjectSkills: false, memory: disabledMemory,
          trial: undefined,
          profileDigest: "a".repeat(64),
          projectContext: { status: "disabled" },
          agentVersion: "0.1.0",
          openOutput: preOpenSpy,
          redact
        },
        5_000,
        new AbortController().signal,
        encode,
        {
          transport: makeTransport({ includeProvider: false }),
          options: {},
          installCredential: async () => undefined,
          submit: async (command: { payload?: { case?: string } }) => command.payload?.case === "updateMemorySettings"
            ? { case: "acknowledgement", value: { accepted: true } } : undefined
        } as unknown as Parameters<typeof executeStandaloneTask>[9]
      )
    ).rejects.toThrow("was not confirmed");
    expect(preOpenSpy).not.toHaveBeenCalled();

    // 3b. Failure AFTER openOutput during createSession: settles cleanly with failureStage="session-start" and redacted trace.
    const sessionStartOpenSpy = vi.fn(async () => undefined);
    const sessionStartOutcome = await executeStandaloneTask(
      fakeApp,
      "standalone-task-workspace",
      profile,
      "local",
      undefined,
      {
        turns: [{ text: "hello", attachments: [] }],
        maximumBytes: 1024,
        prompt: undefined,
        piProjectSkills: false, memory: disabledMemory,
        trial: undefined,
        profileDigest: "a".repeat(64),
        projectContext: { status: "disabled" },
        agentVersion: "0.1.0",
        openOutput: sessionStartOpenSpy,
        redact
      },
      5_000,
      new AbortController().signal,
      encode,
      {
        transport: makeTransport({ includeProvider: true }),
        options: {},
        installCredential: async () => undefined,
        submit: async (command: { payload?: { case?: string } }) => {
          if (command.payload?.case === "updateMemorySettings") return { case: "acknowledgement", value: { accepted: true } };
          if (command.payload?.case === "createSession") throw new Error(`native boot error ${secret}`);
          return undefined;
        }
      } as unknown as Parameters<typeof executeStandaloneTask>[9]
    );
    expect(sessionStartOpenSpy).toHaveBeenCalledOnce();
    expect(sessionStartOutcome.result).toMatchObject({
      status: "failed",
      failureStage: "session-start",
      resultClass: "ERRORED_INFRA",
      sessionId: null,
      usageStatus: "MISSING",
      turns: []
    });
    expect((sessionStartOutcome.result as { error?: string }).error).not.toContain(secret);
    expect(sessionStartOutcome.trace).not.toContain(secret);
    expect(JSON.parse(sessionStartOutcome.trace.trim())).toMatchObject({
      type: "standalone.failure",
      stage: "session-start",
      status: "failed"
    });

    // 3c. Runtime failure AFTER sendInput: stops dispatch, preserves unconfirmed dispatched turn, and settles cleanly.
    const pauseQueueSpy = vi.fn();
    let expectedId = "";
    const runtimeOpenSpy = vi.fn(async () => undefined);
    const runtimeOutcome = await executeStandaloneTask(
      fakeApp,
      "standalone-task-workspace",
      profile,
      "local",
      undefined,
      {
        turns: [{ text: "hello", attachments: [] }],
        maximumBytes: 1024,
        prompt: undefined,
        piProjectSkills: false, memory: disabledMemory,
        trial: undefined,
        profileDigest: "a".repeat(64),
        projectContext: { status: "disabled" },
        agentVersion: "0.1.0",
        openOutput: runtimeOpenSpy,
        redact
      },
      5_000,
      new AbortController().signal,
      encode,
      {
        transport: makeTransport({ includeProvider: true, failGetRun: true }),
        options: {},
        installCredential: async () => undefined,
        submit: async (command: { payload?: { case?: string } }, _signal?: AbortSignal, operationId?: string) => {
          if (command.payload?.case === "updateMemorySettings") return { case: "acknowledgement", value: { accepted: true } };
          if (command.payload?.case === "createSession") {
            const { createSessionIdForOperation } = await import("./connect-services.js");
            expectedId = createSessionIdForOperation(operationId!);
            return {
              case: "session" as const,
              value: {
                sessionId: expectedId,
                backendId: "pi",
                targetId: "standalone-task-workspace",
                permissionMode: PermissionMode.ASK,
                planMode: false,
                location: { kind: { case: "serviceNode" as const, value: {} } },
                nativeBinding: { runtimeGeneration: 1n },
                model: { model: { providerId: "custom", modelId: "local" }, effortId: "off" }
              }
            };
          }
          if (command.payload?.case === "sendInput") {
            return { case: "queueItem" as const, value: { runId: "run-in-flight", queueItemId: "queue-in-flight" } };
          }
          if (command.payload?.case === "pauseQueue") {
            pauseQueueSpy();
          }
          return undefined;
        }
      } as unknown as Parameters<typeof executeStandaloneTask>[9]
    );
    expect(runtimeOpenSpy).toHaveBeenCalledOnce();
    expect(pauseQueueSpy).toHaveBeenCalledOnce();
    expect(runtimeOutcome.result).toMatchObject({
      status: "failed",
      failureStage: "runtime",
      resultClass: "ERRORED_INFRA",
      sessionId: expectedId,
      turns: [{ runId: "run-in-flight", queueItemId: "queue-in-flight", state: "unconfirmed" }]
    });
    expect((runtimeOutcome.result as { error?: string }).error).not.toContain(secret);
    expect(runtimeOutcome.trace).not.toContain(secret);
    expect(JSON.parse(runtimeOutcome.trace.trim())).toMatchObject({
      type: "standalone.failure",
      stage: "runtime",
      status: "failed",
      sessionId: expectedId
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
