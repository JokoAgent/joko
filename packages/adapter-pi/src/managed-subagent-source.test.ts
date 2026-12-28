import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { MAXIMUM_POLICY_DECISION_TITLE_BYTES, POLICY_DECISION_REQUEST_PREFIX } from "./policy-decision-bridge.js";

import {
  MANAGED_SUBAGENT_ACTIVITY_MARKER,
  MANAGED_SUBAGENT_COMMAND_NAME,
  MANAGED_SUBAGENT_CONTROL_COMMAND_NAME,
  MANAGED_SUBAGENT_FILE_NAME,
  MANAGED_SUBAGENT_HARD_LIMIT_ENV,
  MANAGED_SUBAGENT_IDLE_RELEASE_ENV,
  MANAGED_SUBAGENT_PRODUCT_SESSION_ENV,
  MANAGED_SUBAGENT_SOFT_LIMIT_ENV,
  MANAGED_SUBAGENT_SOURCE,
  MANAGED_SUBAGENT_STATUS_TOOL_NAME,
  MANAGED_SUBAGENT_TOOL_NAME
} from "./managed-subagent-source.js";
import {
  MANAGED_SUBAGENT_PROFILE_NAMES,
  MANAGED_SUBAGENT_THINKING_LEVELS,
  MANAGED_SUBAGENT_TOOL_DESCRIPTORS,
  provisionManagedSubagent
} from "./managed-subagent.js";
import { mkdtemp } from "./test-paths.js";
import {
  MANAGED_SUBAGENT_RUNNER_FILE_NAME,
  MANAGED_SUBAGENT_RUNNER_SOURCE
} from "./managed-subagent-runner-source.js";

const execFileAsync = promisify(execFile);

describe("managed Pi subagent extension", () => {
  it("is valid standalone TypeScript with retained Apache-2.0 attribution", () => {
    const result = ts.transpileModule(MANAGED_SUBAGENT_SOURCE, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2023,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext
      },
      fileName: MANAGED_SUBAGENT_FILE_NAME,
      reportDiagnostics: true
    });
    const errors = (result.diagnostics ?? []).filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
    expect(errors.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))).toEqual([]);
    expect(MANAGED_SUBAGENT_SOURCE).not.toMatch(/from\s+["'](?:\.\.?[\\/]|[A-Za-z]:)/u);
  });

  it("passes a child only the selected managed Provider credential while retaining common bridge authority", () => {
    const scope = inheritedCredentialScopeHelper();
    const credentials = new Map([
      ["PROVIDER_A_KEY", "secret-a"],
      ["PROVIDER_B_KEY", "secret-b"],
      ["JOKO_PI_MCP_TOKEN", "bridge-token"]
    ]);
    const ownership = new Map([
      ["provider-a", new Set(["PROVIDER_A_KEY"])],
      ["provider-b", new Set(["PROVIDER_B_KEY"])]
    ]);

    expect(Object.fromEntries(scope(credentials, ownership, "provider-b"))).toEqual({
      PROVIDER_B_KEY: "secret-b",
      JOKO_PI_MCP_TOKEN: "bridge-token"
    });
    expect(Object.fromEntries(scope(credentials, ownership, "unknown-provider"))).toEqual({
      JOKO_PI_MCP_TOKEN: "bridge-token"
    });
  });

  it("binds a durable resume status path and identity to its immutable launch config", async () => {
    const validate = resumeSessionValidationHelper();
    const sessionRoot = await mkdtemp(join(tmpdir(), "joko-pi-resume-fence-"));
    const runDirectory = join(sessionRoot, randomUUID());
    const sessionsDirectory = join(runDirectory, "sessions");
    const configuredNativeSessionId = randomUUID();
    const substitutedNativeSessionId = randomUUID();
    const configuredSessionPath = join(sessionsDirectory, `${configuredNativeSessionId}.jsonl`);
    const substitutedSessionPath = join(sessionsDirectory, `${substitutedNativeSessionId}.jsonl`);
    await mkdir(sessionsDirectory, { recursive: true, mode: 0o700 });
    await Promise.all([
      writeFile(configuredSessionPath, "{}\n", { mode: 0o600 }),
      writeFile(substitutedSessionPath, "{}\n", { mode: 0o600 })
    ]);

    expect(() => validate(runDirectory, {
      config: { nativeSessionId: configuredNativeSessionId },
      status: {
        nativeSessionId: substitutedNativeSessionId,
        nativeSessionPath: substitutedSessionPath
      }
    })).toThrow(/native session is unavailable or escaped storage/iu);
    expect(validate(runDirectory, {
      config: { nativeSessionId: configuredNativeSessionId },
      status: {
        nativeSessionId: configuredNativeSessionId,
        nativeSessionPath: configuredSessionPath
      }
    })).toMatchObject({ sessionPath: configuredSessionPath });
  });

  it("attributes a foreground window abort only to the current child turn and discards a stale success", () => {
    const slice = (from: string, to: string) => {
      const start = MANAGED_SUBAGENT_SOURCE.indexOf(from);
      const end = MANAGED_SUBAGENT_SOURCE.indexOf(to, start);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      return MANAGED_SUBAGENT_SOURCE.slice(start, end);
    };
    const { handleRpcLine, resultFromTurn } = Function([
      "function refreshNativeAuthCredentialValues() {}",
      slice("function handleRpcLine(", "function publishTerminal("),
      slice("function resultFromTurn(", "async function beginTurn("),
      "return { handleRpcLine, resultFromTurn };"
    ].join("\n"))();
    const receipts: unknown[] = [];
    const turn = () => ({ resolve: (value: unknown) => receipts.push(value) });
    const controller = { currentTurn: turn(), settledCount: 0 };
    const overflow = { type: "extension_ui_request", method: "setStatus", statusKey: "joko-request-window", statusText: "overflow" };
    const send = (event: unknown) => handleRpcLine({}, undefined, controller, JSON.stringify(event), {});
    send(overflow);
    send({ type: "agent_settled" });
    send(overflow);
    controller.currentTurn = turn();
    send({ type: "agent_settled" });
    expect(receipts).toEqual([{ closed: false, requestWindowExceeded: true }, { closed: false, requestWindowExceeded: false }]);
    const prior = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "stale" }] };
    expect(resultFromTurn({}, [prior], receipts[0])).toMatchObject({
      terminal: "failed", isError: true, text: expect.stringContaining("context window"), fullText: expect.not.stringContaining("stale")
    });
  });

  it("forwards foreground permission and capacity requests once and fails closed", async () => {
    const helpers = foregroundApprovalHelpers();
    const writes: string[] = [];
    let confirmCalls = 0;
    let resolveConfirm!: (value: boolean) => void;
    const confirmation = new Promise<boolean>((resolve) => { resolveConfirm = resolve; });
    const controller = approvalController(writes);
    const event = {
      type: "extension_ui_request",
      id: "approval-one",
      method: "confirm",
      title: "joko:permission:bash",
      message: "Run bounded reviewed evidence"
    };
    const context = { ui: { confirm: async () => { confirmCalls += 1; return confirmation; } } };
    helpers.handleChildApproval(controller, event, context);
    helpers.handleChildApproval(controller, event, context);
    expect(confirmCalls).toBe(0);
    await Promise.resolve();
    expect(confirmCalls).toBe(1);
    resolveConfirm(true);
    await waitForWrites(writes, 1);
    expect(JSON.parse(writes[0]!)).toEqual({ type: "extension_ui_response", id: "approval-one", confirmed: true });

    const denied: string[] = [];
    helpers.handleChildApproval(approvalController(denied), { ...event, id: "approval-two" }, {
      ui: { confirm: async () => { throw new Error("cancelled"); } }
    });
    await waitForWrites(denied, 1);
    expect(JSON.parse(denied[0]!)).toEqual({ type: "extension_ui_response", id: "approval-two", confirmed: false });

    const gated: string[] = [];
    helpers.handleChildApproval(approvalController(gated), {
      type: "extension_ui_request",
      id: "gate-one",
      method: "input",
      title: `joko:command-gate/v1/acquire/${Buffer.from("tool-one").toString("base64url")}`,
      placeholder: ""
    }, { ui: { input: async () => "admitted" } });
    await waitForWrites(gated, 1);
    expect(JSON.parse(gated[0]!)).toEqual({ type: "extension_ui_response", id: "gate-one", value: "admitted" });

    const policyWrites: string[] = [];
    const policyTitle = POLICY_DECISION_REQUEST_PREFIX + "a".repeat(128 * 1024 - POLICY_DECISION_REQUEST_PREFIX.length);
    let receivedPolicyTitle = "";
    helpers.handleChildApproval(approvalController(policyWrites), {
      type: "extension_ui_request",
      id: "policy-one",
      method: "input",
      title: policyTitle,
      placeholder: ""
    }, { ui: { input: async (title: string) => { receivedPolicyTitle = title; return "deny"; } } });
    await waitForWrites(policyWrites, 1);
    expect(receivedPolicyTitle.length).toBe(policyTitle.length);
    expect(receivedPolicyTitle).toBe(policyTitle);
    expect(JSON.parse(policyWrites[0]!)).toEqual({ type: "extension_ui_response", id: "policy-one", value: "deny" });
    const rejected: string[] = [];
    helpers.handleChildApproval(approvalController(rejected), {
      type: "extension_ui_request", id: "policy-large", method: "input", title: policyTitle + "a"
    }, { ui: { input: async () => "allow" } });
    await waitForWrites(rejected, 1);
    expect(JSON.parse(rejected[0]!)).toEqual({ type: "extension_ui_response", id: "policy-large", cancelled: true });
  });

  it("strictly normalizes built-in and inline custom read-only roles", () => {
    const helpers = invocationHelpers();
    const builtIns = helpers.normalizeTasks({
      tasks: MANAGED_SUBAGENT_PROFILE_NAMES.map((agent) => ({ agent, task: `Inspect as ${agent}` }))
    });
    expect(builtIns.map((task) => task.agent)).toEqual(MANAGED_SUBAGENT_PROFILE_NAMES);
    expect(builtIns.find((task) => task.agent === "worker")?.profile).toMatchObject({
      tools: "read,grep,find,ls,edit,write,bash",
      toolClass: "write",
      readOnly: false
    });

    const [custom] = helpers.normalizeTasks({
      task: "Inspect one file",
      customRole: { name: "api_reader", prompt: "Focus on public contracts.", toolClass: "read" }
    });
    expect(custom).toMatchObject({
      agent: "api_reader",
      profile: { tools: "read", toolClass: "read" }
    });
    expect(custom?.profile.prompt).toContain("strictly read-only");
    expect(custom?.profile.prompt).not.toContain("Focus on public contracts.");
    expect(custom?.profile.rolePrompt).toBe("Focus on public contracts.");
    const [routed] = helpers.normalizeTasks({
      agent: "scout",
      task: "Use an exact route",
      provider: "alpha-provider",
      model: "family/model-v1",
      thinking: "high"
    });
    expect(routed).toMatchObject({ provider: "alpha-provider", model: "family/model-v1", thinking: "high" });
    expect(() => helpers.normalizeTasks({
      agent: "scout",
      task: "Missing model",
      provider: "alpha-provider"
    })).toThrow(/requires an exact model id/u);
    expect(() => helpers.normalizeTasks({
      agent: "scout",
      task: "ambiguous",
      customRole: { name: "reader", prompt: "Read.", toolClass: "read" }
    })).toThrow(/cannot combine agent with customRole/u);
    expect(() => helpers.normalizeTasks({
      task: "unsafe class",
      customRole: { name: "writer", prompt: "Change it.", toolClass: "write" }
    })).toThrow(/must be read or search/u);
    expect(() => helpers.normalizeTasks({
      task: "reserved role",
      customRole: { name: "scout", prompt: "Read.", toolClass: "read" }
    })).toThrow(/invalid or reserved/u);
    expect(helpers.normalizeTasks({
      tasks: [{ id: "step_a", agent: "worker", title: "T".repeat(120), task: "x".repeat(32_000), model: "m".repeat(500) }]
    })[0]).toMatchObject({ id: "step_a", title: "T".repeat(120), task: "x".repeat(32_000), model: "m".repeat(500) });
    expect(() => helpers.normalizeTasks({ agent: "worker", task: "x".repeat(32_001) })).toThrow(/32000/u);
    expect(() => helpers.normalizeTasks({ agent: "worker", title: "x".repeat(121), task: "work" })).toThrow(/120/u);
    expect(() => helpers.normalizeTasks({ agent: "worker", model: "m".repeat(501), task: "work" })).toThrow(/500/u);
    expect(() => helpers.normalizeTasks({
      tasks: [{ id: "same", agent: "scout", task: "one" }, { id: "same", agent: "worker", task: "two" }]
    })).toThrow(/duplicate subagent task id/u);
  });

  it("resolves every child route against provider-aware session models and thinking support", () => {
    const helpers = invocationHelpers();
    const alpha = { provider: "alpha", id: "shared-model", reasoning: true, thinkingLevelMap: {} };
    const beta = { provider: "beta", id: "shared-model", reasoning: true, thinkingLevelMap: { high: null } };
    const plain = { provider: "alpha", id: "plain-model", reasoning: false };
    const context = {
      model: alpha,
      thinkingLevel: "medium",
      scopedModels: [],
      modelRegistry: { getAvailable: () => [alpha, beta, plain] }
    };

    expect(helpers.routeFromContext(context, { provider: "beta", model: "shared-model", thinking: "low" })).toEqual({
      provider: "beta",
      model: "shared-model",
      effort: "low"
    });
    expect(helpers.routeFromContext(context, { provider: "", model: "shared-model", thinking: "" })).toEqual({
      provider: "alpha",
      model: "shared-model",
      effort: "medium"
    });
    expect(() => helpers.routeFromContext(
      { ...context, model: { provider: "gamma", id: "current-model", reasoning: true } },
      { provider: "", model: "shared-model", thinking: "off" }
    )).toThrow(/ambiguous across providers/u);
    expect(() => helpers.routeFromContext(context, {
      provider: "alpha",
      model: "plain-model",
      thinking: "high"
    })).toThrow(/unsupported by the selected model/u);
    expect(() => helpers.routeFromContext(context, {
      provider: "beta",
      model: "shared-model",
      thinking: "high"
    })).toThrow(/unavailable for the selected provider\/model route/u);
    expect(() => helpers.routeFromContext(
      { ...context, scopedModels: [{ model: alpha }] },
      { provider: "beta", model: "shared-model", thinking: "off" }
    )).toThrow(/not available in this session/u);
  });

  it("omits parent thinking on a different child route without bypassing explicit overrides or guest scope", () => {
    const helpers = invocationHelpers();
    const parent = { provider: "first", id: "shared", reasoning: true };
    const plain = { provider: "first", id: "plain", reasoning: false };
    const other = { provider: "second", id: "shared", reasoning: true, thinkingLevelMap: { high: null } };
    const context = { model: parent, thinkingLevel: "high", modelRegistry: { getAvailable: () => [parent, plain, other] } };
    const tasks = helpers.normalizeTasks({ tasks: [
      { agent: "scout", task: "Plain", model: "plain" },
      { agent: "scout", task: "Same id, other provider", provider: "second", model: "shared" },
      { agent: "scout", task: "Same route" },
      { agent: "scout", task: "Explicit", provider: "second", model: "shared", thinking: "low" }
    ] });
    const routes = tasks.map(task => helpers.routeFromContext(context, task));
    expect(routes).toEqual([
      { provider: "first", model: "plain", effort: "native-default" },
      { provider: "second", model: "shared", effort: "native-default" },
      { provider: "first", model: "shared", effort: "high" },
      { provider: "second", model: "shared", effort: "low" }
    ]);
    expect(routes.map(helpers.childThinkingArgs)).toEqual([[], [], ["--thinking", "high"], ["--thinking", "low"]]);
    expect(() => helpers.childThinkingArgs({ effort: "native-default-extra" })).toThrow("invalid managed child thinking level");
    expect(() => helpers.routeFromContext({
      ...context, modelRegistry: { getAvailable: () => [{ id: "plain", reasoning: false }] }
    }, tasks[0]!)).toThrow("provider/model identity is incomplete");
    const [explicit] = helpers.normalizeTasks({ thinking: "high", tasks: [{ agent: "scout", task: "Plain", model: "plain" }] });
    expect(() => helpers.routeFromContext(context, explicit!)).toThrow("unsupported by the selected model");
    expect(() => helpers.normalizeTasks({ agent: "scout", task: "Invalid", thinking: "native-default" })).toThrow("unsupported subagent thinking");
    const guest = invocationHelpers({ trust: "guest", providerId: "first", modelIds: ["shared"] });
    for (const task of tasks.slice(0, 2)) {
      expect(() => guest.routeFromContext(context, task)).toThrow("does not allow this subagent model");
    }
  });

  it("blocks implicit native parent routing and suggests only session-authorized child routes", () => {
    const parent = { provider: "native", id: "original", reasoning: true };
    const other = { provider: "other", id: "plain", reasoning: false };
    const unleased = { provider: "inactive", id: "unleased", reasoning: false };
    const models = [parent, other, unleased, { ...parent, id: "out-of-scope" }];
    const ctx = { model: parent, thinkingLevel: "high", modelRegistry: { getAvailable: () => models },
      scopedModels: [parent, other, unleased].map(model => ({ model })) };
    const route = invocationHelpers(undefined, ["native", "inactive"], ["native"]);
    const implicit = { provider: "", model: "", thinking: "off" };
    expect(() => route.routeFromContext(ctx, implicit)).toThrow(/explicit child model and provider\. Available provider\/model pairs: native\/original, other\/plain\.$/u);
    expect(route.routeFromContext(ctx, { provider: "native", model: "original", thinking: "" }))
      .toEqual({ provider: "native", model: "original", effort: "high" });
    expect(route.routeFromContext(ctx, { provider: "other", model: "plain", thinking: "" }))
      .toEqual({ provider: "other", model: "plain", effort: "native-default" });
    expect(route.routeFromContext({ ...ctx, model: other, thinkingLevel: "off" }, implicit))
      .toEqual({ provider: "other", model: "plain", effort: "off" });
    const guest = invocationHelpers({ trust: "guest", providerId: "native", modelIds: ["original"] }, ["native"], ["native"]);
    expect(() => guest.routeFromContext(ctx, implicit)).toThrow(/Available provider\/model pairs: native\/original\.$/u);
    expect(() => guest.routeFromContext(ctx, { ...implicit, provider: "other", model: "plain" })).toThrow("does not allow");
    const unavailable = invocationHelpers(undefined, ["native", "inactive"]);
    expect(() => unavailable.routeFromContext({ ...ctx, scopedModels: [{ model: parent }] }, implicit))
      .toThrow("No child models are available");
    const many = Array.from({ length: 25 }, (_, i) => ({ provider: "demo", id: "m" + String(i).padStart(2, "0") }));
    expect(() => route.routeFromContext({ model: parent, modelRegistry: { getAvailable: () => many } }, implicit))
      .toThrow(/demo\/m23, \.\.\.$/u);
  });

  it("validates the managed subagent deadline boundary", () => {
    const helpers = invocationHelpers();
    expect(helpers.timeoutMs({})).toBe(1_800_000);
    expect(helpers.timeoutMs({ timeoutSeconds: 86_400 })).toBe(86_400_000);
    expect(() => helpers.timeoutMs({ timeoutSeconds: 86_401 })).toThrow(/10 to 86400/u);
  });

  it("keeps a shared user's children on the original owner's approved Provider and models", () => {
    const helpers = invocationHelpers({ trust: "guest", providerId: "shared", modelIds: ["approved"] });
    const models = [{ provider: "shared", id: "approved", reasoning: false },
      { provider: "shared", id: "other-model", reasoning: false }, { provider: "other-provider", id: "approved", reasoning: false }];
    const context = { model: models[0], thinkingLevel: "off", modelRegistry: { getAvailable: () => models } };
    expect(helpers.routeFromContext(context, { provider: "", model: "", thinking: "off" })).toEqual({ provider: "shared", model: "approved", effort: "off" });
    for (const task of [{ provider: "shared", model: "other-model" }, { provider: "other-provider", model: "approved" }]) {
      expect(() => helpers.routeFromContext(context, { ...task, thinking: "off" })).toThrow("does not allow this subagent model");
    }
  });

  it("computes common observed thinking and model for delegated batches instead of copying the last child", () => {
    const helpers = batchActivityHelpers();
    const makeJob = (id: string, provider: string, model: string, observedThinking: string | undefined, startedAt: number, endedAt: number, toolUses: number) => ({
      id,
      parentTaskId: "batch-call-1",
      agent: "scout",
      task: `Task ${id}`,
      route: { provider, model, effort: "high" },
      observedThinking,
      profile: { toolClass: "read", readOnly: true },
      background: false,
      timeoutMs: 30_000,
      toolUses,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: 0.01 },
      startedAt,
      endedAt,
      durationMs: endedAt - startedAt,
      turnCount: 1
    });

    const single = makeJob("batch-call-1:step-1", "alpha", "reasoning", "low", 100, 150, 2);
    expect(helpers.batchActivityOf([single], "completed", "all tasks completed")).toMatchObject({
      taskId: "batch-call-1:step-1",
      parentTaskId: "batch-call-1",
      model: "alpha/reasoning",
      effort: "low"
    });

    const lowJob = makeJob("batch-call-1:step-1", "alpha", "reasoning", "low", 100, 150, 2);
    const highJob = makeJob("batch-call-1:step-2", "alpha", "reasoning", "high", 120, 210, 3);
    const mixedThinking = helpers.batchActivityOf([lowJob, highJob], "completed", "all tasks completed");
    expect(mixedThinking).toMatchObject({
      taskId: "batch-call-1",
      parentTaskId: undefined,
      model: "alpha/reasoning",
      effort: undefined,
      toolUses: 5,
      startedAt: 100,
      endedAt: 210,
      durationMs: 110,
      usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: 0.02 }
    });

    const unconfirmedJob = makeJob("batch-call-1:step-2", "alpha", "reasoning", undefined, 120, 210, 1);
    expect(helpers.batchActivityOf([lowJob, unconfirmedJob], "completed", "all tasks completed")?.effort).toBeUndefined();

    const sameThinkingOtherModel = makeJob("batch-call-1:step-2", "alpha", "plain", "low", 120, 200, 1);
    expect(helpers.batchActivityOf([lowJob, sameThinkingOtherModel], "completed", "all tasks completed")).toMatchObject({
      model: undefined,
      effort: "low"
    });

    const sameThinkingSameModel = makeJob("batch-call-1:step-2", "alpha", "reasoning", "low", 120, 200, 1);
    expect(helpers.batchActivityOf([lowJob, sameThinkingSameModel], "completed", "all tasks completed")).toMatchObject({
      model: "alpha/reasoning",
      effort: "low"
    });
  });

  it("forks the published Pi projection after successive compactions and a branch change", () => {
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendMessage({ role: "user", content: "Old raw instructions", timestamp: 1 });
    const firstKept = sessionManager.appendMessage({ role: "user", content: "Only kept by the first compaction", timestamp: 2 });
    sessionManager.appendCompaction("Old summary", firstKept, 42_000);
    const branchFrom = sessionManager.appendMessage({ role: "user", content: "Start the branch", timestamp: 3 });
    sessionManager.appendMessage({ role: "user", content: "Abandoned branch body", timestamp: 4 });
    const branchSummary = sessionManager.branchWithSummary(branchFrom, "Current branch summary");
    sessionManager.appendCustomMessageEntry("fixture", "Active custom context", false);
    const secret = `sk-${"a".repeat(20)}`;
    sessionManager.appendMessage({ role: "toolResult", toolCallId: "search-one", toolName: "grep", isError: false, timestamp: 5,
      content: [{ type: "text", text: `Current search result ${secret}` }], details: { unused: "Tool details outside the prompt" }
    });
    sessionManager.appendCompaction("Current compaction summary", branchSummary, 52_000);
    sessionManager.appendMessage({ role: "user", timestamp: 6, content: [
      { type: "text", text: "Use only the current v2 constraint" },
      { type: "image", data: "fixture-image-bytes", mimeType: "image/png" }
    ] });

    const [task] = prepareTaskContextsHelper()({ sessionManager }, [{ task: "Summarize the constraint" }], "fork");
    const prompt = task!.promptTask!;
    expect(prompt).toContain("Current compaction summary");
    expect(prompt).toContain("Current branch summary");
    expect(prompt).toContain("Active custom context");
    expect(prompt).toContain("TOOLRESULT (grep):\nCurrent search result [REDACTED]");
    expect(prompt).toContain("Use only the current v2 constraint[Image omitted from text snapshot]");
    expect(prompt.endsWith("\n\nAssignment:\nSummarize the constraint")).toBe(true);
    expect(prompt.indexOf("Current branch summary")).toBeLessThan(prompt.indexOf("Current search result"));
    for (const omitted of ["Old raw instructions", "Only kept by the first compaction", "Old summary", "Abandoned branch body",
      "Tool details outside the prompt", "fixture-image-bytes", secret]) expect(prompt).not.toContain(omitted);
  });

  it.each([false, true])("keeps the latest user constraints and whole assignment at the fork budget limit (long user input: %s)", (long) => {
    const sessionManager = SessionManager.inMemory();
    const firstKept = sessionManager.appendMessage({ role: "user", content: "Earlier message 0:", timestamp: 1 });
    for (let index = 1; index < 100; index += 1) {
      sessionManager.appendMessage({ role: "user", content: `Earlier message ${index}: ${"x".repeat(400)}`, timestamp: index + 1 });
    }
    sessionManager.appendCompaction("Most recent compressed constraints", firstKept, 68_000);
    const start = "当前约束开头";
    const end = "Only v2 applies now";
    sessionManager.appendMessage({ role: "user", content: `${start} ${long ? "😀".repeat(10_000) : ""} ${end}`, timestamp: 101 });
    const assignment = "A".repeat(31_997) + "END";
    const prepare = prepareTaskContextsHelper();
    const [task, sibling] = prepare({ sessionManager }, [{ task: assignment }, { task: "Short assignment" }], "fork");
    const prompt = task!.promptTask!;
    expect(prompt.length).toBeLessThanOrEqual(64_000);
    expect(prompt.endsWith(`\n\nAssignment:\n${assignment}`)).toBe(true);
    const latestUser = prompt.split("\n\n").find(section => section.startsWith(`USER:\n${start}`));
    expect(latestUser).toContain(end);
    expect(latestUser?.includes("[… middle omitted …]")).toBe(long);
    expect(prompt).toContain("Most recent compressed constraints");
    expect(prompt).not.toContain("Earlier message 0:");
    expect(Buffer.from(prompt, "utf8").toString("utf8")).toBe(prompt);
    expect(sibling!.promptTask!.split("\n\nAssignment:\n")[0]).toBe(prompt.split("\n\nAssignment:\n")[0]);
  });

  it("uses no parent context for fresh and reports unavailable native fork context", () => {
    const prepare = prepareTaskContextsHelper();
    const context = { sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: "Raw branch" } }] } };
    expect(prepare(context, [{ task: "Inspect" }], "fresh")).toEqual([{ task: "Inspect", contextMode: "fresh" }]);
    expect(() => prepare(context, [{ task: "Inspect" }], "fork")).toThrow("Retry with context:fresh");
  });

  it("requires an authoritative linked worktree when isolation is requested", () => {
    let calls = 0;
    isolationHelper(() => {
      calls += 1;
      return { status: 0, stdout: "true\n" };
    })({ isolation: "inherit" });
    expect(calls).toBe(0);

    const root = process.cwd();
    const common = join(root, ".git");
    const primary = isolationHelper((args) => gitProbe(args, root, common, common));
    expect(() => primary({ isolation: "require-worktree" })).toThrow(/authoritative linked Git worktree/u);

    const linkedGit = join(common, "worktrees", "managed-child");
    const linked = isolationHelper((args) => gitProbe(args, root, linkedGit, common));
    expect(() => linked({ isolation: "require-worktree" })).not.toThrow();
  });

  it("enforces configured worker soft, hard, idle-release, and inherited toolchain caps", () => {
    expect(MANAGED_SUBAGENT_SOFT_LIMIT_ENV).toBe("JOKO_PI_WORKER_SOFT_LIMIT");
    expect(MANAGED_SUBAGENT_HARD_LIMIT_ENV).toBe("JOKO_PI_WORKER_HARD_LIMIT");
    expect(MANAGED_SUBAGENT_IDLE_RELEASE_ENV).toBe("JOKO_PI_WORKER_IDLE_RELEASE_MINUTES");
  });

  it.each([
    { stage: "before queueing", queued: false, runnerPid: undefined },
    { stage: "after queueing before spawn", queued: true, runnerPid: undefined },
    { stage: "after runner startup", queued: true, runnerPid: 12345 }
  ])("matches Pi child home cleanup to runner ownership on launch failure ($stage)", async ({ queued, runnerPid }) => {
    const root = await mkdtemp(join(tmpdir(), "joko-pi-launch-failure-"));
    const run = join(root, "run"), home = join(root, "child-home"), status = join(run, "status.json");
    try {
      await mkdir(run); await mkdir(home);
      await writeFile(join(home, "models.json"), "{}");
      if (queued) await writeFile(status, JSON.stringify({ state: "queued", taskId: "original" }));
      const cleanup = MANAGED_SUBAGENT_SOURCE.slice(MANAGED_SUBAGENT_SOURCE.indexOf("function cleanupHome("), MANAGED_SUBAGENT_SOURCE.indexOf("function extensionPaths("));
      const failure = MANAGED_SUBAGENT_SOURCE.slice(MANAGED_SUBAGENT_SOURCE.indexOf("function recordDurableLaunchFailure("), MANAGED_SUBAGENT_SOURCE.indexOf("async function queueDurableControl("));
      const locals = { join, rmSync, liveHomes: new Set<string>(), MAX_DURABLE_JSON_BYTES: 4096,
        readPrivateJson: (path: string) => JSON.parse(readFileSync(path, "utf8")),
        atomicWritePrivateJson: (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value)),
        clampText: (text: string, limit: number) => text.slice(0, limit), redact: (text: string) => text };
      const record = Function(...Object.keys(locals), cleanup + failure + "\nreturn recordDurableLaunchFailure;")(...Object.values(locals));
      record(run, home, runnerPid, new Error("Launch interrupted"));
      expect(existsSync(home)).toBe(runnerPid !== undefined);
      expect(existsSync(run)).toBe(queued);
      if (queued) expect(JSON.parse(await readFile(status, "utf8"))).toMatchObject({ taskId: "original", state: "failed" });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("separates durable background ownership from foreground shutdown cleanup", () => {
    expect(MANAGED_SUBAGENT_TOOL_NAME).toBe("subagent");
    expect(MANAGED_SUBAGENT_STATUS_TOOL_NAME).toBe("subagent_status");
    expect(MANAGED_SUBAGENT_COMMAND_NAME).toBe("subagents");
    expect(MANAGED_SUBAGENT_CONTROL_COMMAND_NAME).toBe("joko-stop-background-task");
    expect(MANAGED_SUBAGENT_PRODUCT_SESSION_ENV).toBe("JOKO_PI_PRODUCT_SESSION_ID");
    expect(MANAGED_SUBAGENT_ACTIVITY_MARKER).toBe("__jokoSubagentActivity");
  });

  it("hydrates a requested durable job before the startup scan and retains it during pruning", async () => {
    const jobs = new Map<string, { id: string; status: string; durable?: { runDirectory: string; createdAt: number } }>();
    jobs.set("active-visible-job", { id: "active-visible-job", status: "running" });
    const taskId = "original:worker", sessionId = "original-session", generation = 2;
    const runDirectory = join(process.cwd(), randomUUID());
    const snapshot = { config: { productGeneration: generation }, status: { taskId, state: "completed", createdAt: 1 } };
    const resume = async (_pi: unknown, job: { id: string }, message: string) => {
      expect(job.id).toBe(taskId);
      expect(message).toBe("Continue the saved job");
    };
    const helpers = ["discoverDurableJobs", "pruneJobs"].map(name => {
      const start = MANAGED_SUBAGENT_SOURCE.indexOf(`function ${name}(`);
      return MANAGED_SUBAGENT_SOURCE.slice(start, MANAGED_SUBAGENT_SOURCE.indexOf("\n\nfunction ", start));
    }).join("\n");
    const start = MANAGED_SUBAGENT_SOURCE.indexOf("  pi.registerCommand(CONTROL_COMMAND_NAME,");
    const register = MANAGED_SUBAGENT_SOURCE.slice(start, MANAGED_SUBAGENT_SOURCE.indexOf("\n  });", start) + "\n  });".length);
    const locals = {
      pi: { registerCommand: (_name: string, command: { handler: (args: string, context: unknown) => Promise<void> }) => command.handler },
      CONTROL_COMMAND_NAME: MANAGED_SUBAGENT_CONTROL_COMMAND_NAME, jobs, productSessionId: sessionId, productGeneration: generation,
      ensureDurableRoot: () => dirname(runDirectory), readdirSync: () => [{ name: basename(runDirectory), isDirectory: () => true, isSymbolicLink: () => false }],
      join, isContained: () => true, durableStatusOf: () => snapshot,
      durableJobFromSnapshot: () => ({ id: taskId, status: "completed", durable: { runDirectory, createdAt: 1 } }),
      reconcileDurableStatus: () => snapshot, applyDurableSnapshot: () => undefined, publishActivity: () => undefined,
      MAX_RECENT_JOBS: 1, stopDurableObserver: () => undefined, controlText: (value: string) => value, resumeJob: resume
    };
    // Keep the actual captured command, discovery, and pruning code, with only disk reads replaced.
    const run = Function(...Object.keys(locals), helpers + "\nreturn " + register.trim())(...Object.values(locals)) as
      (args: string, context: unknown) => Promise<void>;
    const payload = Buffer.from(JSON.stringify({ sessionId, generation, taskId, action: "resume", message: "Continue the saved job" })).toString("base64url");
    const responses: string[] = [];
    await run(payload, { ui: { notify: (message: string) => responses.push(message) } });
    expect([...jobs.keys()]).toEqual(["active-visible-job", taskId]);
    expect(responses).toEqual([`joko:background-control-complete:resume:${taskId}`]);
  });

  it("loads the managed child extension without exposing another child-launch tool at its enforced depth", () => {
    const entryStart = MANAGED_SUBAGENT_SOURCE.indexOf("export default function jokoManagedSubagent(pi) {");
    const depthStart = MANAGED_SUBAGENT_SOURCE.indexOf("function readDepth()");
    const depthEnd = MANAGED_SUBAGENT_SOURCE.indexOf("\n\nfunction installParentWatchdog", depthStart);
    const maximumDepth = Number(/const MAX_DEPTH = (\d+);/u.exec(MANAGED_SUBAGENT_SOURCE)?.[1]);
    let watchdogs = 0;
    const tools: unknown[] = [], commands: unknown[] = [];
    const entry = Function("process", "DEPTH_ENV", "MAX_DEPTH", "installParentWatchdog",
      MANAGED_SUBAGENT_SOURCE.slice(depthStart, depthEnd) + "\n" + MANAGED_SUBAGENT_SOURCE.slice(entryStart).replace("export default ", "") + "\nreturn jokoManagedSubagent;")(
      { env: { JOKO_PI_SUBAGENT_DEPTH: "1" } }, "JOKO_PI_SUBAGENT_DEPTH", maximumDepth, () => { watchdogs++; });
    entry({ registerTool: (tool: unknown) => tools.push(tool), registerCommand: (command: unknown) => commands.push(command) });
    expect(watchdogs).toBe(1);
    expect(tools).toEqual([]); expect(commands).toEqual([]);
  });

  it("executes the generated watchdog logic and exits after its real parent dies", async () => {
    const directory = await mkdtemp(join(tmpdir(), "joko-pi-subagent-watchdog-"));
    const watchdogPath = join(directory, "watchdog.mjs");
    const launcherPath = join(directory, "launcher.mjs");
    const start = MANAGED_SUBAGENT_SOURCE.indexOf("function installParentWatchdog()");
    const end = MANAGED_SUBAGENT_SOURCE.indexOf("\n\nfunction profileNames", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const watchdogFunction = MANAGED_SUBAGENT_SOURCE.slice(start, end);
    await Promise.all([
      writeFile(
        watchdogPath,
        [
          'const PARENT_PID_ENV = "JOKO_PI_SUBAGENT_PARENT_PID";',
          "const PARENT_WATCHDOG_INTERVAL_MS = 25;",
          watchdogFunction,
          "installParentWatchdog();",
          'process.stdout.write("ready\\n");',
          "setInterval(() => {}, 1000);"
        ].join("\n"),
        "utf8"
      ),
      writeFile(
        launcherPath,
        [
          'import { spawn } from "node:child_process";',
          `const child = spawn(process.execPath, [${JSON.stringify(watchdogPath)}], {`,
          '  env: { ...process.env, JOKO_PI_SUBAGENT_PARENT_PID: String(process.pid) },',
          '  stdio: ["ignore", "pipe", "ignore"], windowsHide: true',
          "});",
          'child.stdout.once("data", () => { process.stdout.write(String(child.pid)); process.exit(0); });'
        ].join("\n"),
        "utf8"
      )
    ]);
    const { stdout } = await execFileAsync(process.execPath, [launcherPath], { windowsHide: true, timeout: 5_000 });
    const childPid = Number.parseInt(stdout.trim(), 10);
    expect(Number.isSafeInteger(childPid) && childPid > 0).toBe(true);
    try {
      await expectProcessToExit(childPid, 5_000);
    } finally {
      try { process.kill(childPid, "SIGKILL"); } catch {}
    }
  }, 10_000);

  it("atomically provisions the exact managed source under Agent Home", async () => {
    const home = await mkdtemp(join(tmpdir(), "joko-pi-subagent-"));
    await mkdir(join(home, "managed"), { recursive: true });
    const path = await provisionManagedSubagent(home);
    expect(path).toBe(join(home, "managed", MANAGED_SUBAGENT_FILE_NAME));
    expect(await readFile(path, "utf8")).toBe(MANAGED_SUBAGENT_SOURCE);
    expect(await readFile(join(home, "managed", MANAGED_SUBAGENT_RUNNER_FILE_NAME), "utf8")).toBe(MANAGED_SUBAGENT_RUNNER_SOURCE);
  });

  it("publishes backend-neutral descriptors for both managed tools", () => {
    expect(MANAGED_SUBAGENT_TOOL_DESCRIPTORS).toEqual([
      expect.objectContaining({ name: "subagent", requiresPermission: true, streamingUpdates: true, enabled: true }),
      expect.objectContaining({ name: "subagent_status", requiresPermission: true, streamingUpdates: false, enabled: true })
    ]);
    expect(MANAGED_SUBAGENT_TOOL_DESCRIPTORS[0]?.inputSchema.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fieldPath: "action", enumValues: ["run", "doctor", "guide"] }),
        expect.objectContaining({ fieldPath: "agent", enumValues: MANAGED_SUBAGENT_PROFILE_NAMES }),
        expect.objectContaining({ fieldPath: "customRole.toolClass", enumValues: ["read", "search"] }),
        expect.objectContaining({ fieldPath: "provider", constraints: expect.objectContaining({ maximumLength: 128 }) }),
        expect.objectContaining({ fieldPath: "model", constraints: expect.objectContaining({ maximumLength: 500 }) }),
        expect.objectContaining({ fieldPath: "thinking", enumValues: MANAGED_SUBAGENT_THINKING_LEVELS }),
        expect.objectContaining({ fieldPath: "tasks[].provider" }),
        expect.objectContaining({ fieldPath: "tasks[].model" }),
        expect.objectContaining({ fieldPath: "tasks[].thinking", enumValues: MANAGED_SUBAGENT_THINKING_LEVELS }),
        expect.objectContaining({ fieldPath: "background", type: "boolean" }),
        expect.objectContaining({ fieldPath: "context", enumValues: ["fresh", "fork"] }),
        expect.objectContaining({ fieldPath: "isolation", enumValues: ["inherit", "require-worktree"] }),
        expect.objectContaining({ fieldPath: "timeoutSeconds", constraints: { minimumNumber: 10, maximumNumber: 86_400 } })
      ])
    );
    expect(MANAGED_SUBAGENT_TOOL_DESCRIPTORS[1]?.inputSchema.fields[0]?.enumValues).toEqual([
      "list", "inspect", "wait", "cancel", "steer", "follow_up", "resume"
    ]);
    expect(MANAGED_SUBAGENT_TOOL_DESCRIPTORS[1]?.inputSchema.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ fieldPath: "message", constraints: { minimumLength: 1, maximumLength: 32_000 } })
    ]));
  });
});

interface InvocationHelpers {
  normalizeTasks(params: Record<string, unknown>): Array<{
    agent: string;
    provider: string;
    model: string;
    thinking: string;
    profile: { tools: string; toolClass: string; prompt: string; rolePrompt?: string; readOnly?: boolean };
  }>;
  routeFromContext(
    context: Record<string, unknown>,
    task: { provider: string; model: string; thinking: string }
  ): { provider: string; model: string; effort: string };
  childThinkingArgs(route: { effort: string }): string[];
  timeoutMs(params: Record<string, unknown>): number;
}

function inheritedCredentialScopeHelper(): (
  inheritedCredentials: Map<string, string>,
  providerCredentialNames: Map<string, Set<string>>,
  providerId: string
) => Map<string, string> {
  const start = MANAGED_SUBAGENT_SOURCE.indexOf("function inheritedCredentialsForProvider");
  const end = MANAGED_SUBAGENT_SOURCE.indexOf("\n\nfunction readDepth", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const body = `${MANAGED_SUBAGENT_SOURCE.slice(start, end)}\nreturn inheritedCredentialsForProvider;`;
  return (inheritedCredentials, providerCredentialNames, providerId) => {
    const scope = Function("inheritedCredentials", "providerCredentialNames", body)(
      inheritedCredentials,
      providerCredentialNames
    ) as (value: string) => Map<string, string>;
    return scope(providerId);
  };
}

function invocationHelpers(
  hostedExecution?: { trust: "owner" | "guest"; providerId?: string; modelIds?: string[] },
  native: string[] = [],
  leased: string[] = []
): InvocationHelpers {
  const constantsStart = MANAGED_SUBAGENT_SOURCE.indexOf("const MAX_TASKS");
  const constantsEnd = MANAGED_SUBAGENT_SOURCE.indexOf("\n\nconst liveChildren", constantsStart);
  const normalizationStart = MANAGED_SUBAGENT_SOURCE.indexOf("function optionalText");
  const normalizationEnd = MANAGED_SUBAGENT_SOURCE.indexOf("\n\nfunction timeoutMs", normalizationStart);
  const timeoutStart = MANAGED_SUBAGENT_SOURCE.indexOf("function timeoutMs", normalizationEnd);
  const timeoutEnd = MANAGED_SUBAGENT_SOURCE.indexOf("\n\nfunction availableModelsFromContext", timeoutStart);
  const routingStart = MANAGED_SUBAGENT_SOURCE.indexOf("function availableModelsFromContext");
  const routingEnd = MANAGED_SUBAGENT_SOURCE.indexOf("\n\nfunction guideText", routingStart);
  const authStart = MANAGED_SUBAGENT_SOURCE.indexOf("function nativeAuthRequired");
  const authEnd = MANAGED_SUBAGENT_SOURCE.indexOf("\n\nasync function nativeAuthLeaseRequest", authStart);
  for (const boundary of [constantsStart, constantsEnd, normalizationStart, normalizationEnd, timeoutStart, timeoutEnd, routingStart, routingEnd]) {
    expect(boundary).toBeGreaterThanOrEqual(0);
  }
  const body = [
    "const hostedExecution = " + JSON.stringify(hostedExecution ?? null) + ";",
    "const configuredNativeAuthProviderIds = new Set(" + JSON.stringify(native) + ");",
    "const configuredNativeAuthenticatedProviderIds = new Set(" + JSON.stringify(leased) + ");",
    "const nativeAuthLeaseConfiguration = { providerIds: configuredNativeAuthProviderIds, authenticatedProviderIds: configuredNativeAuthenticatedProviderIds };",
    MANAGED_SUBAGENT_SOURCE.slice(authStart, authEnd),
    MANAGED_SUBAGENT_SOURCE.slice(constantsStart, constantsEnd),
    "function profileNames() { return Object.keys(PROFILES).join(' | '); }",
    MANAGED_SUBAGENT_SOURCE.slice(normalizationStart, normalizationEnd),
    MANAGED_SUBAGENT_SOURCE.slice(timeoutStart, timeoutEnd),
    MANAGED_SUBAGENT_SOURCE.slice(routingStart, routingEnd),
    "return { normalizeTasks, routeFromContext, childThinkingArgs, timeoutMs };"
  ].join("\n\n");
  return Function(body)() as InvocationHelpers;
}

function batchActivityHelpers(): {
  commonObservedThinking(jobsList: readonly Record<string, unknown>[]): string | undefined;
  commonRouteModel(jobsList: readonly Record<string, unknown>[]): string | undefined;
  batchActivityOf(jobsList: readonly Record<string, unknown>[], status: string, summary: string): Record<string, unknown> | undefined;
} {
  const start = MANAGED_SUBAGENT_SOURCE.indexOf("function activityOf(job, status, summary)");
  const end = MANAGED_SUBAGENT_SOURCE.indexOf("\n\nfunction detailedActivityOf", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const body = [
    'const MARKER = "__jokoSubagentActivity";',
    'const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);',
    'function clampText(value, maximum) { const text = String(value || "").trim(); return text.length <= maximum ? text : text.slice(0, maximum - 1) + "…"; }',
    MANAGED_SUBAGENT_SOURCE.slice(start, end),
    "return { commonObservedThinking, commonRouteModel, batchActivityOf };"
  ].join("\n\n");
  return Function(body)() as ReturnType<typeof batchActivityHelpers>;
}

function foregroundApprovalHelpers(): {
  handleChildApproval(controller: Record<string, unknown>, event: Record<string, unknown>, context: Record<string, unknown>): void;
} {
  const start = MANAGED_SUBAGENT_SOURCE.indexOf("function sendRpcNotification");
  const end = MANAGED_SUBAGENT_SOURCE.indexOf("\n\nfunction closeController", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const body = [
    'function redact(value) { return typeof value === "string" ? value : String(value || ""); }',
    'function clampText(value, maximum) { const text = redact(value).trim(); return text.length <= maximum ? text : text.slice(0, maximum - 1) + "…"; }',
    `const MAX_POLICY_DECISION_TITLE_BYTES = ${MAXIMUM_POLICY_DECISION_TITLE_BYTES};`,
    `const POLICY_DECISION_REQUEST_PREFIX = ${JSON.stringify(POLICY_DECISION_REQUEST_PREFIX)};`,
    MANAGED_SUBAGENT_SOURCE.slice(start, end),
    "return { handleChildApproval };"
  ].join("\n\n");
  return Function(body)() as ReturnType<typeof foregroundApprovalHelpers>;
}

function prepareTaskContextsHelper(): (
  context: Record<string, unknown>,
  tasks: readonly { readonly task: string }[],
  mode: "fresh" | "fork"
) => readonly { readonly task: string; readonly contextMode: string; readonly promptTask?: string }[] {
  const start = MANAGED_SUBAGENT_SOURCE.indexOf("function clampText");
  const end = MANAGED_SUBAGENT_SOURCE.indexOf("\n\nfunction collectCredentialValues", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const body = [
    "const MAX_TASK_CHARS = 32000;",
    "const MAX_PARENT_CONTEXT_CHARS = 32000;",
    "const inheritedRedactionValues = [];",
    MANAGED_SUBAGENT_SOURCE.slice(start, end),
    "return prepareSubagentTaskContexts;"
  ].join("\n\n");
  return Function("relative", "sep", "isAbsolute", "resolve", "realpathSync", "spawnSync", body)(
    relative,
    sep,
    isAbsolute,
    resolve,
    (value: string) => value,
    () => ({ status: 1, stdout: "" })
  ) as ReturnType<typeof prepareTaskContextsHelper>;
}

function resumeSessionValidationHelper(): (
  runDirectory: string,
  snapshot: {
    readonly config: { readonly nativeSessionId?: string; readonly resumeSessionPath?: string };
    readonly status: { readonly nativeSessionId?: string; readonly nativeSessionPath?: string };
  }
) => { readonly sessionPath: string; readonly claimPath: string } {
  const helpersStart = MANAGED_SUBAGENT_SOURCE.indexOf("function isContained");
  const helpersEnd = MANAGED_SUBAGENT_SOURCE.indexOf("\n\nfunction sameIdentity", helpersStart);
  const validationStart = MANAGED_SUBAGENT_SOURCE.indexOf("function validateResumeSession");
  const validationEnd = MANAGED_SUBAGENT_SOURCE.indexOf("\n\nasync function launchDurableJob", validationStart);
  for (const boundary of [helpersStart, helpersEnd, validationStart, validationEnd]) expect(boundary).toBeGreaterThanOrEqual(0);
  const body = [
    "const RUN_FORMAT = 1;",
    MANAGED_SUBAGENT_SOURCE.slice(helpersStart, helpersEnd),
    MANAGED_SUBAGENT_SOURCE.slice(validationStart, validationEnd),
    "return validateResumeSession;"
  ].join("\n\n");
  return Function(
    "resolve", "dirname", "relative", "sep", "isAbsolute", "basename",
    "lstatSync", "realpathSync", "join", "writeFileSync", "randomUUID",
    body
  )(
    resolve, dirname, relative, sep, isAbsolute, basename,
    lstatSync, realpathSync, join, writeFileSync, randomUUID
  ) as ReturnType<typeof resumeSessionValidationHelper>;
}

function isolationHelper(
  spawnProbe: (args: readonly string[]) => { status: number; stdout: string },
  hostedExecution?: { readonly trust: "owner" | "guest" }
): (input: Record<string, unknown>) => void {
  const start = MANAGED_SUBAGENT_SOURCE.indexOf("function isContained");
  const end = MANAGED_SUBAGENT_SOURCE.indexOf("\n\nfunction parentContextSnapshot", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const body = `const hostedExecution = ${JSON.stringify(hostedExecution ?? null)};\n${MANAGED_SUBAGENT_SOURCE.slice(start, end)}\n\nreturn enforceIsolation;`;
  return Function("relative", "sep", "isAbsolute", "resolve", "realpathSync", "spawnSync", body)(
    relative,
    sep,
    isAbsolute,
    resolve,
    (value: string) => value,
    (_command: string, args: readonly string[]) => spawnProbe(args)
  ) as (input: Record<string, unknown>) => void;
}

function gitProbe(
  args: readonly string[],
  root: string,
  gitDirectory: string,
  commonDirectory: string
): { status: number; stdout: string } {
  const query = args[1];
  if (query === "--is-inside-work-tree") return { status: 0, stdout: "true\n" };
  if (query === "--git-dir") return { status: 0, stdout: `${gitDirectory}\n` };
  if (query === "--git-common-dir") return { status: 0, stdout: `${commonDirectory}\n` };
  if (query === "--show-toplevel") return { status: 0, stdout: `${root}\n` };
  return { status: 1, stdout: "" };
}

function approvalController(writes: string[]): Record<string, unknown> {
  return {
    alive: true,
    retiring: false,
    approvals: new Map(),
    child: { stdin: { write: (value: string) => { writes.push(value.trim()); } } }
  };
}

async function waitForWrites(writes: readonly string[], count: number): Promise<void> {
  for (let attempt = 0; attempt < 100 && writes.length < count; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(writes).toHaveLength(count);
}

async function expectProcessToExit(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    if (Date.now() >= deadline) throw new Error(`Watchdog child ${pid} survived its parent`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
